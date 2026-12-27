import path from 'node:path';
import express, { type Express } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import swaggerUi from 'swagger-ui-express';
import { createAuthRouter } from './auth/router';
import type { EnqueueDispatchOptions } from './dispatch/queue';
import { openApiSpec } from './docs/openapi';
import { errorHandler, notFoundHandler } from './errors';
import { createEvalRouter } from './eval/router';
import { createOrdersRouter } from './orders/router';
import { createPaymentsRouter } from './payments/router';
import { createRidersRouter } from './riders/router';
import { createSupportRouter } from './support/router';
import { createTrackingRouter } from './tracking/router';

export interface CreateAppOptions {
  enableEval?: boolean;
  pool?: Pool;
  redis?: Redis;
  redisPub?: Redis;
  redisSub?: Redis;
  jwtSecret?: string;
  paymentWebhookSecret?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  enqueueDispatch?: (
    orderId: string,
    options?: EnqueueDispatchOptions,
  ) => Promise<void>;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');

  // Mount payment webhook BEFORE express.json() so HMAC verifies the exact raw body bytes.
  if (options.pool && options.paymentWebhookSecret) {
    app.use(
      '/api/payments',
      createPaymentsRouter({
        pool: options.pool,
        redisPub: options.redisPub,
        webhookSecret: options.paymentWebhookSecret,
      }),
    );
  }

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.get('/demo', (_req, res) => {
    res.sendFile(path.resolve(process.cwd(), 'public', 'demo.html'));
  });

  app.get('/docs/openapi.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', createAuthRouter(options.jwtSecret));

  if (options.pool && options.enqueueDispatch) {
    const enqueueDispatch = options.enqueueDispatch;
    app.use(
      '/api/orders',
      createOrdersRouter({
        pool: options.pool,
        redis: options.redis,
        redisPub: options.redisPub,
        jwtSecret: options.jwtSecret,
        enqueueDispatch: (orderId) => enqueueDispatch(orderId, { attempt: 1 }),
      }),
    );
  }

  if (options.pool && options.redis && options.redisSub) {
    app.use(
      '/api/orders',
      createTrackingRouter({
        pool: options.pool,
        redis: options.redis,
        redisSub: options.redisSub,
        jwtSecret: options.jwtSecret,
      }),
    );
  }

  if (options.pool && options.redis && options.enqueueDispatch) {
    app.use(
      '/api/riders',
      createRidersRouter({
        pool: options.pool,
        redis: options.redis,
        redisPub: options.redisPub,
        jwtSecret: options.jwtSecret,
        enqueueDispatch: options.enqueueDispatch,
      }),
    );
  }

  if (options.pool && options.redis) {
    app.use(
      '/api',
      createSupportRouter({
        pool: options.pool,
        redis: options.redis,
        jwtSecret: options.jwtSecret,
        geminiApiKey: options.geminiApiKey,
        geminiModel: options.geminiModel,
      }),
    );
  }

  if (options.enableEval && options.pool && options.redis) {
    app.use(
      '/api/eval',
      createEvalRouter(options.pool, options.redis, options.jwtSecret),
    );
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

import express, { type Express } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createAuthRouter } from './auth/router';
import type { EnqueueDispatchOptions } from './dispatch/queue';
import { errorHandler, notFoundHandler } from './errors';
import { createEvalRouter } from './eval/router';
import { createOrdersRouter } from './orders/router';
import { createRidersRouter } from './riders/router';

export interface CreateAppOptions {
  enableEval?: boolean;
  pool?: Pool;
  redis?: Redis;
  redisPub?: Redis;
  jwtSecret?: string;
  enqueueDispatch?: (
    orderId: string,
    options?: EnqueueDispatchOptions,
  ) => Promise<void>;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.use('/api/auth', createAuthRouter(options.jwtSecret));

  if (options.pool && options.enqueueDispatch) {
    const enqueueDispatch = options.enqueueDispatch;
    app.use(
      '/api/orders',
      createOrdersRouter({
        pool: options.pool,
        redisPub: options.redisPub,
        jwtSecret: options.jwtSecret,
        enqueueDispatch: (orderId) => enqueueDispatch(orderId, { attempt: 1 }),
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

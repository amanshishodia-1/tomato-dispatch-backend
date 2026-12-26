import express, { type Express } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createAuthRouter } from './auth/router';
import { errorHandler, notFoundHandler } from './errors';
import { createEvalRouter } from './eval/router';

export interface CreateAppOptions {
  enableEval?: boolean;
  pool?: Pool;
  redis?: Redis;
  jwtSecret?: string;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.use('/api/auth', createAuthRouter(options.jwtSecret));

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

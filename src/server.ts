import 'dotenv/config';
import type { Server } from 'node:http';
import { createApp } from './app';
import { config } from './config';
import { runMigrations } from './db/migrate';
import { closePool, pool } from './db/pool';
import { closeRedisClients, connectRedisClients, redisMain } from './redis';

async function startWorker(): Promise<() => Promise<void>> {
  console.log('[worker] dispatch worker placeholder ready');
  return async () => {
    console.log('[worker] stopped');
  };
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

async function main(): Promise<void> {
  await runMigrations(pool);
  await connectRedisClients();
  const stopWorker = await startWorker();

  const app = createApp({
    enableEval: config.ENABLE_EVAL,
    pool,
    redis: redisMain,
    jwtSecret: config.JWT_SECRET,
  });
  const server = app.listen(config.PORT, '0.0.0.0', () => {
    console.log(`[server] listening on port ${config.PORT} (${config.NODE_ENV})`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down`);

    try {
      await closeHttpServer(server);
      await stopWorker();
      await closeRedisClients();
      await closePool();
      process.exit(0);
    } catch (err) {
      console.error('[server] shutdown error:', err);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch(async (err) => {
  console.error('[server] failed to start:', err);
  await closeRedisClients();
  await closePool().catch(() => undefined);
  process.exit(1);
});

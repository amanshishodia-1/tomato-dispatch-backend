import 'dotenv/config';
import type { Server } from 'node:http';
import { createApp } from './app';
import { config } from './config';
import { runMigrations } from './db/migrate';
import { closePool, pool } from './db/pool';
import {
  createDispatchQueue,
  createOfferExpiryQueue,
  enqueueDispatchJob,
  enqueueOfferExpiryJob,
  type EnqueueDispatchOptions,
} from './dispatch/queue';
import { startDispatchWorkers } from './dispatch/worker';
import {
  bullmqConnection,
  closeRedisClients,
  connectRedisClients,
  redisMain,
  redisPub,
  redisSub,
} from './redis';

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

  const dispatchQueue = createDispatchQueue(bullmqConnection);
  const offerExpiryQueue = createOfferExpiryQueue(bullmqConnection);

  const enqueueDispatch = (orderId: string, options?: EnqueueDispatchOptions) =>
    enqueueDispatchJob(dispatchQueue, orderId, options);
  const enqueueOfferExpiry = (offerId: string, orderId: string, delayMs?: number) =>
    enqueueOfferExpiryJob(offerExpiryQueue, offerId, orderId, delayMs);

  const workers = startDispatchWorkers(bullmqConnection, {
    pool,
    redis: redisMain,
    redisPub,
    enqueueDispatch,
    enqueueOfferExpiry,
  });

  const app = createApp({
    enableEval: config.ENABLE_EVAL,
    pool,
    redis: redisMain,
    redisPub,
    redisSub,
    jwtSecret: config.JWT_SECRET,
    paymentWebhookSecret: config.PAYMENT_WEBHOOK_SECRET,
    geminiApiKey: config.GEMINI_API_KEY,
    geminiModel: config.GEMINI_MODEL,
    enqueueDispatch,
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
      await workers.stop();
      await Promise.allSettled([dispatchQueue.close(), offerExpiryQueue.close()]);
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

import Redis, { type RedisOptions } from 'ioredis';
import { config } from './config';

function attachErrorLogger(name: string, client: Redis): Redis {
  client.on('error', (err) => {
    console.error(`[redis:${name}] error:`, err.message);
  });
  return client;
}

export interface RedisClients {
  main: Redis;
  pub: Redis;
  sub: Redis;
  bullmqConnection: Redis;
}

export function createRedisClients(redisUrl: string): RedisClients {
  const baseOptions: RedisOptions = {
    lazyConnect: true,
    maxRetriesPerRequest: 3,
  };

  const main = attachErrorLogger('main', new Redis(redisUrl, baseOptions));
  const pub = attachErrorLogger('pub', new Redis(redisUrl, baseOptions));
  const sub = attachErrorLogger(
    'sub',
    new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
    }),
  );
  const bullmqConnection = attachErrorLogger(
    'bullmq',
    new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    }),
  );

  return { main, pub, sub, bullmqConnection };
}

export const redisClients = createRedisClients(config.REDIS_URL);
export const redisMain = redisClients.main;
export const redisPub = redisClients.pub;
export const redisSub = redisClients.sub;
export const bullmqConnection = redisClients.bullmqConnection;

export async function connectRedisClients(): Promise<void> {
  const clients: Array<[string, Redis]> = [
    ['main', redisMain],
    ['pub', redisPub],
    ['sub', redisSub],
    ['bullmq', bullmqConnection],
  ];

  await Promise.all(
    clients.map(async ([, client]) => {
      if (client.status === 'wait') {
        await client.connect();
      }
    }),
  );

  await redisMain.ping();
}

export async function closeRedisClients(): Promise<void> {
  const clients = [redisMain, redisPub, redisSub, bullmqConnection];
  await Promise.allSettled(
    clients.map(async (client) => {
      if (client.status === 'end') {
        return;
      }
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    }),
  );
}

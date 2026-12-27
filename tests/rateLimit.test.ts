import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../src/errors';
import {
  MemoryTokenBucketStore,
  consumeTokenBucket,
  createRateLimiter,
} from '../src/middleware/rateLimit';

function loadRedisUrl(): string {
  const envPath = path.resolve(process.cwd(), '.env');
  const parsed = fs.existsSync(envPath)
    ? dotenv.parse(fs.readFileSync(envPath, 'utf8'))
    : {};
  return parsed.REDIS_URL || process.env.REDIS_URL || 'redis://localhost:6379';
}

describe('Redis token-bucket rate limiter', () => {
  let redis: Redis;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    redis = new Redis(loadRedisUrl());
    await redis.ping();
  });

  afterAll(async () => {
    if (createdKeys.length > 0) {
      await redis.del(...createdKeys);
    }
    await redis.quit();
  });

  it('consumes tokens atomically, rejects when exhausted with Retry-After, and refills over time', async () => {
    const key = `rl:test:${crypto.randomUUID()}`;
    createdKeys.push(key);
    const t0 = 1_700_000_000_000;

    // Capacity 2 per 60s (1 token refills every 30s).
    expect((await consumeTokenBucket(redis, key, 2, 60_000, t0)).allowed).toBe(true);
    expect((await consumeTokenBucket(redis, key, 2, 60_000, t0)).allowed).toBe(true);

    const blocked = await consumeTokenBucket(redis, key, 2, 60_000, t0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(30);

    // After 30s, 1 token refilled.
    const refilled = await consumeTokenBucket(redis, key, 2, 60_000, t0 + 30_000);
    expect(refilled.allowed).toBe(true);
  });

  it('returns 429 in standard error format with Retry-After header', async () => {
    const bucket = `test-http-${crypto.randomUUID()}`;
    const subject = 'actor-1';
    createdKeys.push(`rl:${bucket}:${subject}`);

    const app = express();
    app.use((req, _res, next) => {
      req.actor = { id: subject, role: 'customer' };
      next();
    });
    app.post(
      '/limited',
      createRateLimiter({ redis, bucket, maxPerMinute: 2, store: 'redis' }),
      (_req, res) => {
        res.status(200).json({ ok: true });
      },
    );
    app.use(errorHandler);

    expect((await request(app).post('/limited')).status).toBe(200);
    expect((await request(app).post('/limited')).status).toBe(200);

    const limited = await request(app).post('/limited');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.body).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: expect.stringContaining('Rate limit exceeded'),
      },
    });
  });

  it('fails open if Redis errors', async () => {
    const brokenRedis = {
      eval: vi.fn(async () => {
        throw new Error('Redis down');
      }),
    } as unknown as Redis;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const app = express();
      app.post(
        '/limited',
        createRateLimiter({
          redis: brokenRedis,
          bucket: 'orders',
          maxPerMinute: 600,
          store: 'redis',
        }),
        (_req, res) => {
          res.status(200).json({ ok: true });
        },
      );
      app.use(errorHandler);

      const res = await request(app).post('/limited');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    } finally {
      errSpy.mockRestore();
    }
  });

  it('in-memory token bucket enforces limit, returns 429 + Retry-After, and refills with 0 Redis calls', async () => {
    const store = new MemoryTokenBucketStore();
    const t0 = 1_700_000_000_000;
    expect(store.consume('k1', 2, 60_000, t0).allowed).toBe(true);
    expect(store.consume('k1', 2, 60_000, t0).allowed).toBe(true);
    const blocked = store.consume('k1', 2, 60_000, t0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(30);
    expect(store.consume('k1', 2, 60_000, t0 + 30_000).allowed).toBe(true);

    const app = express();
    app.post(
      '/mem-limited',
      createRateLimiter({ bucket: 'pings', maxPerMinute: 2 }),
      (_req, res) => {
        res.status(200).json({ ok: true });
      },
    );
    app.use(errorHandler);

    expect((await request(app).post('/mem-limited')).status).toBe(200);
    expect((await request(app).post('/mem-limited')).status).toBe(200);
    const limited = await request(app).post('/mem-limited');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });
});

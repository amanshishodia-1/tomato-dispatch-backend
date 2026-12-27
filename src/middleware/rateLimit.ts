import type { Request, RequestHandler } from 'express';
import type Redis from 'ioredis';
import { AppError } from '../errors';

// Atomic Redis token-bucket check-and-consume script (kept for multi-instance deployments).
// KEYS[1] = bucket hash key
// ARGV[1] = capacity (max tokens)
// ARGV[2] = refill rate (tokens per ms)
// ARGV[3] = current time (ms)
// ARGV[4] = key TTL (ms)
// Returns: { allowed (0|1), retryAfterMs }
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local ttl_ms = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'tokens', 'last_refill_ms')
local tokens = tonumber(data[1])
local last_refill_ms = tonumber(data[2])

if tokens == nil or last_refill_ms == nil then
  tokens = capacity
  last_refill_ms = now_ms
else
  local elapsed = math.max(0, now_ms - last_refill_ms)
  tokens = math.min(capacity, tokens + elapsed * refill_rate)
  last_refill_ms = now_ms
end

if tokens >= 1 then
  tokens = tokens - 1
  redis.call('HSET', key, 'tokens', tostring(tokens), 'last_refill_ms', tostring(last_refill_ms))
  redis.call('PEXPIRE', key, ttl_ms)
  return { 1, 0 }
end

local deficit = 1 - tokens
local retry_after_ms = math.ceil(deficit / refill_rate)
redis.call('HSET', key, 'tokens', tostring(tokens), 'last_refill_ms', tostring(last_refill_ms))
redis.call('PEXPIRE', key, ttl_ms)
return { 0, retry_after_ms }
`;

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export async function consumeTokenBucket(
  redis: Redis,
  bucketKey: string,
  maxPerMinute: number,
  windowMs: number = 60_000,
  nowMs: number = Date.now(),
): Promise<RateLimitResult> {
  const refillRatePerMs = maxPerMinute / windowMs;
  const ttlMs = Math.max(windowMs * 2, 10_000);

  const raw = (await redis.eval(
    TOKEN_BUCKET_LUA,
    1,
    bucketKey,
    String(maxPerMinute),
    String(refillRatePerMs),
    String(nowMs),
    String(ttlMs),
  )) as [number, number];

  const allowed = Number(raw[0]) === 1;
  const retryAfterMs = Number(raw[1]);
  const retryAfterSeconds = allowed
    ? 0
    : Math.max(1, Math.ceil(retryAfterMs / 1000));

  return { allowed, retryAfterSeconds };
}

interface MemoryBucketState {
  tokens: number;
  lastRefillMs: number;
}

export class MemoryTokenBucketStore {
  private readonly buckets = new Map<string, MemoryBucketState>();

  consume(
    key: string,
    capacity: number,
    windowMs: number = 60_000,
    nowMs: number = Date.now(),
  ): RateLimitResult {
    const refillRatePerMs = capacity / windowMs;
    const existing = this.buckets.get(key);

    let tokens = capacity;
    let lastRefillMs = nowMs;

    if (existing) {
      const elapsed = Math.max(0, nowMs - existing.lastRefillMs);
      tokens = Math.min(capacity, existing.tokens + elapsed * refillRatePerMs);
      lastRefillMs = nowMs;
    }

    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, lastRefillMs });
      this.pruneIfLarge(nowMs, windowMs * 2);
      return { allowed: true, retryAfterSeconds: 0 };
    }

    const deficit = 1 - tokens;
    const retryAfterSeconds = Math.max(1, Math.ceil(deficit / refillRatePerMs / 1000));
    this.buckets.set(key, { tokens, lastRefillMs });
    this.pruneIfLarge(nowMs, windowMs * 2);
    return { allowed: false, retryAfterSeconds };
  }

  private pruneIfLarge(nowMs: number, maxIdleMs: number): void {
    if (this.buckets.size < 1000) {
      return;
    }
    for (const [k, state] of this.buckets) {
      if (nowMs - state.lastRefillMs > maxIdleMs) {
        this.buckets.delete(k);
      }
    }
  }
}

export interface RateLimitOptions {
  redis?: Redis;
  bucket: string;
  maxPerMinute: number;
  windowMs?: number;
  keyGenerator?: (req: Request) => string;
  store?: 'memory' | 'redis';
}

export function createMemoryRateLimiter(
  options: Omit<RateLimitOptions, 'redis' | 'store'>,
): RequestHandler {
  const {
    bucket,
    maxPerMinute,
    windowMs = 60_000,
    keyGenerator = (req) => req.actor?.id ?? req.ip ?? 'unknown',
  } = options;
  const store = new MemoryTokenBucketStore();

  return (req, res, next) => {
    const key = `${bucket}:${keyGenerator(req)}`;
    const result = store.consume(key, maxPerMinute, windowMs);
    if (result.allowed) {
      next();
      return;
    }
    res.setHeader('Retry-After', String(result.retryAfterSeconds));
    next(
      new AppError(
        429,
        'RATE_LIMITED',
        `Rate limit exceeded for ${bucket}. Retry after ${result.retryAfterSeconds}s.`,
      ),
    );
  };
}

export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const {
    redis,
    bucket,
    maxPerMinute,
    windowMs = 60_000,
    keyGenerator = (req) => req.actor?.id ?? req.ip ?? 'unknown',
    store = 'memory',
  } = options;

  if (store === 'memory' || !redis) {
    return createMemoryRateLimiter({ bucket, maxPerMinute, windowMs, keyGenerator });
  }

  return (req, res, next) => {
    const subject = keyGenerator(req);
    const key = `rl:${bucket}:${subject}`;

    void consumeTokenBucket(redis, key, maxPerMinute, windowMs)
      .then((result) => {
        if (result.allowed) {
          next();
          return;
        }
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
        next(
          new AppError(
            429,
            'RATE_LIMITED',
            `Rate limit exceeded for ${bucket}. Retry after ${result.retryAfterSeconds}s.`,
          ),
        );
      })
      .catch((err) => {
        // Fail open on transient Redis errors so rate limiting never causes an outage.
        console.error(`[rate-limit:${bucket}] Redis error, failing open:`, err);
        next();
      });
  };
}

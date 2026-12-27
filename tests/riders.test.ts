import type Redis from 'ioredis';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { signToken } from '../src/auth/jwt';
import { isOnline, nearestRiders } from '../src/riders/presence';

const TEST_SECRET = 'riders-test-secret';
const RIDER_1 = '11111111-1111-4111-8111-111111111111';
const RIDER_2 = '22222222-2222-4222-8222-222222222222';
const RIDER_3 = '33333333-3333-4333-8333-333333333333';
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444';
const ORDER_1 = '55555555-5555-4555-8555-555555555555';
const OFFER_1 = '66666666-6666-4666-8666-666666666666';

const rider1Token = signToken({ id: RIDER_1, role: 'rider' }, TEST_SECRET);
const rider2Token = signToken({ id: RIDER_2, role: 'rider' }, TEST_SECRET);
const customerToken = signToken({ id: CUSTOMER_ID, role: 'customer' }, TEST_SECRET);

function createFakeRedisEnv(nowMs: number = Date.now()) {
  const hashes = new Map<string, Record<string, string>>();
  const sets = new Map<string, Set<string>>();
  const strings = new Map<string, string>();
  const throttleKeys = new Map<string, number>();
  const geoaddCalls: unknown[][] = [];
  const published: Array<{ channel: string; message: string }> = [];
  let geoSearchResults: Array<[string, string]> = [];

  const redis = {
    eval: vi.fn(async () => [1, 0]),
    hget: vi.fn(async (key: string, field: string) => hashes.get(key)?.[field] ?? null),
    geosearch: vi.fn(async () => geoSearchResults),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key) ?? new Set<string>();
      members.forEach((m) => s.add(m));
      sets.set(key, s);
      return members.length;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key);
      if (!s) return 0;
      members.forEach((m) => s.delete(m));
      return members.length;
    }),
    smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? [])]),
    exists: vi.fn(async (key: string) => (strings.has(key) ? 1 : 0)),
    set: vi.fn(
      async (
        key: string,
        value: string,
        _mode?: string,
        ttlMs?: number,
        condition?: string,
      ) => {
        if (condition === 'NX' && ttlMs !== undefined) {
          const existingExpiry = throttleKeys.get(key);
          if (existingExpiry !== undefined && existingExpiry > nowMs) {
            return null;
          }
          throttleKeys.set(key, nowMs + ttlMs);
          return 'OK';
        }
        strings.set(key, value);
        return 'OK';
      },
    ),
    pipeline: vi.fn(() => {
      const ops: Array<() => [null, unknown]> = [];
      const pipe = {
        geoadd: vi.fn((...args: unknown[]) => {
          geoaddCalls.push(args);
          ops.push(() => [null, 1]);
          return pipe;
        }),
        hset: vi.fn((key: string, ...kv: string[]) => {
          const current = hashes.get(key) ?? {};
          for (let i = 0; i < kv.length; i += 2) {
            const k = kv[i];
            const v = kv[i + 1];
            if (k !== undefined && v !== undefined) {
              current[k] = v;
            }
          }
          hashes.set(key, current);
          ops.push(() => [null, kv.length / 2]);
          return pipe;
        }),
        hget: vi.fn((key: string, field: string) => {
          ops.push(() => [null, hashes.get(key)?.[field] ?? null]);
          return pipe;
        }),
        smembers: vi.fn((key: string) => {
          ops.push(() => [null, [...(sets.get(key) ?? [])]]);
          return pipe;
        }),
        exists: vi.fn((key: string) => {
          ops.push(() => [null, strings.has(key) ? 1 : 0]);
          return pipe;
        }),
        sadd: vi.fn((key: string, ...members: string[]) => {
          ops.push(() => {
            const s = sets.get(key) ?? new Set<string>();
            members.forEach((m) => s.add(m));
            sets.set(key, s);
            return [null, members.length];
          });
          return pipe;
        }),
        set: vi.fn((key: string, value: string) => {
          ops.push(() => {
            strings.set(key, value);
            return [null, 'OK'];
          });
          return pipe;
        }),
        exec: vi.fn(async () => ops.map((fn) => fn())),
      };
      return pipe;
    }),
  } as unknown as Redis;

  const redisPub = {
    publish: vi.fn(async (channel: string, message: string) => {
      published.push({ channel, message });
      return 1;
    }),
  } as unknown as Redis;

  return {
    redis,
    redisPub,
    hashes,
    geoaddCalls,
    published,
    setGeoSearchResults: (results: Array<[string, string]>) => {
      geoSearchResults = results;
    },
  };
}

describe('rider presence helpers', () => {
  it('isOnline returns true only when last_seen is within 60s', async () => {
    const now = 1_700_000_000_000;
    const { redis, hashes } = createFakeRedisEnv(now);

    expect(await isOnline(redis, RIDER_1, now)).toBe(false);

    hashes.set(`rider:${RIDER_1}`, { last_seen: String(now - 30_000) });
    expect(await isOnline(redis, RIDER_1, now)).toBe(true);

    hashes.set(`rider:${RIDER_1}`, { last_seen: String(now - 61_000) });
    expect(await isOnline(redis, RIDER_1, now)).toBe(false);
  });

  it('nearestRiders filters offline riders before applying limit', async () => {
    const now = 1_700_000_000_000;
    const { redis, hashes, setGeoSearchResults } = createFakeRedisEnv(now);

    setGeoSearchResults([
      [RIDER_1, '0.2'],
      [RIDER_2, '0.5'],
      [RIDER_3, '0.9'],
    ]);
    hashes.set(`rider:${RIDER_1}`, { last_seen: String(now - 90_000) }); // offline
    hashes.set(`rider:${RIDER_2}`, { last_seen: String(now - 10_000) }); // online
    hashes.set(`rider:${RIDER_3}`, { last_seen: String(now - 5_000) }); // online

    const result = await nearestRiders(redis, 12.9716, 77.5946, 5, 2, now);
    expect(redis.geosearch).toHaveBeenCalledWith(
      'riders:geo',
      'FROMLONLAT',
      77.5946,
      12.9716,
      'BYRADIUS',
      5,
      'km',
      'ASC',
      'WITHDIST',
    );
    expect(result).toEqual([
      { id: RIDER_2, distanceKm: 0.5 },
      { id: RIDER_3, distanceKm: 0.9 },
    ]);
  });
});

describe('riders HTTP endpoints', () => {
  it('POST /api/riders/:id/location enforces role and self ownership', async () => {
    const { redis, redisPub } = createFakeRedisEnv();
    const pool = { query: vi.fn() } as unknown as Pool;
    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const customerRes = await request(app)
      .post(`/api/riders/${RIDER_1}/location`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ lat: 12.97, lng: 77.59 });
    expect(customerRes.status).toBe(403);

    const otherRiderRes = await request(app)
      .post(`/api/riders/${RIDER_1}/location`)
      .set('Authorization', `Bearer ${rider2Token}`)
      .send({ lat: 12.97, lng: 77.59 });
    expect(otherRiderRes.status).toBe(403);
  });

  it('POST /api/riders/:id/location rejects out-of-range coordinates with 400', async () => {
    const { redis, redisPub } = createFakeRedisEnv();
    const pool = { query: vi.fn() } as unknown as Pool;
    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const res = await request(app)
      .post(`/api/riders/${RIDER_1}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 95, lng: 200 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('POST /api/riders/:id/location writes only to Redis and throttles order publish to 1/2s', async () => {
    const { redis, redisPub, hashes, geoaddCalls, published } = createFakeRedisEnv();
    const pool = {
      query: vi.fn(async (sql: string) => {
        expect(sql).toMatch(/^\s*SELECT/i);
        return { rows: [{ id: ORDER_1 }], rowCount: 1 };
      }),
    } as unknown as Pool;
    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const first = await request(app)
      .post(`/api/riders/${RIDER_1}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 12.9716, lng: 77.5946 });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ok: true });

    const second = await request(app)
      .post(`/api/riders/${RIDER_1}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 12.972, lng: 77.595 });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ok: true });

    expect(geoaddCalls).toEqual([
      ['riders:geo', 77.5946, 12.9716, RIDER_1],
      ['riders:geo', 77.595, 12.972, RIDER_1],
    ]);
    expect(hashes.get(`rider:${RIDER_1}`)).toMatchObject({
      lat: '12.972',
      lng: '77.595',
    });
    expect(published).toHaveLength(1);
    expect(published[0]?.channel).toBe(`order:${ORDER_1}`);
    expect(JSON.parse(published[0]!.message)).toMatchObject({
      type: 'rider.location',
      order_id: ORDER_1,
      rider_id: RIDER_1,
      lat: 12.9716,
      lng: 77.5946,
    });
    // First cold ping queried PG once and repopulated Redis; second ping skipped PG completely.
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('GET /api/riders/:id/offers returns exact shape and enforces rider self access', async () => {
    const { redis, redisPub } = createFakeRedisEnv();
    let offerRows: Array<{ offer_id: string; order_id: string }> = [];
    const pool = {
      query: vi.fn(async () => ({ rows: offerRows, rowCount: offerRows.length })),
    } as unknown as Pool;
    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const other = await request(app)
      .get(`/api/riders/${RIDER_1}/offers`)
      .set('Authorization', `Bearer ${rider2Token}`);
    expect(other.status).toBe(403);

    const empty = await request(app)
      .get(`/api/riders/${RIDER_1}/offers`)
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ offers: [] });

    offerRows = [{ offer_id: OFFER_1, order_id: ORDER_1 }];
    const withOffer = await request(app)
      .get(`/api/riders/${RIDER_1}/offers`)
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(withOffer.status).toBe(200);
    expect(withOffer.body).toEqual({
      offers: [{ offer_id: OFFER_1, order_id: ORDER_1 }],
    });
  });
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import Redis from 'ioredis';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { signToken } from '../src/auth/jwt';
import { runMigrations } from '../src/db/migrate';
import { dispatchBackoffMs } from '../src/dispatch/queue';
import {
  runDispatch,
  runDispatchSweeper,
  runOfferExpiry,
} from '../src/dispatch/worker';

const TEST_SECRET = 'dispatch-race-test-secret';

function loadDbAndRedisUrls(): { databaseUrl: string; redisUrl: string } {
  const envPath = path.resolve(process.cwd(), '.env');
  const parsed = fs.existsSync(envPath)
    ? dotenv.parse(fs.readFileSync(envPath, 'utf8'))
    : {};

  return {
    databaseUrl:
      parsed.DATABASE_URL ||
      process.env.DATABASE_URL ||
      'postgres://tomato:tomato@localhost:5432/tomato',
    redisUrl: parsed.REDIS_URL || process.env.REDIS_URL || 'redis://localhost:6379',
  };
}

const { databaseUrl, redisUrl } = loadDbAndRedisUrls();

describe('dispatch backoff', () => {
  it('backs off 5s -> 15s -> 30s capped', () => {
    expect(dispatchBackoffMs(1)).toBe(5_000);
    expect(dispatchBackoffMs(2)).toBe(15_000);
    expect(dispatchBackoffMs(3)).toBe(30_000);
    expect(dispatchBackoffMs(10)).toBe(30_000);
  });
});

describe('dispatch & accept race tests (real Postgres + Redis)', () => {
  let pool: Pool;
  let redis: Redis;
  let redisPub: Redis;
  let ready = false;

  const createdActorIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdOfferIds: string[] = [];

  async function seedActor(role: 'customer' | 'restaurant' | 'rider', capacity = 2) {
    const id = crypto.randomUUID();
    await pool.query(
      'INSERT INTO actors (id, role, name, capacity) VALUES ($1, $2, $3, $4)',
      [id, role, `race-${role}-${id.slice(0, 8)}`, capacity],
    );
    createdActorIds.push(id);
    return { id, token: signToken({ id, role }, TEST_SECRET) };
  }

  async function seedRiderLocation(riderId: string, lat: number, lng: number, ageMs = 0) {
    const lastSeen = String(Date.now() - ageMs);
    await redis.geoadd('riders:geo', lng, lat, riderId);
    await redis.hset(`rider:${riderId}`, 'last_seen', lastSeen, 'lat', String(lat), 'lng', String(lng));
  }

  async function seedReadyOrder(
    customerId: string,
    restaurantId: string,
    pickupLat = 12.9716,
    pickupLng = 77.5946,
    readyAgeSeconds = 0,
  ) {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
         payment_status, idempotency_key, request_hash, version, placed_at, accepted_at, ready_at
       )
       VALUES (
         $1, $2, $3, 'READY', 200, $4, $5, $4, $5, 'SUCCEEDED', $6, 'race-hash', 2,
         now(), now(), now() - make_interval(secs => $7)
       )`,
      [id, customerId, restaurantId, pickupLat, pickupLng, `race-${id}`, readyAgeSeconds],
    );
    createdOrderIds.push(id);
    return id;
  }

  async function seedOffer(
    orderId: string,
    riderId: string,
    expiresOffsetSeconds = 30,
  ) {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', now() + make_interval(secs => $4))`,
      [id, orderId, riderId, expiresOffsetSeconds],
    );
    createdOfferIds.push(id);
    return id;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 30 });
    redis = new Redis(redisUrl);
    redisPub = new Redis(redisUrl);
    await runMigrations(pool);
    await redis.ping();
    ready = true;
  });

  afterAll(async () => {
    if (!ready) {
      await pool?.end().catch(() => undefined);
      await redis?.quit().catch(() => undefined);
      await redisPub?.quit().catch(() => undefined);
      return;
    }

    if (createdOrderIds.length > 0) {
      await pool.query('DELETE FROM offers WHERE order_id = ANY($1::uuid[])', [createdOrderIds]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [createdOrderIds]);
    }
    if (createdOfferIds.length > 0) {
      await pool.query('DELETE FROM offers WHERE id = ANY($1::uuid[])', [createdOfferIds]);
    }
    if (createdActorIds.length > 0) {
      await pool.query('DELETE FROM actors WHERE id = ANY($1::uuid[])', [createdActorIds]);
      const pipe = redis.pipeline();
      for (const id of createdActorIds) {
        pipe.zrem('riders:geo', id);
        pipe.del(`rider:${id}`);
      }
      await pipe.exec();
    }

    await redisPub.quit();
    await redis.quit();
    await pool.end();
  });

  it('20 parallel accepts by same rider on same offer -> idempotent 200, single assignment, version incremented once', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 2);
    const orderId = await seedReadyOrder(customer.id, restaurant.id);
    const offerId = await seedOffer(orderId, rider.id, 30);

    const enqueueDispatch = vi.fn(async () => undefined);
    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch,
    });

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(responses.every((r) => r.body.id === orderId && r.body.rider_id === rider.id)).toBe(true);
    expect(responses.every((r) => r.body.version === 3)).toBe(true);

    const orderCheck = await pool.query<{ rider_id: string; version: number }>(
      'SELECT rider_id, version FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderCheck.rows[0]?.rider_id).toBe(rider.id);
    expect(orderCheck.rows[0]?.version).toBe(3);

    const offerCount = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM offers WHERE order_id = $1 AND status = 'ACCEPTED'`,
      [orderId],
    );
    expect(offerCount.rows[0]?.cnt).toBe(1);
  });

  it('accepting the same offer twice returns 200 both times with the same order (even if Redis publish fails)', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 2);
    const orderId = await seedReadyOrder(customer.id, restaurant.id);
    const offerId = await seedOffer(orderId, rider.id, 30);

    const failingPub = {
      publish: vi.fn(async () => {
        throw new Error('Redis publish temporarily down');
      }),
    } as unknown as Redis;

    const app = createApp({
      pool,
      redis,
      redisPub: failingPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const first = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(first.status).toBe(200);
    expect(first.body.id).toBe(orderId);
    expect(first.body.rider_id).toBe(rider.id);
    expect(first.body.version).toBe(3);

    const second = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(orderId);
    expect(second.body.rider_id).toBe(rider.id);
    expect(second.body.version).toBe(3);
    expect(second.body).toEqual(first.body);
  });

  it('capacity-2 rider with 5 parallel accepts -> exactly 2 succeed', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 2);

    const ordersAndOffers = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const orderId = await seedReadyOrder(customer.id, restaurant.id);
        const offerId = await seedOffer(orderId, rider.id, 30);
        return { orderId, offerId };
      }),
    );

    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const responses = await Promise.all(
      ordersAndOffers.map(({ offerId }) =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const successes = responses.filter((r) => r.status === 200);
    const atCapacity = responses.filter(
      (r) => r.status === 409 && r.body.error.code === 'RIDER_AT_CAPACITY',
    );

    expect(successes).toHaveLength(2);
    expect(atCapacity).toHaveLength(3);

    const assignedCheck = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
       FROM orders
       WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [rider.id],
    );
    expect(assignedCheck.rows[0]?.cnt).toBe(2);

    // Rejected offers must have rolled back to PENDING (not stuck ACCEPTED).
    const acceptedOfferCheck = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
       FROM offers
       WHERE rider_id = $1 AND status = 'ACCEPTED'`,
      [rider.id],
    );
    expect(acceptedOfferCheck.rows[0]?.cnt).toBe(2);
  });

  it('accept/reject after expiry -> 409, expiry re-dispatches and next nearest rider is offered', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const riderNear = await seedActor('rider', 2);
    const riderNext = await seedActor('rider', 2);

    // Isolated pickup location so no stray riders interfere.
    const pickupLat = 13.5;
    const pickupLng = 77.5;
    // riderNear is ~0.2 km away, riderNext is ~3.5 km away (exercises 2km -> 5km radius expansion).
    await seedRiderLocation(riderNear.id, 13.5018, 77.5);
    await seedRiderLocation(riderNext.id, 13.5315, 77.5);

    const orderId = await seedReadyOrder(customer.id, restaurant.id, pickupLat, pickupLng);
    const expiredOfferId = await seedOffer(orderId, riderNear.id, -5);

    const enqueueDispatch = vi.fn(async () => undefined);
    const enqueueOfferExpiry = vi.fn(async () => undefined);
    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch,
    });

    // Accept and reject both fail because expires_at <= clock_timestamp() even before expiry job runs.
    const lateAccept = await request(app)
      .post(`/api/riders/${riderNear.id}/offers/${expiredOfferId}/accept`)
      .set('Authorization', `Bearer ${riderNear.token}`);
    expect(lateAccept.status).toBe(409);
    expect(lateAccept.body.error.code).toBe('OFFER_NOT_AVAILABLE');

    const lateReject = await request(app)
      .post(`/api/riders/${riderNear.id}/offers/${expiredOfferId}/reject`)
      .set('Authorization', `Bearer ${riderNear.token}`);
    expect(lateReject.status).toBe(409);
    expect(lateReject.body.error.code).toBe('OFFER_NOT_AVAILABLE');

    const expiryResult = await runOfferExpiry(
      { pool, enqueueDispatch },
      expiredOfferId,
    );
    expect(expiryResult).toEqual({
      outcome: 'expired',
      offerId: expiredOfferId,
      orderId,
    });
    expect(enqueueDispatch).toHaveBeenCalledWith(orderId, {
      attempt: 1,
      delayMs: 0,
      jobKey: `exp-${expiredOfferId}`,
    });

    // Running expiry a second time is a no-op.
    const secondExpiry = await runOfferExpiry(
      { pool, enqueueDispatch },
      expiredOfferId,
    );
    expect(secondExpiry).toEqual({ outcome: 'skipped' });

    // Running expiry on a non-expired PENDING offer is a no-op.
    const liveOfferId = await seedOffer(orderId, riderNear.id, 30);
    const earlyExpiry = await runOfferExpiry({ pool, enqueueDispatch }, liveOfferId);
    expect(earlyExpiry).toEqual({ outcome: 'skipped' });
    await pool.query('DELETE FROM offers WHERE id = $1', [liveOfferId]);

    // Re-dispatch skips riderNear (already offered) and selects riderNext via 5km radius.
    const dispatchResult = await runDispatch(
      { pool, redis, redisPub, enqueueDispatch, enqueueOfferExpiry },
      orderId,
      1,
    );
    expect(dispatchResult.outcome).toBe('offered');
    if (dispatchResult.outcome === 'offered') {
      createdOfferIds.push(dispatchResult.offerId);
      expect(dispatchResult.riderId).toBe(riderNext.id);
      expect(dispatchResult.radiusKm).toBe(5);
      expect(enqueueOfferExpiry).toHaveBeenCalledWith(
        dispatchResult.offerId,
        orderId,
        30_000,
      );
    }
  });

  it('sweeper expires stale PENDING offer and re-dispatches orphaned READY order', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider1 = await seedActor('rider', 2);
    const rider2 = await seedActor('rider', 2);

    const pickupLat = 15.5;
    const pickupLng = 79.5;
    await seedRiderLocation(rider1.id, 15.501, 79.5);
    await seedRiderLocation(rider2.id, 15.502, 79.5);

    const orderId = await seedReadyOrder(customer.id, restaurant.id, pickupLat, pickupLng, 15);
    const freshOrderId = await seedReadyOrder(customer.id, restaurant.id, pickupLat, pickupLng, 0);
    const staleOfferId = await seedOffer(orderId, rider1.id, -10);

    const enqueueDispatch = vi.fn(async () => undefined);
    const enqueueOfferExpiry = vi.fn(async () => undefined);

    const sweepRes = await runDispatchSweeper({ pool, enqueueDispatch });
    expect(sweepRes.expiredCount).toBeGreaterThanOrEqual(1);
    expect(sweepRes.requeuedOrderIds).toContain(orderId);
    // Fresh READY order (< 10s old) must not be swept prematurely.
    expect(sweepRes.requeuedOrderIds).not.toContain(freshOrderId);
    expect(enqueueDispatch).toHaveBeenCalledWith(
      orderId,
      expect.objectContaining({
        attempt: 1,
        delayMs: 0,
        jobKey: expect.stringMatching(/^sweep-/),
      }),
    );

    const staleCheck = await pool.query<{ status: string }>(
      'SELECT status FROM offers WHERE id = $1',
      [staleOfferId],
    );
    expect(staleCheck.rows[0]?.status).toBe('EXPIRED');

    const dispatchRes = await runDispatch(
      { pool, redis, redisPub, enqueueDispatch, enqueueOfferExpiry },
      orderId,
      1,
    );
    expect(dispatchRes.outcome).toBe('offered');
    if (dispatchRes.outcome === 'offered') {
      createdOfferIds.push(dispatchRes.offerId);
      expect(dispatchRes.riderId).toBe(rider2.id);
    }
  });

  it('reject followed by simulated enqueue failure still recovers via sweeper', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider1 = await seedActor('rider', 2);
    const rider2 = await seedActor('rider', 2);

    const pickupLat = 16.5;
    const pickupLng = 80.5;
    await seedRiderLocation(rider1.id, 16.501, 80.5);
    await seedRiderLocation(rider2.id, 16.502, 80.5);

    const orderId = await seedReadyOrder(customer.id, restaurant.id, pickupLat, pickupLng, 15);
    const offerId = await seedOffer(orderId, rider1.id, 30);

    const failingEnqueue = vi.fn(async () => {
      throw new Error('Redis temporarily unavailable');
    });

    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: failingEnqueue,
    });

    const rejectRes = await request(app)
      .post(`/api/riders/${rider1.id}/offers/${offerId}/reject`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(rejectRes.status).toBe(500);
    expect(failingEnqueue).toHaveBeenCalledTimes(1);

    // Offer was still durably transitioned to REJECTED in Postgres.
    const offerRow = await pool.query<{ status: string }>(
      'SELECT status FROM offers WHERE id = $1',
      [offerId],
    );
    expect(offerRow.rows[0]?.status).toBe('REJECTED');

    // Sweeper recovers the orphaned READY order and enqueues dispatch again.
    const recoveringEnqueue = vi.fn(async () => undefined);
    const enqueueOfferExpiry = vi.fn(async () => undefined);

    const sweepRes = await runDispatchSweeper({
      pool,
      enqueueDispatch: recoveringEnqueue,
    });
    expect(sweepRes.requeuedOrderIds).toContain(orderId);
    expect(recoveringEnqueue).toHaveBeenCalledWith(
      orderId,
      expect.objectContaining({
        attempt: 1,
        delayMs: 0,
        jobKey: expect.stringMatching(/^sweep-/),
      }),
    );

    const redispatch = await runDispatch(
      { pool, redis, redisPub, enqueueDispatch: recoveringEnqueue, enqueueOfferExpiry },
      orderId,
      1,
    );
    expect(redispatch.outcome).toBe('offered');
    if (redispatch.outcome === 'offered') {
      createdOfferIds.push(redispatch.offerId);
      expect(redispatch.riderId).toBe(rider2.id);
    }
  });

  it('duplicate parallel dispatch jobs -> exactly one live offer', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider1 = await seedActor('rider', 2);
    const rider2 = await seedActor('rider', 2);

    const pickupLat = 14.5;
    const pickupLng = 78.5;
    await seedRiderLocation(rider1.id, 14.501, 78.5);
    await seedRiderLocation(rider2.id, 14.502, 78.5);

    const orderId = await seedReadyOrder(customer.id, restaurant.id, pickupLat, pickupLng);

    const enqueueDispatch = vi.fn(async () => undefined);
    const enqueueOfferExpiry = vi.fn(async () => undefined);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        runDispatch(
          { pool, redis, redisPub, enqueueDispatch, enqueueOfferExpiry },
          orderId,
          idx + 1,
        ),
      ),
    );

    const offered = results.filter((r) => r.outcome === 'offered');
    expect(offered).toHaveLength(1);

    const liveOffers = await pool.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id
       FROM offers
       WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`,
      [orderId],
    );
    expect(liveOffers.rows).toHaveLength(1);
    if (liveOffers.rows[0]) {
      createdOfferIds.push(liveOffers.rows[0].id);
    }
  });

  it('reject transitions PENDING -> REJECTED and enqueues dispatch', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 2);
    const orderId = await seedReadyOrder(customer.id, restaurant.id);
    const offerId = await seedOffer(orderId, rider.id, 30);

    const enqueueDispatch = vi.fn(async () => undefined);
    const app = createApp({
      pool,
      redis,
      redisPub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch,
    });

    const res = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/reject`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      offer_id: offerId,
      order_id: orderId,
      status: 'REJECTED',
    });
    expect(enqueueDispatch).toHaveBeenCalledWith(orderId, {
      attempt: 1,
      delayMs: 0,
      jobKey: `rej-${offerId}`,
    });

    const secondReject = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/reject`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(secondReject.status).toBe(409);
  });

  it('requeues with backoff when no eligible rider is available', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    // Remote ocean coordinate with zero riders within 10km.
    const orderId = await seedReadyOrder(customer.id, restaurant.id, 0, 0);

    const enqueueDispatch = vi.fn(async () => undefined);
    const enqueueOfferExpiry = vi.fn(async () => undefined);

    const res = await runDispatch(
      { pool, redis, redisPub, enqueueDispatch, enqueueOfferExpiry },
      orderId,
      1,
    );
    expect(res).toEqual({ outcome: 'requeued', nextAttempt: 2, delayMs: 5_000 });
    expect(enqueueDispatch).toHaveBeenCalledWith(orderId, {
      attempt: 2,
      delayMs: 5_000,
    });
  });
});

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
import type { SerializedOrder } from '../src/orders/router';
import { classifyDelay } from '../src/support/tools';

const TEST_SECRET = 'support-test-secret';

function loadUrls(): { databaseUrl: string; redisUrl: string } {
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

function makeOrder(overrides: Partial<SerializedOrder>): SerializedOrder {
  const base = '2026-12-27T00:00:00.000Z';
  return {
    id: crypto.randomUUID(),
    status: 'PLACED',
    total: 100,
    customer_id: crypto.randomUUID(),
    restaurant_id: crypto.randomUUID(),
    rider_id: null,
    payment_status: 'SUCCEEDED',
    pickup: { lat: 12.9716, lng: 77.5946 },
    dropoff: { lat: 13.0616, lng: 77.5946 },
    version: 0,
    placed_at: base,
    accepted_at: null,
    ready_at: null,
    picked_up_at: null,
    delivered_at: null,
    cancelled_at: null,
    created_at: base,
    updated_at: base,
    ...overrides,
  };
}

describe('classifyDelay', () => {
  const nowMs = Date.parse('2026-12-27T00:20:00.000Z');

  it('returns PAYMENT_PENDING when order is unpaid', () => {
    const res = classifyDelay(
      makeOrder({ status: 'PLACED', payment_status: 'PENDING' }),
      null,
      nowMs,
    );
    expect(res.reason).toBe('PAYMENT_PENDING');
    expect(res.evidence.payment_status).toBe('PENDING');
  });

  it('returns RESTAURANT_DELAY when paid PLACED > 5m or ACCEPTED > 15m', () => {
    const placedLate = classifyDelay(
      makeOrder({
        status: 'PLACED',
        placed_at: '2026-12-27T00:10:00.000Z',
      }),
      null,
      nowMs,
    );
    expect(placedLate.reason).toBe('RESTAURANT_DELAY');

    const acceptedLate = classifyDelay(
      makeOrder({
        status: 'ACCEPTED',
        accepted_at: '2026-12-27T00:00:00.000Z',
      }),
      null,
      nowMs,
    );
    expect(acceptedLate.reason).toBe('RESTAURANT_DELAY');
  });

  it('returns NO_RIDER_AVAILABLE when READY with no rider assigned', () => {
    const res = classifyDelay(
      makeOrder({ status: 'READY', rider_id: null }),
      null,
      nowMs,
    );
    expect(res.reason).toBe('NO_RIDER_AVAILABLE');
  });

  it('returns RIDER_DELAY when rider location is stale or transit takes too long', () => {
    const riderId = crypto.randomUUID();
    const stale = classifyDelay(
      makeOrder({
        status: 'PICKED_UP',
        rider_id: riderId,
        picked_up_at: '2026-12-27T00:15:00.000Z',
      }),
      {
        lat: 12.9716,
        lng: 77.5946,
        last_seen: '2026-12-27T00:17:00.000Z',
        last_seen_ms: nowMs - 180_000,
      },
      nowMs,
    );
    expect(stale.reason).toBe('RIDER_DELAY');
  });

  it('returns ON_TIME when PICKED_UP with fresh rider location within SLA', () => {
    const riderId = crypto.randomUUID();
    const onTime = classifyDelay(
      makeOrder({
        status: 'PICKED_UP',
        rider_id: riderId,
        picked_up_at: '2026-12-27T00:15:00.000Z',
      }),
      {
        lat: 12.9716,
        lng: 77.5946,
        last_seen: '2026-12-27T00:19:50.000Z',
        last_seen_ms: nowMs - 10_000,
      },
      nowMs,
    );
    expect(onTime.reason).toBe('ON_TIME');
    expect(onTime.evidence.eta_minutes).toBe(24);
  });
});

describe('Support endpoints (LLM disabled fallback + real Postgres/Redis)', () => {
  const { databaseUrl, redisUrl } = loadUrls();
  let pool: Pool;
  let redis: Redis;
  const actorIds: string[] = [];
  const orderIds: string[] = [];

  async function seedActor(role: 'customer' | 'restaurant' | 'rider' | 'admin') {
    const id = crypto.randomUUID();
    await pool.query('INSERT INTO actors (id, role, name) VALUES ($1, $2, $3)', [
      id,
      role,
      `support-${role}`,
    ]);
    actorIds.push(id);
    return { id, token: signToken({ id, role }, TEST_SECRET) };
  }

  async function seedOrder(opts: {
    customerId: string;
    restaurantId: string;
    riderId?: string | null;
    status: string;
    paymentStatus: string;
  }) {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, rider_id, status, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
         payment_status, idempotency_key, request_hash, version, placed_at, accepted_at, ready_at, picked_up_at
       )
       VALUES ($1, $2, $3, $4, $5, 200, 12.9716, 77.5946, 13.0616, 77.5946, $6, $7, 'sup', 0, now(), now(), now(), now())`,
      [
        id,
        opts.customerId,
        opts.restaurantId,
        opts.riderId ?? null,
        opts.status,
        opts.paymentStatus,
        `sup-${id}`,
      ],
    );
    orderIds.push(id);
    return id;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    redis = new Redis(redisUrl);
    await runMigrations(pool);
    await redis.ping();
  });

  afterAll(async () => {
    if (orderIds.length > 0) {
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
    }
    if (actorIds.length > 0) {
      await pool.query('DELETE FROM actors WHERE id = ANY($1::uuid[])', [actorIds]);
      for (const id of actorIds) {
        await redis.zrem('riders:geo', id);
        await redis.del(`rider:${id}`);
      }
    }
    await redis.quit();
    await pool.end();
  });

  it('PLACED unpaid fallback mentions PLACED and payment and does not claim a rider is coming', async () => {
    const cust = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const orderId = await seedOrder({
      customerId: cust.id,
      restaurantId: rest.id,
      status: 'PLACED',
      paymentStatus: 'PENDING',
    });

    const app = createApp({ pool, redis, jwtSecret: TEST_SECRET });

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'where is my order?' });

    expect(res.status).toBe(200);
    expect(res.body.order_status).toBe('PLACED');
    expect(res.body.eta_minutes).toBeNull();
    expect(res.body.delay_reason).toBe('PAYMENT_PENDING');
    expect(res.body.answer).toContain('PLACED');
    expect(res.body.answer.toLowerCase()).toContain('payment');
    expect(res.body.answer.toLowerCase()).not.toContain('on the way');
  });

  it('READY with no rider mentions READY and never claims a rider is coming', async () => {
    const cust = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const orderId = await seedOrder({
      customerId: cust.id,
      restaurantId: rest.id,
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      riderId: null,
    });

    const app = createApp({ pool, redis, jwtSecret: TEST_SECRET });

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'where is my order?' });

    expect(res.status).toBe(200);
    expect(res.body.order_status).toBe('READY');
    expect(res.body.eta_minutes).toBeNull();
    expect(res.body.delay_reason).toBe('NO_RIDER_AVAILABLE');
    expect(res.body.answer).toContain('READY');
    expect(res.body.answer.toLowerCase()).toContain('no rider');
    expect(res.body.answer.toLowerCase()).not.toContain('rider is coming');
    expect(res.body.answer.toLowerCase()).not.toContain('on the way');
  });

  it('PICKED_UP with fresh rider location contains real status and ETA', async () => {
    const cust = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const rider = await seedActor('rider');
    const orderId = await seedOrder({
      customerId: cust.id,
      restaurantId: rest.id,
      riderId: rider.id,
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
    });

    await redis.hset(
      `rider:${rider.id}`,
      'last_seen',
      String(Date.now()),
      'lat',
      '12.9716',
      'lng',
      '77.5946',
    );

    const app = createApp({ pool, redis, jwtSecret: TEST_SECRET });

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'where is my order?' });

    expect(res.status).toBe(200);
    expect(res.body.order_status).toBe('PICKED_UP');
    expect(res.body.eta_minutes).toBe(24);
    expect(res.body.delay_reason).toBe('ON_TIME');
    expect(res.body.answer).toContain('PICKED_UP');
    expect(res.body.answer).toContain('24 min');
  });

  it('enforces RBAC on /api/support/ask and /api/orders/:id/delay', async () => {
    const cust = await seedActor('customer');
    const otherCust = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const otherRest = await seedActor('restaurant');
    const admin = await seedActor('admin');
    const orderId = await seedOrder({
      customerId: cust.id,
      restaurantId: rest.id,
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
    });

    const app = createApp({ pool, redis, jwtSecret: TEST_SECRET });

    const otherAsk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${otherCust.token}`)
      .send({ order_id: orderId, question: 'status?' });
    expect(otherAsk.status).toBe(403);

    const custDelay = await request(app)
      .get(`/api/orders/${orderId}/delay`)
      .set('Authorization', `Bearer ${cust.token}`);
    expect(custDelay.status).toBe(403);

    const otherRestDelay = await request(app)
      .get(`/api/orders/${orderId}/delay`)
      .set('Authorization', `Bearer ${otherRest.token}`);
    expect(otherRestDelay.status).toBe(403);

    const restDelay = await request(app)
      .get(`/api/orders/${orderId}/delay`)
      .set('Authorization', `Bearer ${rest.token}`);
    expect(restDelay.status).toBe(200);
    expect(restDelay.body.reason).toBe('NO_RIDER_AVAILABLE');
    expect(restDelay.body.evidence.status).toBe('READY');

    const adminDelay = await request(app)
      .get(`/api/orders/${orderId}/delay`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminDelay.status).toBe(200);
    expect(adminDelay.body.reason).toBe('NO_RIDER_AVAILABLE');
  });

  it('uses gemini-3.5-flash-lite by default, honors GEMINI_MODEL override, logs body on failure without key, and falls back to 200', async () => {
    const cust = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const orderId = await seedOrder({
      customerId: cust.id,
      restaurantId: rest.id,
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
    });

    const apiKey = 'super-secret-gemini-key';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":{"message":"model not found"}}', { status: 404 }),
    );
    const errorLogSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const defaultApp = createApp({
        pool,
        redis,
        jwtSecret: TEST_SECRET,
        geminiApiKey: apiKey,
      });

      const res1 = await request(defaultApp)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${cust.token}`)
        .send({ order_id: orderId, question: 'where is my order?' });

      expect(res1.status).toBe(200);
      expect(res1.body.order_status).toBe('READY');
      expect(res1.body.delay_reason).toBe('NO_RIDER_AVAILABLE');
      expect(fetchSpy.mock.calls[0]?.[0]).toContain(
        '/models/gemini-3.5-flash-lite:generateContent',
      );
      const logged = errorLogSpy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
      expect(logged).toContain('model not found');
      expect(logged).not.toContain(apiKey);

      const overrideApp = createApp({
        pool,
        redis,
        jwtSecret: TEST_SECRET,
        geminiApiKey: apiKey,
        geminiModel: 'gemini-custom-test',
      });
      await request(overrideApp)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${cust.token}`)
        .send({ order_id: orderId, question: 'where is my order?' });
      expect(fetchSpy.mock.calls[1]?.[0]).toContain(
        '/models/gemini-custom-test:generateContent',
      );
    } finally {
      fetchSpy.mockRestore();
      errorLogSpy.mockRestore();
    }
  });
});

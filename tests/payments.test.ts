import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import type Redis from 'ioredis';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { signToken } from '../src/auth/jwt';
import { runMigrations } from '../src/db/migrate';
import {
  computeWebhookSignature,
  formatSignatureHeader,
} from '../src/payments/router';

const JWT_SECRET = 'payments-test-jwt-secret';
const WEBHOOK_SECRET = 'whsec_unit_test_secret';

function loadDatabaseUrl(): string {
  const envPath = path.resolve(process.cwd(), '.env');
  const parsed = fs.existsSync(envPath)
    ? dotenv.parse(fs.readFileSync(envPath, 'utf8'))
    : {};
  return (
    parsed.DATABASE_URL ||
    process.env.DATABASE_URL ||
    'postgres://tomato:tomato@localhost:5432/tomato'
  );
}

function buildSigned(payload: unknown, timestamp: number, secret = WEBHOOK_SECRET) {
  const rawBody = JSON.stringify(payload);
  const sig = computeWebhookSignature(secret, timestamp, Buffer.from(rawBody, 'utf8'));
  return { rawBody, header: formatSignatureHeader(timestamp, sig) };
}

describe('Payment webhook (real Postgres)', () => {
  let pool: Pool;
  const createdActorIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdEventIds: string[] = [];

  async function seedActor(role: 'customer' | 'restaurant') {
    const id = crypto.randomUUID();
    await pool.query(
      'INSERT INTO actors (id, role, name) VALUES ($1, $2, $3)',
      [id, role, `pay-test-${role}`],
    );
    createdActorIds.push(id);
    return { id, token: signToken({ id, role }, JWT_SECRET) };
  }

  async function seedPlacedOrder(customerId: string, restaurantId: string, total = 249.5) {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
         payment_status, idempotency_key, request_hash, version, placed_at
       )
       VALUES ($1, $2, $3, 'PLACED', $4, 12.97, 77.59, 12.98, 77.60, 'PENDING', $5, 'pay-hash', 0, now())`,
      [id, customerId, restaurantId, total, `pay-${id}`],
    );
    createdOrderIds.push(id);
    return id;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: loadDatabaseUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await pool.query('DELETE FROM payment_events WHERE id = ANY($1::text[])', [
        createdEventIds,
      ]);
    }
    if (createdOrderIds.length > 0) {
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [
        createdOrderIds,
      ]);
    }
    if (createdActorIds.length > 0) {
      await pool.query('DELETE FROM actors WHERE id = ANY($1::uuid[])', [
        createdActorIds,
      ]);
    }
    await pool.end();
  });

  it('valid webhook marks order paid, publishes event, and unblocks ACCEPTED', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const orderId = await seedPlacedOrder(customer.id, restaurant.id, 249.5);
    const eventId = `evt_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const published: Array<{ channel: string; message: string }> = [];
    const redisPub = {
      publish: vi.fn(async (channel: string, message: string) => {
        published.push({ channel, message });
        return 1;
      }),
    } as unknown as Redis;

    const app = createApp({
      pool,
      redisPub,
      jwtSecret: JWT_SECRET,
      paymentWebhookSecret: WEBHOOK_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    // Cannot accept before payment succeeds.
    const blockedAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(blockedAccept.status).toBe(409);
    expect(blockedAccept.body.error.code).toBe('PAYMENT_PENDING');

    const now = Math.floor(Date.now() / 1000);
    const { rawBody, header } = buildSigned(
      {
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 249.5 },
      },
      now,
    );

    const hookRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(rawBody);

    expect(hookRes.status).toBe(200);
    expect(hookRes.body).toEqual({ received: true, duplicate: false });

    const orderRow = await pool.query<{ payment_status: string }>(
      'SELECT payment_status FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderRow.rows[0]?.payment_status).toBe('SUCCEEDED');

    expect(published).toHaveLength(1);
    expect(published[0]?.channel).toBe(`order:${orderId}`);
    expect(JSON.parse(published[0]!.message)).toMatchObject({
      type: 'payment.succeeded',
      order_id: orderId,
      payment_event_id: eventId,
      payment_status: 'SUCCEEDED',
    });

    // Now restaurant can accept the order.
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
  });

  it('forged or tampered signature returns 400 INVALID_SIGNATURE and order stays unpaid', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const orderId = await seedPlacedOrder(customer.id, restaurant.id, 100);
    const eventId = `evt_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const app = createApp({
      pool,
      jwtSecret: JWT_SECRET,
      paymentWebhookSecret: WEBHOOK_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const now = Math.floor(Date.now() / 1000);
    const { header } = buildSigned(
      {
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 100 },
      },
      now,
    );

    // Send modified body with original signature.
    const tamperedBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 101 },
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(tamperedBody);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');

    // Missing header also returns 400 INVALID_SIGNATURE.
    const missing = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(tamperedBody);
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('INVALID_SIGNATURE');

    const orderRow = await pool.query<{ payment_status: string }>(
      'SELECT payment_status FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderRow.rows[0]?.payment_status).toBe('PENDING');

    const eventRow = await pool.query('SELECT id FROM payment_events WHERE id = $1', [
      eventId,
    ]);
    expect(eventRow.rowCount).toBe(0);
  });

  it('replay duplicate event returns 200 duplicate:true with no second state change or publish', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const orderId = await seedPlacedOrder(customer.id, restaurant.id, 150);
    const eventId = `evt_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const publish = vi.fn(async () => 1);
    const redisPub = { publish } as unknown as Redis;
    const app = createApp({
      pool,
      redisPub,
      jwtSecret: JWT_SECRET,
      paymentWebhookSecret: WEBHOOK_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const now = Math.floor(Date.now() / 1000);
    const { rawBody, header } = buildSigned(
      {
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 150 },
      },
      now,
    );

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(rawBody);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ received: true, duplicate: false });

    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(rawBody);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ received: true, duplicate: true });

    expect(publish).toHaveBeenCalledTimes(1);
    const eventRows = await pool.query(
      'SELECT id FROM payment_events WHERE id = $1',
      [eventId],
    );
    expect(eventRows.rowCount).toBe(1);
  });

  it('rejects stale or future-skewed timestamps (>300s) with 400 INVALID_SIGNATURE', async () => {
    const app = createApp({
      pool,
      jwtSecret: JWT_SECRET,
      paymentWebhookSecret: WEBHOOK_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const now = Math.floor(Date.now() / 1000);
    const payload = {
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: crypto.randomUUID(), amount: 50 },
    };

    const stale = buildSigned(payload, now - 301);
    const staleRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', stale.header)
      .send(stale.rawBody);
    expect(staleRes.status).toBe(400);
    expect(staleRes.body.error.code).toBe('INVALID_SIGNATURE');

    const future = buildSigned(payload, now + 301);
    const futureRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', future.header)
      .send(future.rawBody);
    expect(futureRes.status).toBe(400);
    expect(futureRes.body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('records amount mismatch and unknown order with 200 and never 500', async () => {
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const orderId = await seedPlacedOrder(customer.id, restaurant.id, 300);

    const mismatchEventId = `evt_${crypto.randomUUID()}`;
    const unknownEventId = `evt_${crypto.randomUUID()}`;
    createdEventIds.push(mismatchEventId, unknownEventId);

    const app = createApp({
      pool,
      jwtSecret: JWT_SECRET,
      paymentWebhookSecret: WEBHOOK_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    const now = Math.floor(Date.now() / 1000);

    const mismatch = buildSigned(
      {
        id: mismatchEventId,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 299 },
      },
      now,
    );
    const mismatchRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', mismatch.header)
      .send(mismatch.rawBody);
    expect(mismatchRes.status).toBe(200);
    expect(mismatchRes.body).toEqual({ received: true, duplicate: false });

    const orderRow = await pool.query<{ payment_status: string }>(
      'SELECT payment_status FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderRow.rows[0]?.payment_status).toBe('PENDING');

    const unknown = buildSigned(
      {
        id: unknownEventId,
        type: 'payment.succeeded',
        data: { order_id: crypto.randomUUID(), amount: 300 },
      },
      now,
    );
    const unknownRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', unknown.header)
      .send(unknown.rawBody);
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.body).toEqual({ received: true, duplicate: false });

    const recorded = await pool.query(
      'SELECT id FROM payment_events WHERE id = ANY($1::text[])',
      [[mismatchEventId, unknownEventId]],
    );
    expect(recorded.rowCount).toBe(2);
  });
});

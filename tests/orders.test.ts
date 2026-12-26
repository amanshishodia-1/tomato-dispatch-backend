import type Redis from 'ioredis';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { signToken } from '../src/auth/jwt';
import type { OrderRow } from '../src/orders/router';

const TEST_SECRET = 'orders-test-secret';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const RESTAURANT_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_RESTAURANT_ID = '44444444-4444-4444-8444-444444444444';
const RIDER_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_RIDER_ID = '66666666-6666-4666-8666-666666666666';
const ADMIN_ID = '77777777-7777-4777-8777-777777777777';

function createInMemoryOrderEnv() {
  const actors = new Map<string, string>([
    [CUSTOMER_ID, 'customer'],
    [OTHER_CUSTOMER_ID, 'customer'],
    [RESTAURANT_ID, 'restaurant'],
    [OTHER_RESTAURANT_ID, 'restaurant'],
    [RIDER_ID, 'rider'],
    [OTHER_RIDER_ID, 'rider'],
    [ADMIN_ID, 'admin'],
  ]);
  const orders = new Map<string, OrderRow>();
  const offers = new Map<string, { id: string; order_id: string; status: string }>();
  const published: Array<{ channel: string; message: string }> = [];
  const enqueued: string[] = [];

  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('SELECT role FROM actors WHERE id = $1')) {
        const role = actors.get(String(params[0]));
        return role
          ? { rows: [{ role }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('INSERT INTO orders')) {
        const [
          id,
          customerId,
          restaurantId,
          total,
          pickupLat,
          pickupLng,
          dropoffLat,
          dropoffLng,
          idempotencyKey,
          requestHash,
        ] = params as [
          string,
          string,
          string,
          number,
          number,
          number,
          number,
          number,
          string,
          string,
        ];

        for (const existing of orders.values()) {
          if (
            existing.customer_id === customerId &&
            existing.idempotency_key === idempotencyKey
          ) {
            return { rows: [], rowCount: 0 };
          }
        }

        const now = new Date();
        const row: OrderRow = {
          id,
          customer_id: customerId,
          restaurant_id: restaurantId,
          rider_id: null,
          status: 'PLACED',
          total: String(total),
          pickup_lat: pickupLat,
          pickup_lng: pickupLng,
          dropoff_lat: dropoffLat,
          dropoff_lng: dropoffLng,
          payment_status: 'PENDING',
          idempotency_key: idempotencyKey,
          request_hash: requestHash,
          version: 0,
          placed_at: now,
          accepted_at: null,
          ready_at: null,
          picked_up_at: null,
          delivered_at: null,
          cancelled_at: null,
          created_at: now,
          updated_at: now,
        };
        orders.set(id, row);
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.startsWith('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2')) {
        const [customerId, idempotencyKey] = params as [string, string];
        for (const row of orders.values()) {
          if (row.customer_id === customerId && row.idempotency_key === idempotencyKey) {
            return { rows: [{ ...row }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('SELECT * FROM orders WHERE id = $1')) {
        const row = orders.get(String(params[0]));
        return row ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('SELECT status, payment_status FROM orders WHERE id = $1')) {
        const row = orders.get(String(params[0]));
        return row
          ? {
              rows: [{ status: row.status, payment_status: row.payment_status }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 };
      }

      if (normalized.includes("SET status = 'ACCEPTED'")) {
        const row = orders.get(String(params[0]));
        if (!row || row.status !== 'PLACED' || row.payment_status !== 'SUCCEEDED') {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'ACCEPTED';
        row.accepted_at = new Date();
        row.version += 1;
        row.updated_at = new Date();
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.includes("SET status = 'READY'")) {
        const row = orders.get(String(params[0]));
        if (!row || row.status !== 'ACCEPTED') {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'READY';
        row.ready_at = new Date();
        row.version += 1;
        row.updated_at = new Date();
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.includes("SET status = 'PICKED_UP'")) {
        const row = orders.get(String(params[0]));
        if (!row || row.status !== 'READY' || row.rider_id !== String(params[1])) {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'PICKED_UP';
        row.picked_up_at = new Date();
        row.version += 1;
        row.updated_at = new Date();
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.includes("SET status = 'DELIVERED'")) {
        const row = orders.get(String(params[0]));
        if (!row || row.status !== 'PICKED_UP' || row.rider_id !== String(params[1])) {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'DELIVERED';
        row.delivered_at = new Date();
        row.version += 1;
        row.updated_at = new Date();
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.includes("SET status = 'CANCELLED'")) {
        const row = orders.get(String(params[0]));
        const allowed = params[1] as string[];
        if (!row || !allowed.includes(row.status)) {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'CANCELLED';
        row.cancelled_at = new Date();
        row.version += 1;
        row.updated_at = new Date();
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE offers SET status = 'EXPIRED'")) {
        const targetOrderId = String(params[0]);
        let count = 0;
        for (const offer of offers.values()) {
          if (offer.order_id === targetOrderId && offer.status === 'PENDING') {
            offer.status = 'EXPIRED';
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }

      throw new Error(`Unexpected SQL in fake pool: ${normalized}`);
    }),
  } as unknown as Pool;

  const redisPub = {
    publish: vi.fn(async (channel: string, message: string) => {
      published.push({ channel, message });
      return 1;
    }),
  } as unknown as Redis;

  const enqueueDispatch = vi.fn(async (orderId: string) => {
    enqueued.push(orderId);
  });

  const app = createApp({
    pool,
    redisPub,
    jwtSecret: TEST_SECRET,
    enqueueDispatch,
  });

  return { app, orders, offers, published, enqueued, redisPub, enqueueDispatch };
}

const sampleOrderBody = {
  restaurant_id: RESTAURANT_ID,
  items: [
    { name: 'Margherita', qty: 2, price: 150 },
    { name: 'Garlic Bread', qty: 1, price: 99.5 },
  ],
  pickup: { lat: 12.9716, lng: 77.5946 },
  dropoff: { lat: 12.9816, lng: 77.6046 },
};

const customerToken = signToken({ id: CUSTOMER_ID, role: 'customer' }, TEST_SECRET);
const otherCustomerToken = signToken({ id: OTHER_CUSTOMER_ID, role: 'customer' }, TEST_SECRET);
const restaurantToken = signToken({ id: RESTAURANT_ID, role: 'restaurant' }, TEST_SECRET);
const otherRestaurantToken = signToken({ id: OTHER_RESTAURANT_ID, role: 'restaurant' }, TEST_SECRET);
const riderToken = signToken({ id: RIDER_ID, role: 'rider' }, TEST_SECRET);
const otherRiderToken = signToken({ id: OTHER_RIDER_ID, role: 'rider' }, TEST_SECRET);
const adminToken = signToken({ id: ADMIN_ID, role: 'admin' }, TEST_SECRET);

describe('Orders module', () => {
  it('requires Idempotency-Key header on POST /api/orders', async () => {
    const { app } = createInMemoryOrderEnv();
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send(sampleOrderBody);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('rejects non-customer role on POST /api/orders with 403', async () => {
    const { app } = createInMemoryOrderEnv();
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${riderToken}`)
      .set('Idempotency-Key', 'idem-1')
      .send(sampleOrderBody);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('duplicate create returns same order id and creates only one row', async () => {
    const { app, orders, published } = createInMemoryOrderEnv();

    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-dup-1')
      .send(sampleOrderBody);

    expect(first.status).toBe(201);
    expect(first.body.status).toBe('PLACED');
    expect(first.body.payment_status).toBe('PENDING');
    expect(first.body.total).toBe(399.5);
    expect(first.body.pickup).toEqual(sampleOrderBody.pickup);
    expect(first.body.dropoff).toEqual(sampleOrderBody.dropoff);
    expect(first.body.placed_at).toBeTruthy();

    const second = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-dup-1')
      .send(sampleOrderBody);

    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(orders.size).toBe(1);
    expect(published).toHaveLength(1);
    expect(published[0]?.channel).toBe(`order:${first.body.id}`);
  });

  it('same Idempotency-Key with different body returns 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const { app } = createInMemoryOrderEnv();

    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-reuse-1')
      .send(sampleOrderBody);
    expect(first.status).toBe(201);

    const conflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-reuse-1')
      .send({ ...sampleOrderBody, total: 999 });

    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects PLACED -> READY with 409 ILLEGAL_TRANSITION', async () => {
    const { app, enqueued } = createInMemoryOrderEnv();

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-ready-1')
      .send(sampleOrderBody);

    const res = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ILLEGAL_TRANSITION');
    expect(enqueued).toHaveLength(0);
  });

  it('rejects ACCEPT before payment succeeds with 409 PAYMENT_PENDING', async () => {
    const { app } = createInMemoryOrderEnv();

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-pay-1')
      .send(sampleOrderBody);

    const res = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_PENDING');
  });

  it('rejects wrong role on status update with 403 and enforces GET access rules', async () => {
    const { app, orders } = createInMemoryOrderEnv();

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-rbac-1')
      .send(sampleOrderBody);
    const orderId = created.body.id as string;

    const wrongRoleAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'ACCEPTED' });
    expect(wrongRoleAccept.status).toBe(403);

    const wrongRestaurantAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${otherRestaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(wrongRestaurantAccept.status).toBe(403);

    const otherCustomerRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${otherCustomerToken}`);
    expect(otherCustomerRead.status).toBe(403);

    const unassignedRiderRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${riderToken}`);
    expect(unassignedRiderRead.status).toBe(403);

    const order = orders.get(orderId)!;
    order.rider_id = RIDER_ID;

    const assignedRiderRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${riderToken}`);
    expect(assignedRiderRead.status).toBe(200);

    const otherRiderRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${otherRiderToken}`);
    expect(otherRiderRead.status).toBe(403);

    const adminRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRead.status).toBe(200);

    const missing = await request(app)
      .get('/api/orders/99999999-9999-4999-8999-999999999999')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(missing.status).toBe(404);
  });

  it('runs full lifecycle PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, enqueues dispatch, and publishes events', async () => {
    const { app, orders, enqueued, published } = createInMemoryOrderEnv();

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-life-1')
      .send({
        restaurant_id: RESTAURANT_ID,
        total: 250,
        pickup: { lat: 12.9716, lng: 77.5946 },
        dropoff: { lat: 12.9816, lng: 77.6046 },
      });
    const orderId = created.body.id as string;

    const row = orders.get(orderId)!;
    row.payment_status = 'SUCCEEDED';

    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
    expect(accepted.body.version).toBe(1);
    expect(accepted.body.accepted_at).toBeTruthy();

    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');
    expect(ready.body.version).toBe(2);
    expect(ready.body.ready_at).toBeTruthy();
    expect(enqueued).toEqual([orderId]);

    row.rider_id = RIDER_ID;

    const pickedUp = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'PICKED_UP' });
    expect(pickedUp.status).toBe(200);
    expect(pickedUp.body.status).toBe('PICKED_UP');
    expect(pickedUp.body.version).toBe(3);
    expect(pickedUp.body.picked_up_at).toBeTruthy();

    const delivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'DELIVERED' });
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');
    expect(delivered.body.version).toBe(4);
    expect(delivered.body.delivered_at).toBeTruthy();

    const adminCancelDelivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED' });
    expect(adminCancelDelivered.status).toBe(409);
    expect(adminCancelDelivered.body.error.code).toBe('ILLEGAL_TRANSITION');

    expect(published).toHaveLength(5);
    expect(published.map((e) => JSON.parse(e.message).status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'READY',
      'PICKED_UP',
      'DELIVERED',
    ]);
  });

  it('allows admin to cancel in PICKED_UP and expires PENDING offers on cancel', async () => {
    const { app, orders, offers } = createInMemoryOrderEnv();

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-admin-pickup-cancel')
      .send(sampleOrderBody);
    const orderId = created.body.id as string;
    const row = orders.get(orderId)!;
    row.status = 'PICKED_UP';
    row.rider_id = RIDER_ID;
    offers.set('offer-1', { id: 'offer-1', order_id: orderId, status: 'PENDING' });

    const res = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
    expect(offers.get('offer-1')?.status).toBe('EXPIRED');
  });

  it('does not fail requests when publishOrderEvent or READY enqueueDispatch throws', async () => {
    const { app, orders, redisPub, enqueueDispatch } = createInMemoryOrderEnv();
    (redisPub.publish as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('Redis publish down'),
    );
    (enqueueDispatch as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('BullMQ down'),
    );

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-resilient-1')
      .send(sampleOrderBody);
    expect(created.status).toBe(201);

    const orderId = created.body.id as string;
    orders.get(orderId)!.payment_status = 'SUCCEEDED';

    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');

    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');
    expect(enqueueDispatch).toHaveBeenCalledWith(orderId, { attempt: 1 });
  });

  it('enforces cancellation rules for customer, restaurant, rider, and admin and expires pending offers', async () => {
    const { app, orders, offers } = createInMemoryOrderEnv();

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-cancel-1')
      .send(sampleOrderBody);
    const orderId = created.body.id as string;
    offers.set('offer-cancel-1', {
      id: 'offer-cancel-1',
      order_id: orderId,
      status: 'PENDING',
    });

    const riderCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'CANCELLED' });
    expect(riderCancel.status).toBe(403);

    const row = orders.get(orderId)!;
    row.status = 'READY';

    const customerCancelReady = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED' });
    expect(customerCancelReady.status).toBe(409);
    expect(customerCancelReady.body.error.code).toBe('ILLEGAL_TRANSITION');
    expect(offers.get('offer-cancel-1')?.status).toBe('PENDING');

    const restaurantCancelReady = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'CANCELLED' });
    expect(restaurantCancelReady.status).toBe(200);
    expect(restaurantCancelReady.body.status).toBe('CANCELLED');
    expect(restaurantCancelReady.body.cancelled_at).toBeTruthy();
    expect(offers.get('offer-cancel-1')?.status).toBe('EXPIRED');
  });
});

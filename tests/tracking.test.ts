import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import Redis from 'ioredis';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { signToken } from '../src/auth/jwt';
import { runMigrations } from '../src/db/migrate';
import { computeEtaMinutes, haversineKm } from '../src/tracking/eta';

const TEST_SECRET = 'tracking-test-secret';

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

describe('ETA calculator', () => {
  const order = {
    status: 'ACCEPTED',
    pickup: { lat: 12.9716, lng: 77.5946 },
    dropoff: { lat: 13.0616, lng: 77.5946 }, // ~10.008 km north of pickup
  };

  it('computes accurate haversine distance for known coordinates', () => {
    // 1 degree of latitude is ~111.195 km.
    const oneDegLat = haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 });
    expect(oneDegLat).toBeGreaterThan(111.0);
    expect(oneDegLat).toBeLessThan(111.4);

    // Pickup to dropoff (0.09 deg lat) is ~10.01 km.
    const pickupToDropoff = haversineKm(order.pickup, order.dropoff);
    expect(pickupToDropoff).toBeGreaterThan(9.9);
    expect(pickupToDropoff).toBeLessThan(10.1);
  });

  it('targets pickup for ACCEPTED/READY and dropoff for PICKED_UP at 25 km/h', () => {
    // Rider ~5 km south of pickup (10 km? 0.045 deg lat ~= 5.0 km -> 12 min at 25 km/h).
    const riderNearPickup = { lat: 12.9266, lng: 77.5946 };
    expect(computeEtaMinutes({ ...order, status: 'ACCEPTED' }, riderNearPickup)).toBe(12);
    expect(computeEtaMinutes({ ...order, status: 'READY' }, riderNearPickup)).toBe(12);

    // Rider at pickup -> PICKED_UP targets dropoff (~10.01 km -> 24 min at 25 km/h).
    expect(computeEtaMinutes({ ...order, status: 'PICKED_UP' }, order.pickup)).toBe(24);
  });

  it('returns minimum 1 minute when rider is right on top of target', () => {
    expect(computeEtaMinutes({ ...order, status: 'READY' }, order.pickup)).toBe(1);
    expect(computeEtaMinutes({ ...order, status: 'PICKED_UP' }, order.dropoff)).toBe(1);
  });

  it('returns null when there is no rider or order is not in active tracking status', () => {
    expect(computeEtaMinutes(order, null)).toBeNull();
    expect(computeEtaMinutes({ ...order, status: 'PLACED' }, order.pickup)).toBeNull();
    expect(computeEtaMinutes({ ...order, status: 'DELIVERED' }, order.dropoff)).toBeNull();
    expect(computeEtaMinutes({ ...order, status: 'CANCELLED' }, order.pickup)).toBeNull();
  });
});

describe('GET /api/orders/:id/track SSE (real Postgres + Redis)', () => {
  const { databaseUrl, redisUrl } = loadUrls();
  let pool: Pool;
  let redis: Redis;
  let redisPub: Redis;
  let redisSub: Redis;
  let server: http.Server;
  let port = 0;

  const actorIds: string[] = [];
  const orderIds: string[] = [];

  async function seedActor(role: 'customer' | 'restaurant' | 'rider' | 'admin') {
    const id = crypto.randomUUID();
    await pool.query('INSERT INTO actors (id, role, name) VALUES ($1, $2, $3)', [
      id,
      role,
      `track-${role}`,
    ]);
    actorIds.push(id);
    return { id, token: signToken({ id, role }, TEST_SECRET) };
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    redis = new Redis(redisUrl);
    redisPub = new Redis(redisUrl);
    redisSub = new Redis(redisUrl);
    await runMigrations(pool);
    await redis.ping();

    const app = createApp({
      pool,
      redis,
      redisPub,
      redisSub,
      jwtSecret: TEST_SECRET,
      enqueueDispatch: vi.fn(async () => undefined),
    });

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
    await redisSub.quit();
    await redisPub.quit();
    await redis.quit();
    await pool.end();
  });

  it('rejects non-owner customer and rider with 403', async () => {
    const owner = await seedActor('customer');
    const other = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const rider = await seedActor('rider');
    const orderId = crypto.randomUUID();
    orderIds.push(orderId);

    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, rider_id, status, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
         payment_status, idempotency_key, request_hash, version, placed_at
       )
       VALUES ($1, $2, $3, $4, 'READY', 100, 12.97, 77.59, 13.06, 77.59, 'SUCCEEDED', $5, 'trk', 2, now())`,
      [orderId, owner.id, rest.id, rider.id, `trk-${orderId}`],
    );

    const otherRes = await request(`http://127.0.0.1:${port}`)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${other.token}`);
    expect(otherRes.status).toBe(403);

    const riderRes = await request(`http://127.0.0.1:${port}`)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(riderRes.status).toBe(403);

    const badQueryToken = await request(`http://127.0.0.1:${port}`).get(
      `/api/orders/${orderId}/track?token=bad-token`,
    );
    expect(badQueryToken.status).toBe(401);

    const demoRes = await request(`http://127.0.0.1:${port}`).get('/demo');
    expect(demoRes.status).toBe(200);
    expect(demoRes.headers['content-type']).toContain('text/html');
    expect(demoRes.text).toContain('Tomato Dispatch — Live Demo');
  });

  it('supports ?token= query param on GET /api/orders/:id/track for EventSource', async () => {
    const owner = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const orderId = crypto.randomUUID();
    orderIds.push(orderId);

    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
         payment_status, idempotency_key, request_hash, version, placed_at
       )
       VALUES ($1, $2, $3, 'PLACED', 100, 12.97, 77.59, 13.06, 77.59, 'PENDING', $4, 'trk-q', 0, now())`,
      [orderId, owner.id, rest.id, `trk-q-${orderId}`],
    );

    const firstEvent = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => {
        req.destroy();
        reject(new Error('Timed out waiting for ?token= SSE snapshot'));
      }, 4000);
      const req = http.get(
        `http://127.0.0.1:${port}/api/orders/${orderId}/track?token=${encodeURIComponent(owner.token)}`,
        (res) => {
          expect(res.statusCode).toBe(200);
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const idx = buf.indexOf('\n\n');
            if (idx !== -1) {
              const line = buf.slice(0, idx);
              clearTimeout(timeout);
              req.destroy();
              resolve(JSON.parse(line.replace(/^data: /, '')) as Record<string, unknown>);
            }
          });
        },
      );
      req.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    expect(firstEvent).toMatchObject({
      type: 'snapshot',
      order: { id: orderId, status: 'PLACED' },
    });
  });

  it('streams snapshot first, then forwards location and status events with ETA', async () => {
    const owner = await seedActor('customer');
    const rest = await seedActor('restaurant');
    const rider = await seedActor('rider');
    const orderId = crypto.randomUUID();
    orderIds.push(orderId);

    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, rider_id, status, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
         payment_status, idempotency_key, request_hash, version, placed_at, accepted_at, ready_at
       )
       VALUES ($1, $2, $3, $4, 'READY', 100, 12.9716, 77.5946, 13.0616, 77.5946, 'SUCCEEDED', $5, 'trk', 2, now(), now(), now())`,
      [orderId, owner.id, rest.id, rider.id, `trk-${orderId}`],
    );
    await redis.hset(
      `rider:${rider.id}`,
      'last_seen',
      String(Date.now()),
      'lat',
      '12.9266',
      'lng',
      '77.5946',
    );

    const received: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        req.destroy();
        reject(new Error(`Timed out waiting for SSE events; got ${JSON.stringify(received)}`));
      }, 5000);

      const req = http.get(
        `http://127.0.0.1:${port}/api/orders/${orderId}/track`,
        {
          headers: { Authorization: `Bearer ${owner.token}` },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-type']).toContain('text/event-stream');
          let buffer = '';

          res.on('data', async (chunk) => {
            buffer += chunk.toString('utf8');
            const parts = buffer.split('\n\n');
            buffer = parts.pop() ?? '';

            for (const part of parts) {
              if (!part.startsWith('data: ')) {
                continue;
              }
              const payload = JSON.parse(part.slice(6)) as Record<string, unknown>;
              received.push(payload);

              if (received.length === 1) {
                // Trigger rider location ping and status update once snapshot arrives.
                await fetch(`http://127.0.0.1:${port}/api/riders/${rider.id}/location`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${rider.token}`,
                  },
                  body: JSON.stringify({ lat: 12.9716, lng: 77.5946 }),
                });

                await fetch(`http://127.0.0.1:${port}/api/orders/${orderId}/status`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${rider.token}`,
                  },
                  body: JSON.stringify({ status: 'PICKED_UP' }),
                });
              }

              if (received.length >= 3) {
                clearTimeout(timeout);
                req.destroy();
                resolve();
              }
            }
          });
        },
      );
      req.on('error', (err) => {
        if (received.length >= 3) {
          resolve();
          return;
        }
        clearTimeout(timeout);
        reject(err);
      });
    });

    expect(received[0]).toMatchObject({
      type: 'snapshot',
      rider: { lat: 12.9266, lng: 77.5946 },
      eta_minutes: 12,
    });
    expect(received[1]).toMatchObject({
      type: 'location',
      status: 'READY',
      rider: { lat: 12.9716, lng: 77.5946 },
      eta_minutes: 1,
    });
    expect(received[2]).toMatchObject({
      type: 'status',
      status: 'PICKED_UP',
      rider: { lat: 12.9716, lng: 77.5946 },
      eta_minutes: 24,
    });
  });
});

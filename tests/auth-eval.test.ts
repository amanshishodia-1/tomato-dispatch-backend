import express from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import {
  createRequireAuth,
  requireRole,
  signToken,
  verifyToken,
} from '../src/auth/jwt';
import { errorHandler } from '../src/errors';

const TEST_SECRET = 'unit-test-jwt-secret';

function createFakePool() {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      return { rows: [], rowCount: 1 };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
  } as unknown as Pool;
  return { pool, client, queries };
}

function createFakeRedis() {
  const geoaddCalls: unknown[][] = [];
  const hsetCalls: unknown[][] = [];
  const pipeline = {
    geoadd: vi.fn((...args: unknown[]) => {
      geoaddCalls.push(args);
      return pipeline;
    }),
    hset: vi.fn((...args: unknown[]) => {
      hsetCalls.push(args);
      return pipeline;
    }),
    exec: vi.fn(async () => {
      const total = geoaddCalls.length + hsetCalls.length;
      return Array.from({ length: total }, () => [null, 1]);
    }),
  };
  const redis = {
    pipeline: vi.fn(() => pipeline),
  } as unknown as Redis;
  return { redis, pipeline, geoaddCalls, hsetCalls };
}

describe('JWT auth utilities and middleware', () => {
  it('signs and verifies { sub, role } tokens', () => {
    const token = signToken({ id: 'actor-123', role: 'rider' }, TEST_SECRET);
    const decoded = verifyToken(token, TEST_SECRET);
    expect(decoded).toEqual({ id: 'actor-123', role: 'rider' });
  });

  it('rejects tokens signed with a different secret', () => {
    const token = signToken({ id: 'actor-123', role: 'customer' }, 'other-secret');
    expect(() => verifyToken(token, TEST_SECRET)).toThrow(/Invalid or expired token/);
  });

  it('returns 401 on protected route without token', async () => {
    const app = createApp({ jwtSecret: TEST_SECRET });
    const res = await request(app).get('/api/auth/me');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns 401 on protected route with malformed Authorization header', async () => {
    const app = createApp({ jwtSecret: TEST_SECRET });
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Token abc');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('sets req.actor on valid bearer token', async () => {
    const app = createApp({ jwtSecret: TEST_SECRET });
    const token = signToken({ id: 'cust-1', role: 'customer' }, TEST_SECRET);
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ actor: { id: 'cust-1', role: 'customer' } });
  });

  it('enforces requireRole with 403', async () => {
    const app = express();
    app.get(
      '/admin-only',
      createRequireAuth(TEST_SECRET),
      requireRole('admin'),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    app.use(errorHandler);

    const riderToken = signToken({ id: 'rider-1', role: 'rider' }, TEST_SECRET);
    const denied = await request(app)
      .get('/admin-only')
      .set('Authorization', `Bearer ${riderToken}`);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');

    const adminToken = signToken({ id: 'admin-1', role: 'admin' }, TEST_SECRET);
    const allowed = await request(app)
      .get('/admin-only')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ ok: true });
  });
});

describe('POST /api/eval/actors', () => {
  it('returns 404 when ENABLE_EVAL is false', async () => {
    const { pool } = createFakePool();
    const { redis } = createFakeRedis();
    const app = createApp({
      enableEval: false,
      pool,
      redis,
      jwtSecret: TEST_SECRET,
    });

    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('returns 400 on invalid request body', async () => {
    const { pool } = createFakePool();
    const { redis } = createFakeRedis();
    const app = createApp({
      enableEval: true,
      pool,
      redis,
      jwtSecret: TEST_SECRET,
    });

    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: -1 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('creates actors in one transaction, seeds Redis, and returns exact payload shape', async () => {
    const { pool, client, queries } = createFakePool();
    const { redis, geoaddCalls, hsetCalls } = createFakeRedis();
    const app = createApp({
      enableEval: true,
      pool,
      redis,
      jwtSecret: TEST_SECRET,
    });

    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 3,
      });

    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual([
      'admin',
      'customers',
      'restaurants',
      'riders',
    ]);
    expect(res.body.riders).toHaveLength(2);
    expect(res.body.restaurants).toHaveLength(1);
    expect(res.body.customers).toHaveLength(2);

    for (const rider of res.body.riders) {
      expect(Object.keys(rider).sort()).toEqual(['capacity', 'id', 'token']);
      expect(rider.capacity).toBe(3);
      expect(verifyToken(rider.token, TEST_SECRET)).toEqual({
        id: rider.id,
        role: 'rider',
      });
    }

    for (const restaurant of res.body.restaurants) {
      expect(Object.keys(restaurant).sort()).toEqual(['id', 'token']);
      expect(verifyToken(restaurant.token, TEST_SECRET)).toEqual({
        id: restaurant.id,
        role: 'restaurant',
      });
    }

    for (const customer of res.body.customers) {
      expect(Object.keys(customer).sort()).toEqual(['id', 'token']);
      expect(verifyToken(customer.token, TEST_SECRET)).toEqual({
        id: customer.id,
        role: 'customer',
      });
    }

    expect(Object.keys(res.body.admin).sort()).toEqual(['id', 'token']);
    expect(verifyToken(res.body.admin.token, TEST_SECRET)).toEqual({
      id: res.body.admin.id,
      role: 'admin',
    });

    // Transaction: BEGIN + 2 riders + 1 restaurant + 2 customers + 1 admin + COMMIT
    expect(queries[0]?.text).toBe('BEGIN');
    expect(queries[queries.length - 1]?.text).toBe('COMMIT');
    expect(queries).toHaveLength(8);
    expect(client.release).toHaveBeenCalledTimes(1);

    // Redis seeding: GEOADD riders:geo + HSET rider:{id} per rider
    expect(geoaddCalls).toHaveLength(2);
    expect(hsetCalls).toHaveLength(2);
    expect(geoaddCalls[0]?.[0]).toBe('riders:geo');
    expect(hsetCalls[0]?.[0]).toBe(`rider:${res.body.riders[0].id}`);
    expect(hsetCalls[0]?.[1]).toBe('last_seen');
    expect(hsetCalls[0]?.[3]).toBe('lat');
    expect(hsetCalls[0]?.[5]).toBe('lng');
  });

  it('rolls back transaction and skips Redis seeding on DB error', async () => {
    const { pool, client, queries } = createFakePool();
    client.query.mockImplementation(async (text: string) => {
      queries.push({ text });
      if (text.includes('INSERT INTO actors')) {
        throw new Error('DB insert failed');
      }
      return { rows: [], rowCount: 1 };
    });
    const { redis, pipeline } = createFakeRedis();
    const app = createApp({
      enableEval: true,
      pool,
      redis,
      jwtSecret: TEST_SECRET,
    });

    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: { lat: 12.9716, lng: 77.5946 },
      });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(queries.map((q) => q.text)).toContain('ROLLBACK');
    expect(pipeline.exec).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

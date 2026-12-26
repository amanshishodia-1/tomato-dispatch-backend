import crypto from 'node:crypto';
import { Router } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { signToken } from '../auth/jwt';
import { asyncHandler } from '../errors';

const MAX_GEO_LAT = 85.05112878;
const JITTER_DEGREES = 0.002;

export const createEvalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(500),
  customers: z.number().int().min(0).max(500),
  near: z.object({
    lat: z.number().finite().min(-MAX_GEO_LAT).max(MAX_GEO_LAT),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(100).default(2),
});

interface SeededRider {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
}

interface SeededActor {
  id: string;
  token: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function jitterCoordinate(base: number, min: number, max: number): number {
  const delta = (Math.random() * 2 - 1) * JITTER_DEGREES;
  return clamp(base + delta, min, max);
}

export function createEvalRouter(
  pool: Pool,
  redis: Redis,
  jwtSecret?: string,
): Router {
  const router = Router();

  router.post(
    '/actors',
    asyncHandler(async (req, res) => {
      const input = createEvalActorsSchema.parse(req.body);
      const client = await pool.connect();

      const riders: SeededRider[] = [];
      const restaurants: SeededActor[] = [];
      const customers: SeededActor[] = [];
      const adminId = crypto.randomUUID();
      const adminToken = signToken({ id: adminId, role: 'admin' }, jwtSecret);

      try {
        await client.query('BEGIN');

        for (let i = 0; i < input.riders; i += 1) {
          const id = crypto.randomUUID();
          await client.query(
            `INSERT INTO actors (id, role, name, capacity)
             VALUES ($1, 'rider', $2, $3)`,
            [id, `eval-rider-${i + 1}`, input.rider_capacity],
          );

          riders.push({
            id,
            token: signToken({ id, role: 'rider' }, jwtSecret),
            capacity: input.rider_capacity,
            lat: jitterCoordinate(input.near.lat, -MAX_GEO_LAT, MAX_GEO_LAT),
            lng: jitterCoordinate(input.near.lng, -180, 180),
          });
        }

        for (let i = 0; i < input.restaurants; i += 1) {
          const id = crypto.randomUUID();
          await client.query(
            `INSERT INTO actors (id, role, name)
             VALUES ($1, 'restaurant', $2)`,
            [id, `eval-restaurant-${i + 1}`],
          );

          restaurants.push({
            id,
            token: signToken({ id, role: 'restaurant' }, jwtSecret),
          });
        }

        for (let i = 0; i < input.customers; i += 1) {
          const id = crypto.randomUUID();
          await client.query(
            `INSERT INTO actors (id, role, name)
             VALUES ($1, 'customer', $2)`,
            [id, `eval-customer-${i + 1}`],
          );

          customers.push({
            id,
            token: signToken({ id, role: 'customer' }, jwtSecret),
          });
        }

        await client.query(
          `INSERT INTO actors (id, role, name)
           VALUES ($1, 'admin', $2)`,
          [adminId, 'eval-admin'],
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (riders.length > 0) {
        const nowMs = String(Date.now());
        const pipeline = redis.pipeline();
        for (const rider of riders) {
          pipeline.geoadd(
            'riders:geo',
            rider.lng,
            rider.lat,
            rider.id,
          );
          pipeline.hset(
            `rider:${rider.id}`,
            'last_seen',
            nowMs,
            'lat',
            String(rider.lat),
            'lng',
            String(rider.lng),
          );
        }
        const results = await pipeline.exec();
        if (!results) {
          throw new Error('Redis pipeline failed while seeding eval riders');
        }
        for (const [err] of results) {
          if (err) {
            throw err;
          }
        }
      }

      res.status(201).json({
        riders: riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
        restaurants,
        customers,
        admin: { id: adminId, token: adminToken },
      });
    }),
  );

  return router;
}

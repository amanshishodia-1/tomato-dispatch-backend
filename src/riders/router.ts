import { Router } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  createRequireAuth,
  requireRole,
  type AuthenticatedActor,
} from '../auth/jwt';
import { AppError, asyncHandler } from '../errors';
import { RIDERS_GEO_KEY, riderHashKey } from './presence';

const MAX_GEO_LAT = 85.05112878;
const LOCATION_THROTTLE_MS = 2000;

const uuidSchema = z.string().uuid();

export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-MAX_GEO_LAT).max(MAX_GEO_LAT),
  lng: z.number().finite().min(-180).max(180),
});

interface ActiveOrderRow {
  id: string;
}

interface PendingOfferRow {
  offer_id: string;
  order_id: string;
}

export interface RidersRouterDeps {
  pool: Pool;
  redis: Redis;
  redisPub?: Redis;
  jwtSecret?: string;
}

export function createRidersRouter(deps: RidersRouterDeps): Router {
  const { pool, redis, redisPub, jwtSecret } = deps;
  const router = Router();
  const requireAuthMiddleware = createRequireAuth(jwtSecret);

  router.post(
    '/:id/location',
    requireAuthMiddleware,
    requireRole('rider'),
    asyncHandler(async (req, res) => {
      const riderId = uuidSchema.parse(req.params.id);
      const actor = req.actor as AuthenticatedActor;

      if (actor.id !== riderId) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only update their own location',
        );
      }

      const { lat, lng } = riderLocationSchema.parse(req.body);
      const nowMs = Date.now();

      const pipeline = redis.pipeline();
      pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
      pipeline.hset(
        riderHashKey(riderId),
        'last_seen',
        String(nowMs),
        'lat',
        String(lat),
        'lng',
        String(lng),
      );
      const results = await pipeline.exec();
      if (!results) {
        throw new Error('Redis pipeline failed while recording rider location');
      }
      for (const [err] of results) {
        if (err) {
          throw err;
        }
      }

      if (redisPub) {
        const activeOrders = await pool.query<ActiveOrderRow>(
          `SELECT id FROM orders
           WHERE rider_id = $1
             AND status IN ('READY', 'PICKED_UP')`,
          [riderId],
        );

        const at = new Date(nowMs).toISOString();
        for (const order of activeOrders.rows) {
          const allowed = await redis.set(
            `throttle:loc:${order.id}`,
            '1',
            'PX',
            LOCATION_THROTTLE_MS,
            'NX',
          );
          if (allowed === 'OK') {
            await redisPub.publish(
              `order:${order.id}`,
              JSON.stringify({
                type: 'rider.location',
                order_id: order.id,
                rider_id: riderId,
                lat,
                lng,
                at,
              }),
            );
          }
        }
      }

      res.status(200).json({ ok: true });
    }),
  );

  router.get(
    '/:id/offers',
    requireAuthMiddleware,
    requireRole('rider'),
    asyncHandler(async (req, res) => {
      const riderId = uuidSchema.parse(req.params.id);
      const actor = req.actor as AuthenticatedActor;

      if (actor.id !== riderId) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only view their own offers',
        );
      }

      const result = await pool.query<PendingOfferRow>(
        `SELECT id AS offer_id, order_id
         FROM offers
         WHERE rider_id = $1
           AND status = 'PENDING'
           AND expires_at > now()
         ORDER BY created_at ASC`,
        [riderId],
      );

      res.status(200).json({
        offers: result.rows.map((row) => ({
          offer_id: row.offer_id,
          order_id: row.order_id,
        })),
      });
    }),
  );

  return router;
}

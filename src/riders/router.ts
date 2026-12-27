import { Router } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  createRequireAuth,
  requireRole,
  type AuthenticatedActor,
} from '../auth/jwt';
import type { EnqueueDispatchOptions } from '../dispatch/queue';
import { AppError, asyncHandler } from '../errors';
import { createRateLimiter } from '../middleware/rateLimit';
import { serializeOrder, type OrderRow } from '../orders/router';
import {
  RIDERS_GEO_KEY,
  riderActiveOrdersCheckedKey,
  riderActiveOrdersKey,
  riderHashKey,
} from './presence';

const MAX_GEO_LAT = 85.05112878;
const LOCATION_THROTTLE_MS = 2000;
const ACTIVE_ORDERS_CHECKED_TTL_SEC = 60;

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

interface RiderCapacityRow {
  capacity: number;
  active_orders: number;
}

export interface RidersRouterDeps {
  pool: Pool;
  redis: Redis;
  redisPub?: Redis;
  jwtSecret?: string;
  enqueueDispatch: (
    orderId: string,
    options?: EnqueueDispatchOptions,
  ) => Promise<void>;
}

export function createRidersRouter(deps: RidersRouterDeps): Router {
  const { pool, redis, redisPub, jwtSecret, enqueueDispatch } = deps;
  const router = Router();
  const requireAuthMiddleware = createRequireAuth(jwtSecret);
  const pingLimiter = createRateLimiter({
    bucket: 'pings',
    maxPerMinute: 120,
  });

  router.post(
    '/:id/location',
    requireAuthMiddleware,
    requireRole('rider'),
    pingLimiter,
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
      const activeKey = riderActiveOrdersKey(riderId);
      const checkedKey = riderActiveOrdersCheckedKey(riderId);

      // Single Redis pipeline: update geo + hash and read cached active orders.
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
      pipeline.smembers(activeKey);
      pipeline.exists(checkedKey);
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
        const cachedMembers = results[2]?.[1];
        const checkedExists = Number(results[3]?.[1] ?? 0) > 0;
        let activeOrderIds: string[] = Array.isArray(cachedMembers)
          ? cachedMembers.map(String)
          : [];

        // Empty set and cache not yet synced -> single PG fallback query and repopulate.
        if (activeOrderIds.length === 0 && !checkedExists) {
          const activeOrders = await pool.query<ActiveOrderRow>(
            `SELECT id FROM orders
             WHERE rider_id = $1
               AND status IN ('READY', 'PICKED_UP')`,
            [riderId],
          );
          activeOrderIds = activeOrders.rows.map((row) => row.id);

          try {
            const syncPipe = redis.pipeline();
            if (activeOrderIds.length > 0) {
              syncPipe.sadd(activeKey, ...activeOrderIds);
            }
            syncPipe.set(checkedKey, '1', 'EX', ACTIVE_ORDERS_CHECKED_TTL_SEC);
            await syncPipe.exec();
          } catch (err) {
            console.error(
              `[riders:location] failed to repopulate active_orders cache for ${riderId}:`,
              err,
            );
          }
        }

        const at = new Date(nowMs).toISOString();
        for (const orderId of activeOrderIds) {
          const allowed = await redis.set(
            `throttle:loc:${orderId}`,
            '1',
            'PX',
            LOCATION_THROTTLE_MS,
            'NX',
          );
          if (allowed === 'OK') {
            await redisPub.publish(
              `order:${orderId}`,
              JSON.stringify({
                type: 'rider.location',
                order_id: orderId,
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

  router.post(
    '/:id/offers/:offerId/accept',
    requireAuthMiddleware,
    requireRole('rider'),
    asyncHandler(async (req, res) => {
      const riderId = uuidSchema.parse(req.params.id);
      const offerId = uuidSchema.parse(req.params.offerId);
      const actor = req.actor as AuthenticatedActor;

      if (actor.id !== riderId) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only accept their own offers',
        );
      }

      const client = await pool.connect();
      let assignedOrder: OrderRow;
      let isRetry = false;

      try {
        await client.query('BEGIN');

        // Guard 1: Per-rider transaction advisory lock serializes concurrent accepts
        // from the same rider so two parallel requests cannot both pass the capacity check.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [riderId]);

        // Guard 2: Atomically claim the offer only if it belongs to this rider,
        // is still PENDING, and has not expired. clock_timestamp() is used instead
        // of now() because now() freezes at BEGIN, so a request that waited behind
        // the rider advisory lock could otherwise accept an already-expired offer.
        const offerResult = await client.query<{ order_id: string }>(
          `UPDATE offers
           SET status = 'ACCEPTED',
               responded_at = now()
           WHERE id = $1
             AND rider_id = $2
             AND status = 'PENDING'
             AND expires_at > clock_timestamp()
           RETURNING order_id`,
          [offerId, riderId],
        );
        const offer = offerResult.rows[0];
        if (!offer) {
          // Idempotent retry: if this rider already ACCEPTED this offer and owns
          // the order, return 200 with the current order instead of 409.
          const existingAccepted = await client.query<OrderRow>(
            `SELECT o.*
             FROM offers f
             JOIN orders o ON o.id = f.order_id
             WHERE f.id = $1
               AND f.rider_id = $2
               AND f.status = 'ACCEPTED'
               AND o.rider_id = $2`,
            [offerId, riderId],
          );
          const alreadyOwnedOrder = existingAccepted.rows[0];
          if (alreadyOwnedOrder) {
            await client.query('COMMIT');
            assignedOrder = alreadyOwnedOrder;
            isRetry = true;
          } else {
            throw new AppError(
              409,
              'OFFER_NOT_AVAILABLE',
              'Offer is expired, rejected, already accepted, or not assigned to this rider',
            );
          }
        } else {
          // Guard 3: Re-check active assigned orders under the rider advisory lock so the
          // rider can never exceed capacity even under parallel accepts of different orders.
          const capacityResult = await client.query<RiderCapacityRow>(
            `SELECT
               a.capacity,
               (
                 SELECT count(*)::int
                 FROM orders o
                 WHERE o.rider_id = a.id
                   AND o.status IN ('READY', 'PICKED_UP')
               ) AS active_orders
             FROM actors a
             WHERE a.id = $1`,
            [riderId],
          );
          const cap = capacityResult.rows[0];
          if (!cap || cap.active_orders >= cap.capacity) {
            throw new AppError(
              409,
              'RIDER_AT_CAPACITY',
              'Rider is already at maximum active order capacity',
            );
          }

          // Guard 4: Assign the order only if it is still READY and unassigned.
          // Prevents double assignment even if another transaction raced to assign it.
          const orderResult = await client.query<OrderRow>(
            `UPDATE orders
             SET rider_id = $1,
                 version = version + 1,
                 updated_at = now()
             WHERE id = $2
               AND rider_id IS NULL
               AND status = 'READY'
             RETURNING *`,
            [riderId, offer.order_id],
          );
          const updated = orderResult.rows[0];
          if (!updated) {
            throw new AppError(
              409,
              'ORDER_ALREADY_ASSIGNED',
              'Order is no longer READY or has already been assigned to another rider',
            );
          }

          assignedOrder = updated;
          await client.query('COMMIT');
        }
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      const serialized = serializeOrder(assignedOrder);

      // Update rider active_orders cache so location pings skip Postgres.
      try {
        const cachePipe = redis.pipeline();
        cachePipe.sadd(riderActiveOrdersKey(riderId), serialized.id);
        cachePipe.set(
          riderActiveOrdersCheckedKey(riderId),
          '1',
          'EX',
          ACTIVE_ORDERS_CHECKED_TTL_SEC,
        );
        await cachePipe.exec();
      } catch (err) {
        console.error(
          `[riders:accept] failed to cache active order ${serialized.id} for ${riderId}:`,
          err,
        );
      }

      // Step 5: Publish assignment event only after COMMIT (and never on retries).
      // Wrapped in try/catch because Postgres is source of truth — a transient Redis
      // publish failure must not fail an already-committed accept.
      if (redisPub && !isRetry) {
        try {
          await redisPub.publish(
            `order:${serialized.id}`,
            JSON.stringify({
              type: 'order.assigned',
              order_id: serialized.id,
              rider_id: riderId,
              offer_id: offerId,
              version: serialized.version,
              order: serialized,
              at: new Date().toISOString(),
            }),
          );
        } catch (err) {
          console.error(
            `[riders:accept] failed to publish order.assigned for ${serialized.id}:`,
            err,
          );
        }
      }

      res.status(200).json(serialized);
    }),
  );

  router.post(
    '/:id/offers/:offerId/reject',
    requireAuthMiddleware,
    requireRole('rider'),
    asyncHandler(async (req, res) => {
      const riderId = uuidSchema.parse(req.params.id);
      const offerId = uuidSchema.parse(req.params.offerId);
      const actor = req.actor as AuthenticatedActor;

      if (actor.id !== riderId) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only reject their own offers',
        );
      }

      // Guard: Only transition a non-expired PENDING offer belonging to this rider;
      // clock_timestamp() checks live wall-clock time so late rejects cannot overwrite
      // offers past expires_at.
      const result = await pool.query<{ order_id: string }>(
        `UPDATE offers
         SET status = 'REJECTED',
             responded_at = now()
         WHERE id = $1
           AND rider_id = $2
           AND status = 'PENDING'
           AND expires_at > clock_timestamp()
         RETURNING order_id`,
        [offerId, riderId],
      );
      const rejected = result.rows[0];
      if (!rejected) {
        throw new AppError(
          409,
          'OFFER_NOT_AVAILABLE',
          'Offer is no longer PENDING or not assigned to this rider',
        );
      }

      await enqueueDispatch(rejected.order_id, {
        attempt: 1,
        delayMs: 0,
        jobKey: `rej-${offerId}`,
      });

      res.status(200).json({
        ok: true,
        offer_id: offerId,
        order_id: rejected.order_id,
        status: 'REJECTED',
      });
    }),
  );

  return router;
}

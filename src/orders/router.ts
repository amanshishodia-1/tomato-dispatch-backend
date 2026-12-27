import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  createRequireAuth,
  requireRole,
  type AuthenticatedActor,
} from '../auth/jwt';
import { AppError, asyncHandler } from '../errors';
import { createRateLimiter } from '../middleware/rateLimit';
import { riderActiveOrdersKey } from '../riders/presence';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  total: string | number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  payment_status: string;
  idempotency_key: string | null;
  request_hash: string | null;
  version: number;
  placed_at: Date | string | null;
  accepted_at: Date | string | null;
  ready_at: Date | string | null;
  picked_up_at: Date | string | null;
  delivered_at: Date | string | null;
  cancelled_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface SerializedOrder {
  id: string;
  status: OrderStatus;
  total: number;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  payment_status: string;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  version: number;
  placed_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

const uuidSchema = z.string().uuid();

const coordSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

const itemSchema = z.object({
  name: z.string().min(1),
  qty: z.number().int().positive(),
  price: z.number().finite().nonnegative(),
});

export const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z.array(itemSchema).min(1).optional(),
    total: z.number().finite().nonnegative().optional(),
    pickup: coordSchema,
    dropoff: coordSchema,
  })
  .refine(
    (data) => data.total !== undefined || (data.items !== undefined && data.items.length > 0),
    {
      message: 'Either total or non-empty items is required',
      path: ['total'],
    },
  );

export const updateOrderStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

function toIsoOrNull(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function serializeOrder(row: OrderRow): SerializedOrder {
  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    payment_status: row.payment_status,
    pickup: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
    dropoff: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
    version: row.version,
    placed_at: toIsoOrNull(row.placed_at),
    accepted_at: toIsoOrNull(row.accepted_at),
    ready_at: toIsoOrNull(row.ready_at),
    picked_up_at: toIsoOrNull(row.picked_up_at),
    delivered_at: toIsoOrNull(row.delivered_at),
    cancelled_at: toIsoOrNull(row.cancelled_at),
    created_at: toIsoOrNull(row.created_at) ?? new Date(0).toISOString(),
    updated_at: toIsoOrNull(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeRequestHash(
  input: z.infer<typeof createOrderSchema>,
  total: number,
): string {
  const canonical = JSON.stringify({
    restaurant_id: input.restaurant_id,
    items: input.items
      ? input.items.map((item) => ({
          name: item.name,
          qty: item.qty,
          price: item.price,
        }))
      : null,
    total,
    pickup: { lat: input.pickup.lat, lng: input.pickup.lng },
    dropoff: { lat: input.dropoff.lat, lng: input.dropoff.lng },
  });

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function canReadOrder(actor: AuthenticatedActor, order: OrderRow): boolean {
  if (actor.role === 'admin') {
    return true;
  }
  if (actor.role === 'customer' && order.customer_id === actor.id) {
    return true;
  }
  if (actor.role === 'restaurant' && order.restaurant_id === actor.id) {
    return true;
  }
  if (actor.role === 'rider' && order.rider_id === actor.id) {
    return true;
  }
  return false;
}

function allowedCancelStatuses(
  actor: AuthenticatedActor,
  order: OrderRow,
): OrderStatus[] {
  if (actor.role === 'customer') {
    if (order.customer_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'You cannot cancel another customer order');
    }
    return ['PLACED', 'ACCEPTED'];
  }
  if (actor.role === 'restaurant') {
    if (order.restaurant_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'You cannot cancel another restaurant order');
    }
    return ['PLACED', 'ACCEPTED', 'READY'];
  }
  if (actor.role === 'admin') {
    return ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'];
  }
  throw new AppError(403, 'FORBIDDEN', 'Riders cannot cancel orders');
}

async function publishOrderEvent(
  redisPub: Redis | undefined,
  order: SerializedOrder,
  eventType: string,
  previousStatus: OrderStatus | null,
): Promise<void> {
  if (!redisPub) {
    return;
  }

  try {
    await redisPub.publish(
      `order:${order.id}`,
      JSON.stringify({
        type: eventType,
        order_id: order.id,
        status: order.status,
        previous_status: previousStatus,
        version: order.version,
        order,
        at: new Date().toISOString(),
      }),
    );
  } catch (err) {
    console.error(
      `[orders] failed to publish ${eventType} for order ${order.id}:`,
      err,
    );
  }
}

export interface OrdersRouterDeps {
  pool: Pool;
  redis?: Redis;
  redisPub?: Redis;
  jwtSecret?: string;
  enqueueDispatch: (orderId: string) => Promise<void>;
}

export function createOrdersRouter(deps: OrdersRouterDeps): Router {
  const { pool, redis, redisPub, jwtSecret, enqueueDispatch } = deps;
  const router = Router();
  const requireAuthMiddleware = createRequireAuth(jwtSecret);
  const createOrderLimiter: RequestHandler = createRateLimiter({
    bucket: 'orders',
    maxPerMinute: 600,
  });

  router.post(
    '/',
    requireAuthMiddleware,
    requireRole('customer'),
    createOrderLimiter,
    asyncHandler(async (req, res) => {
      const idempotencyKey = req.header('Idempotency-Key')?.trim();
      if (!idempotencyKey) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required',
        );
      }

      const input = createOrderSchema.parse(req.body);
      const actor = req.actor as AuthenticatedActor;

      const computedTotal =
        input.total !== undefined
          ? roundCurrency(input.total)
          : roundCurrency(
              (input.items ?? []).reduce(
                (sum, item) => sum + item.qty * item.price,
                0,
              ),
            );
      const requestHash = computeRequestHash(input, computedTotal);

      const restaurantResult = await pool.query<{ role: string }>(
        'SELECT role FROM actors WHERE id = $1',
        [input.restaurant_id],
      );
      const restaurantRow = restaurantResult.rows[0];
      if (!restaurantRow || restaurantRow.role !== 'restaurant') {
        throw new AppError(400, 'INVALID_RESTAURANT', 'restaurant_id does not reference a restaurant actor');
      }

      const orderId = crypto.randomUUID();
      const insertResult = await pool.query<OrderRow>(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, status, total,
           pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
           payment_status, idempotency_key, request_hash, version, placed_at
         )
         VALUES ($1, $2, $3, 'PLACED', $4, $5, $6, $7, $8, 'PENDING', $9, $10, 0, now())
         ON CONFLICT (customer_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [
          orderId,
          actor.id,
          input.restaurant_id,
          computedTotal,
          input.pickup.lat,
          input.pickup.lng,
          input.dropoff.lat,
          input.dropoff.lng,
          idempotencyKey,
          requestHash,
        ],
      );

      const inserted = insertResult.rows[0];
      if (inserted) {
        const serialized = serializeOrder(inserted);
        await publishOrderEvent(redisPub, serialized, 'order.created', null);
        res.status(201).json(serialized);
        return;
      }

      const existingResult = await pool.query<OrderRow>(
        `SELECT * FROM orders
         WHERE customer_id = $1 AND idempotency_key = $2`,
        [actor.id, idempotencyKey],
      );
      const existing = existingResult.rows[0];
      if (!existing) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to resolve idempotent order');
      }

      if (existing.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request payload',
        );
      }

      res.status(200).json(serializeOrder(existing));
    }),
  );

  router.get(
    '/:id',
    requireAuthMiddleware,
    asyncHandler(async (req, res) => {
      const orderId = uuidSchema.parse(req.params.id);
      const actor = req.actor as AuthenticatedActor;

      const result = await pool.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1',
        [orderId],
      );
      const order = result.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      if (!canReadOrder(actor, order)) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      res.status(200).json(serializeOrder(order));
    }),
  );

  router.post(
    '/:id/status',
    requireAuthMiddleware,
    asyncHandler(async (req, res) => {
      const orderId = uuidSchema.parse(req.params.id);
      const { status: targetStatus } = updateOrderStatusSchema.parse(req.body);
      const actor = req.actor as AuthenticatedActor;

      const existingResult = await pool.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1',
        [orderId],
      );
      const existing = existingResult.rows[0];
      if (!existing) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      let updated: OrderRow | undefined;

      if (targetStatus === 'ACCEPTED') {
        if (actor.role !== 'restaurant' || existing.restaurant_id !== actor.id) {
          throw new AppError(403, 'FORBIDDEN', 'Only the order restaurant can accept this order');
        }

        const updateResult = await pool.query<OrderRow>(
          `UPDATE orders
           SET status = 'ACCEPTED',
               accepted_at = now(),
               version = version + 1,
               updated_at = now()
           WHERE id = $1
             AND status = 'PLACED'
             AND payment_status = 'SUCCEEDED'
           RETURNING *`,
          [orderId],
        );
        updated = updateResult.rows[0];

        if (!updated) {
          const latestResult = await pool.query<OrderRow>(
            'SELECT status, payment_status FROM orders WHERE id = $1',
            [orderId],
          );
          const latest = latestResult.rows[0];
          if (latest && latest.status === 'PLACED' && latest.payment_status !== 'SUCCEEDED') {
            throw new AppError(
              409,
              'PAYMENT_PENDING',
              'Order cannot be accepted until payment succeeds',
            );
          }
          throw new AppError(
            409,
            'ILLEGAL_TRANSITION',
            `Cannot transition order from ${latest?.status ?? existing.status} to ACCEPTED`,
          );
        }
      } else if (targetStatus === 'READY') {
        if (actor.role !== 'restaurant' || existing.restaurant_id !== actor.id) {
          throw new AppError(403, 'FORBIDDEN', 'Only the order restaurant can mark this order READY');
        }

        const updateResult = await pool.query<OrderRow>(
          `UPDATE orders
           SET status = 'READY',
               ready_at = now(),
               version = version + 1,
               updated_at = now()
           WHERE id = $1
             AND status = 'ACCEPTED'
           RETURNING *`,
          [orderId],
        );
        updated = updateResult.rows[0];

        if (!updated) {
          throw new AppError(
            409,
            'ILLEGAL_TRANSITION',
            `Cannot transition order from ${existing.status} to READY`,
          );
        }

        try {
          await enqueueDispatch(updated.id);
        } catch (err) {
          // Order READY is already committed; the 5s sweeper will recover dispatch.
          console.error(
            `[orders] failed to enqueue dispatch for READY order ${updated.id}:`,
            err,
          );
        }
      } else if (targetStatus === 'PICKED_UP') {
        if (actor.role !== 'rider' || existing.rider_id !== actor.id) {
          throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can mark this order PICKED_UP');
        }

        const updateResult = await pool.query<OrderRow>(
          `UPDATE orders
           SET status = 'PICKED_UP',
               picked_up_at = now(),
               version = version + 1,
               updated_at = now()
           WHERE id = $1
             AND status = 'READY'
             AND rider_id = $2
           RETURNING *`,
          [orderId, actor.id],
        );
        updated = updateResult.rows[0];

        if (!updated) {
          throw new AppError(
            409,
            'ILLEGAL_TRANSITION',
            `Cannot transition order from ${existing.status} to PICKED_UP`,
          );
        }
      } else if (targetStatus === 'DELIVERED') {
        if (actor.role !== 'rider' || existing.rider_id !== actor.id) {
          throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can mark this order DELIVERED');
        }

        const updateResult = await pool.query<OrderRow>(
          `UPDATE orders
           SET status = 'DELIVERED',
               delivered_at = now(),
               version = version + 1,
               updated_at = now()
           WHERE id = $1
             AND status = 'PICKED_UP'
             AND rider_id = $2
           RETURNING *`,
          [orderId, actor.id],
        );
        updated = updateResult.rows[0];

        if (!updated) {
          throw new AppError(
            409,
            'ILLEGAL_TRANSITION',
            `Cannot transition order from ${existing.status} to DELIVERED`,
          );
        }
      } else if (targetStatus === 'CANCELLED') {
        const allowedFrom = allowedCancelStatuses(actor, existing);

        const updateResult = await pool.query<OrderRow>(
          `UPDATE orders
           SET status = 'CANCELLED',
               cancelled_at = now(),
               version = version + 1,
               updated_at = now()
           WHERE id = $1
             AND status = ANY($2::text[])
           RETURNING *`,
          [orderId, allowedFrom],
        );
        updated = updateResult.rows[0];

        if (!updated) {
          throw new AppError(
            409,
            'ILLEGAL_TRANSITION',
            `Role '${actor.role}' cannot cancel order in status ${existing.status}`,
          );
        }

        // Expire any pending offer for the cancelled order so riders cannot accept it.
        await pool.query(
          `UPDATE offers
           SET status = 'EXPIRED',
               responded_at = now()
           WHERE order_id = $1
             AND status = 'PENDING'`,
          [orderId],
        );
      }

      if (!updated) {
        throw new AppError(409, 'ILLEGAL_TRANSITION', 'Illegal order transition');
      }

      const serialized = serializeOrder(updated);

      if (
        redis &&
        updated.rider_id &&
        (updated.status === 'DELIVERED' || updated.status === 'CANCELLED')
      ) {
        try {
          await redis.srem(riderActiveOrdersKey(updated.rider_id), updated.id);
        } catch (err) {
          console.error(
            `[orders] failed to remove ${updated.id} from rider:${updated.rider_id}:active_orders:`,
            err,
          );
        }
      }

      await publishOrderEvent(
        redisPub,
        serialized,
        'order.status_changed',
        existing.status,
      );

      res.status(200).json(serialized);
    }),
  );

  return router;
}

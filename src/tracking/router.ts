import { Router } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { verifyToken, type AuthenticatedActor } from '../auth/jwt';
import { AppError, asyncHandler } from '../errors';
import {
  serializeOrder,
  type OrderRow,
  type SerializedOrder,
} from '../orders/router';
import { riderHashKey } from '../riders/presence';
import { computeEtaMinutes, type LatLng } from './eta';

const HEARTBEAT_INTERVAL_MS = 15_000;
const uuidSchema = z.string().uuid();

type MessageListener = (rawMessage: string) => void;

export class OrderEventHub {
  private readonly listeners = new Map<string, Set<MessageListener>>();
  private readonly handleMessage: (channel: string, message: string) => void;

  constructor(private readonly redisSub: Redis) {
    this.handleMessage = (channel: string, message: string) => {
      const channelListeners = this.listeners.get(channel);
      if (!channelListeners) {
        return;
      }
      for (const listener of channelListeners) {
        try {
          listener(message);
        } catch (err) {
          console.error(`[tracking] listener error on ${channel}:`, err);
        }
      }
    };
    this.redisSub.on('message', this.handleMessage);
  }

  async subscribe(channel: string, listener: MessageListener): Promise<() => void> {
    let channelListeners = this.listeners.get(channel);
    const isFirst = !channelListeners;
    if (!channelListeners) {
      channelListeners = new Set();
      this.listeners.set(channel, channelListeners);
    }
    channelListeners.add(listener);

    if (isFirst) {
      try {
        await this.redisSub.subscribe(channel);
      } catch (err) {
        channelListeners.delete(listener);
        if (channelListeners.size === 0) {
          this.listeners.delete(channel);
        }
        throw err;
      }
    }

    let removed = false;
    return () => {
      if (removed) {
        return;
      }
      removed = true;
      const current = this.listeners.get(channel);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(channel);
        void this.redisSub.unsubscribe(channel).catch((err) => {
          console.error(`[tracking] failed to unsubscribe from ${channel}:`, err);
        });
      }
    };
  }

  dispose(): void {
    this.redisSub.off('message', this.handleMessage);
    this.listeners.clear();
  }
}

async function readRiderLocation(
  redis: Redis,
  riderId: string | null,
): Promise<LatLng | null> {
  if (!riderId) {
    return null;
  }
  try {
    const hash = await redis.hgetall(riderHashKey(riderId));
    const lat = Number(hash.lat);
    const lng = Number(hash.lng);
    if (!hash.lat || !hash.lng || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      return null;
    }
    return { lat, lng };
  } catch (err) {
    console.error(`[tracking] failed to read rider:${riderId} location:`, err);
    return null;
  }
}

interface RawOrderChannelEvent {
  type?: string;
  status?: string;
  rider_id?: string;
  lat?: number;
  lng?: number;
  order?: SerializedOrder;
  at?: string;
}

type StreamEventType = 'status' | 'location' | 'assigned' | 'payment';

export interface TrackingStreamEvent {
  type: StreamEventType;
  status: string;
  rider: LatLng | null;
  eta_minutes: number | null;
  ts: string;
}

export interface TrackingRouterDeps {
  pool: Pool;
  redis: Redis;
  redisSub: Redis;
  jwtSecret?: string;
}

function authenticateTrackRequest(
  authorizationHeader: string | undefined,
  queryToken: unknown,
  jwtSecret: string | undefined,
): AuthenticatedActor {
  if (authorizationHeader) {
    const parts = authorizationHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
      throw new AppError(
        401,
        'UNAUTHORIZED',
        'Authorization header must use Bearer <token>',
      );
    }
    return verifyToken(parts[1], jwtSecret);
  }

  // EventSource in browsers cannot set custom headers, so this SSE route alone
  // also accepts ?token=<jwt> using the exact same HS256 JWT verification.
  if (typeof queryToken === 'string' && queryToken.length > 0) {
    return verifyToken(queryToken, jwtSecret);
  }

  throw new AppError(401, 'UNAUTHORIZED', 'Missing Authorization header');
}

export function createTrackingRouter(deps: TrackingRouterDeps): Router {
  const { pool, redis, redisSub, jwtSecret } = deps;
  const router = Router();
  const hub = new OrderEventHub(redisSub);

  router.get(
    '/:id/track',
    asyncHandler(async (req, res) => {
      const orderId = uuidSchema.parse(req.params.id);
      const actor = authenticateTrackRequest(
        req.headers.authorization,
        req.query.token,
        jwtSecret,
      );

      const orderResult = await pool.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1',
        [orderId],
      );
      const initialRow = orderResult.rows[0];
      if (!initialRow) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      if (actor.role !== 'admin' && !(actor.role === 'customer' && initialRow.customer_id === actor.id)) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Only the order customer or admin can track this order',
        );
      }

      const channel = `order:${orderId}`;
      let closed = false;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;

      let currentOrder = serializeOrder(initialRow);
      let currentRider: LatLng | null = null;

      const sendData = (payload: unknown): void => {
        if (closed || res.writableEnded) {
          return;
        }
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      const cleanup = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      };

      // Subscribe BEFORE reading the final snapshot to avoid missing events
      // published between SELECT and SUBSCRIBE.
      const pendingMessages: string[] = [];
      let snapshotSent = false;

      const processMessage = async (rawMessage: string): Promise<void> => {
        if (closed) {
          return;
        }
        let parsed: RawOrderChannelEvent;
        try {
          parsed = JSON.parse(rawMessage) as RawOrderChannelEvent;
        } catch {
          return;
        }

        let eventType: StreamEventType | null = null;

        if (parsed.type === 'order.created' || parsed.type === 'order.status_changed') {
          eventType = 'status';
          if (parsed.order) {
            currentOrder = parsed.order;
          } else if (parsed.status) {
            currentOrder = {
              ...currentOrder,
              status: parsed.status as SerializedOrder['status'],
            };
          }
        } else if (parsed.type === 'rider.location') {
          eventType = 'location';
          if (
            typeof parsed.lat === 'number' &&
            Number.isFinite(parsed.lat) &&
            typeof parsed.lng === 'number' &&
            Number.isFinite(parsed.lng)
          ) {
            currentRider = { lat: parsed.lat, lng: parsed.lng };
          }
        } else if (parsed.type === 'order.assigned') {
          eventType = 'assigned';
          if (parsed.order) {
            currentOrder = parsed.order;
          } else if (parsed.rider_id) {
            currentOrder = { ...currentOrder, rider_id: parsed.rider_id };
          }
          currentRider = await readRiderLocation(redis, currentOrder.rider_id);
        } else if (parsed.type === 'payment.succeeded') {
          eventType = 'payment';
          if (parsed.order) {
            currentOrder = parsed.order;
          } else {
            currentOrder = { ...currentOrder, payment_status: 'SUCCEEDED' };
          }
        }

        if (!eventType || closed) {
          return;
        }

        const event: TrackingStreamEvent = {
          type: eventType,
          status: currentOrder.status,
          rider: currentRider,
          eta_minutes: computeEtaMinutes(currentOrder, currentRider),
          ts: parsed.at ?? new Date().toISOString(),
        };
        sendData(event);
      };

      unsubscribe = await hub.subscribe(channel, (rawMessage) => {
        if (!snapshotSent) {
          pendingMessages.push(rawMessage);
          return;
        }
        void processMessage(rawMessage);
      });

      req.on('close', cleanup);
      res.on('close', cleanup);

      // Re-read latest snapshot after subscribing.
      const freshResult = await pool.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1',
        [orderId],
      );
      if (freshResult.rows[0]) {
        currentOrder = serializeOrder(freshResult.rows[0]);
      }
      currentRider = await readRiderLocation(redis, currentOrder.rider_id);

      if (closed) {
        cleanup();
        return;
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      sendData({
        type: 'snapshot',
        order: currentOrder,
        rider: currentRider,
        eta_minutes: computeEtaMinutes(currentOrder, currentRider),
      });
      snapshotSent = true;

      for (const msg of pendingMessages.splice(0)) {
        await processMessage(msg);
      }

      heartbeatTimer = setInterval(() => {
        if (closed || res.writableEnded) {
          cleanup();
          return;
        }
        res.write(': ping\n\n');
      }, HEARTBEAT_INTERVAL_MS);
    }),
  );

  return router;
}

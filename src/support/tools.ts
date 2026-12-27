import type Redis from 'ioredis';
import type { Pool } from 'pg';
import {
  serializeOrder,
  type OrderRow,
  type SerializedOrder,
} from '../orders/router';
import { ONLINE_WINDOW_MS, riderHashKey } from '../riders/presence';
import { computeEtaMinutes, type LatLng } from '../tracking/eta';

export type DelayReason =
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_DELAY'
  | 'ON_TIME';

export interface RiderLocationSnapshot extends LatLng {
  last_seen: string | null;
  last_seen_ms: number | null;
}

export interface DelayEvidence {
  status: string;
  payment_status: string;
  rider_id: string | null;
  placed_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  rider_last_seen: string | null;
  elapsed_minutes: number;
  eta_minutes: number | null;
}

export interface DelayClassification {
  reason: DelayReason;
  evidence: DelayEvidence;
}

const PLACED_DELAY_MS = 5 * 60_000;
const ACCEPTED_DELAY_MS = 15 * 60_000;
const READY_PICKUP_DELAY_MS = 10 * 60_000;
const IN_TRANSIT_DELAY_MS = 25 * 60_000;

function parseIsoMs(iso: string | null): number | null {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function minutesSince(iso: string | null, nowMs: number): number {
  const startMs = parseIsoMs(iso);
  if (startMs === null) {
    return 0;
  }
  return Math.max(0, Math.round((nowMs - startMs) / 60_000));
}

export async function getOrder(
  pool: Pool,
  orderId: string,
): Promise<SerializedOrder | null> {
  const result = await pool.query<OrderRow>(
    'SELECT * FROM orders WHERE id = $1',
    [orderId],
  );
  const row = result.rows[0];
  return row ? serializeOrder(row) : null;
}

export async function getRiderLocation(
  redis: Redis,
  riderId: string | null,
): Promise<RiderLocationSnapshot | null> {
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

    const rawLastSeen = hash.last_seen ? Number(hash.last_seen) : NaN;
    const lastSeenMs = Number.isFinite(rawLastSeen) ? rawLastSeen : null;
    const lastSeenIso = lastSeenMs !== null ? new Date(lastSeenMs).toISOString() : null;

    return {
      lat,
      lng,
      last_seen: lastSeenIso,
      last_seen_ms: lastSeenMs,
    };
  } catch (err) {
    console.error(`[support] failed to read rider:${riderId} location:`, err);
    return null;
  }
}

export function getEta(
  order: SerializedOrder,
  riderLocation: LatLng | null,
): number | null {
  return computeEtaMinutes(order, riderLocation);
}

function isRiderStale(
  riderLocation: RiderLocationSnapshot | null,
  nowMs: number,
): boolean {
  if (!riderLocation || riderLocation.last_seen_ms === null) {
    return true;
  }
  return nowMs - riderLocation.last_seen_ms > ONLINE_WINDOW_MS;
}

export function classifyDelay(
  order: SerializedOrder,
  riderLocation: RiderLocationSnapshot | null,
  nowMs: number = Date.now(),
): DelayClassification {
  const etaMinutes = getEta(order, riderLocation);

  const stageTimestamp =
    order.status === 'PICKED_UP'
      ? order.picked_up_at
      : order.status === 'READY'
        ? order.ready_at
        : order.status === 'ACCEPTED'
          ? order.accepted_at
          : order.placed_at ?? order.created_at;

  const evidence: DelayEvidence = {
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    placed_at: order.placed_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    rider_last_seen: riderLocation?.last_seen ?? null,
    elapsed_minutes: minutesSince(stageTimestamp, nowMs),
    eta_minutes: etaMinutes,
  };

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return { reason: 'ON_TIME', evidence };
  }

  if (order.payment_status !== 'SUCCEEDED') {
    return { reason: 'PAYMENT_PENDING', evidence };
  }

  if (order.status === 'READY' && !order.rider_id) {
    return { reason: 'NO_RIDER_AVAILABLE', evidence };
  }

  if (order.status === 'PLACED') {
    const placedMs = parseIsoMs(order.placed_at ?? order.created_at);
    if (placedMs !== null && nowMs - placedMs > PLACED_DELAY_MS) {
      return { reason: 'RESTAURANT_DELAY', evidence };
    }
    return { reason: 'ON_TIME', evidence };
  }

  if (order.status === 'ACCEPTED') {
    const acceptedMs = parseIsoMs(order.accepted_at ?? order.placed_at ?? order.created_at);
    if (acceptedMs !== null && nowMs - acceptedMs > ACCEPTED_DELAY_MS) {
      return { reason: 'RESTAURANT_DELAY', evidence };
    }
    return { reason: 'ON_TIME', evidence };
  }

  if (order.status === 'READY' && order.rider_id) {
    const readyMs = parseIsoMs(order.ready_at);
    if (
      isRiderStale(riderLocation, nowMs) ||
      (readyMs !== null && nowMs - readyMs > READY_PICKUP_DELAY_MS)
    ) {
      return { reason: 'RIDER_DELAY', evidence };
    }
    return { reason: 'ON_TIME', evidence };
  }

  if (order.status === 'PICKED_UP') {
    const pickedUpMs = parseIsoMs(order.picked_up_at);
    if (
      isRiderStale(riderLocation, nowMs) ||
      (pickedUpMs !== null && nowMs - pickedUpMs > IN_TRANSIT_DELAY_MS)
    ) {
      return { reason: 'RIDER_DELAY', evidence };
    }
    return { reason: 'ON_TIME', evidence };
  }

  return { reason: 'ON_TIME', evidence };
}

export const SUPPORT_SYSTEM_INSTRUCTION =
  'Answer only from tool results. Never invent status, location or ETA. If data is missing, say so.';

export const SUPPORT_TOOL_DECLARATIONS = [
  {
    name: 'getOrder',
    description: 'Fetch the current order state, payment status, rider assignment, and timestamps.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: {
          type: 'STRING',
          description: 'UUID of the order to fetch.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'getRiderLocation',
    description: 'Fetch the latest known latitude, longitude, and last_seen timestamp for the assigned rider.',
    parameters: {
      type: 'OBJECT',
      properties: {
        rider_id: {
          type: 'STRING',
          description: 'UUID of the assigned rider.',
        },
      },
      required: ['rider_id'],
    },
  },
  {
    name: 'getEta',
    description: 'Compute estimated time of arrival in minutes from real rider location and order stage.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: {
          type: 'STRING',
          description: 'UUID of the order.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'classifyDelay',
    description: 'Classify whether the order is delayed with evidence timestamps from real data only.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: {
          type: 'STRING',
          description: 'UUID of the order.',
        },
      },
      required: ['order_id'],
    },
  },
];

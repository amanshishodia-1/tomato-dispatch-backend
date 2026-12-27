import crypto from 'node:crypto';
import { Worker } from 'bullmq';
import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import { nearestRiders } from '../riders/presence';
import {
  DISPATCH_QUEUE_NAME,
  OFFER_EXPIRY_QUEUE_NAME,
  OFFER_TTL_SECONDS,
  dispatchBackoffMs,
  type DispatchJobData,
  type EnqueueDispatchOptions,
  type OfferExpiryJobData,
} from './queue';

const SEARCH_RADII_KM = [2, 5, 10] as const;
const MAX_CANDIDATES_PER_RADIUS = 100;
const PG_UNIQUE_VIOLATION = '23505';
export const SWEEP_INTERVAL_MS = 10_000;

export interface DispatchDeps {
  pool: Pool;
  redis: Redis;
  redisPub?: Redis;
  enqueueDispatch: (
    orderId: string,
    options?: EnqueueDispatchOptions,
  ) => Promise<void>;
  enqueueOfferExpiry: (
    offerId: string,
    orderId: string,
    delayMs?: number,
  ) => Promise<void>;
  offerTtlSeconds?: number;
}

interface OrderForDispatchRow {
  id: string;
  status: string;
  rider_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
}

interface CandidateLoadRow {
  id: string;
  capacity: number;
  active_orders: number;
  pending_offers: number;
}

interface InsertedOfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  expires_at: Date | string;
}

export type DispatchResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'already_offered' }
  | { outcome: 'offered'; offerId: string; riderId: string; radiusKm: number }
  | { outcome: 'requeued'; nextAttempt: number; delayMs: number };

export type ExpiryResult =
  | { outcome: 'skipped' }
  | { outcome: 'expired'; offerId: string; orderId: string };

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === PG_UNIQUE_VIOLATION
  );
}

async function hasAvailableCapacity(
  client: PoolClient,
  riderId: string,
): Promise<boolean> {
  const result = await client.query<CandidateLoadRow>(
    `SELECT
       a.id,
       a.capacity,
       (
         SELECT count(*)::int
         FROM orders o
         WHERE o.rider_id = a.id
           AND o.status IN ('READY', 'PICKED_UP')
       ) AS active_orders,
       (
         SELECT count(*)::int
         FROM offers f
         WHERE f.rider_id = a.id
           AND f.status = 'PENDING'
           AND f.expires_at > now()
       ) AS pending_offers
     FROM actors a
     WHERE a.id = $1
       AND a.role = 'rider'`,
    [riderId],
  );
  const row = result.rows[0];
  if (!row) {
    return false;
  }
  return row.active_orders + row.pending_offers < row.capacity;
}

async function selectBestCandidate(
  client: PoolClient,
  redis: Redis,
  pickupLat: number,
  pickupLng: number,
  previouslyOffered: Set<string>,
): Promise<{ riderId: string; radiusKm: number } | null> {
  const checkedRiderIds = new Set<string>();

  for (const radiusKm of SEARCH_RADII_KM) {
    // nearestRiders queries Redis GEOSEARCH BYRADIUS ASC WITHDIST and filters out offline riders (>60s stale).
    const nearby = await nearestRiders(
      redis,
      pickupLat,
      pickupLng,
      radiusKm,
      MAX_CANDIDATES_PER_RADIUS,
    );

    const eligibleOrder: string[] = [];
    for (const candidate of nearby) {
      if (previouslyOffered.has(candidate.id) || checkedRiderIds.has(candidate.id)) {
        continue;
      }
      checkedRiderIds.add(candidate.id);
      eligibleOrder.push(candidate.id);
    }

    if (eligibleOrder.length === 0) {
      continue;
    }

    const loadResult = await client.query<CandidateLoadRow>(
      `SELECT
         a.id,
         a.capacity,
         (
           SELECT count(*)::int
           FROM orders o
           WHERE o.rider_id = a.id
             AND o.status IN ('READY', 'PICKED_UP')
         ) AS active_orders,
         (
           SELECT count(*)::int
           FROM offers f
           WHERE f.rider_id = a.id
             AND f.status = 'PENDING'
             AND f.expires_at > now()
         ) AS pending_offers
       FROM actors a
       WHERE a.role = 'rider'
         AND a.id = ANY($1::uuid[])`,
      [eligibleOrder],
    );

    const loadById = new Map(loadResult.rows.map((row) => [row.id, row]));

    for (const riderId of eligibleOrder) {
      const load = loadById.get(riderId);
      if (!load || load.active_orders + load.pending_offers >= load.capacity) {
        continue;
      }

      // Non-blocking advisory lock avoids deadlocks with accept(), which locks
      // hashtext(riderId) BEFORE locking the orders row.
      const lockResult = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
        [riderId],
      );
      if (!lockResult.rows[0]?.locked) {
        continue;
      }

      // Re-check capacity after acquiring the rider lock in case another dispatch
      // worker just created a pending offer for this rider.
      if (await hasAvailableCapacity(client, riderId)) {
        return { riderId, radiusKm };
      }
    }
  }

  return null;
}

export async function runDispatch(
  deps: DispatchDeps,
  orderId: string,
  attempt: number = 1,
): Promise<DispatchResult> {
  const {
    pool,
    redis,
    redisPub,
    enqueueDispatch,
    enqueueOfferExpiry,
    offerTtlSeconds = OFFER_TTL_SECONDS,
  } = deps;

  const client = await pool.connect();
  let insertedOffer: InsertedOfferRow | null = null;
  let chosenRadiusKm = 0;
  let shouldRequeue = false;

  try {
    await client.query('BEGIN');

    // Guard 1: Row lock serializes concurrent dispatch jobs for the same order so
    // status/rider_id cannot change mid-selection.
    const orderResult = await client.query<OrderForDispatchRow>(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );
    const order = orderResult.rows[0];

    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      await client.query('ROLLBACK');
      return {
        outcome: 'skipped',
        reason: !order
          ? 'order_not_found'
          : order.rider_id !== null
            ? 'already_assigned'
            : `status_${order.status}`,
      };
    }

    // Guard 2: Skip early if a live PENDING/ACCEPTED offer already exists (in
    // addition to the partial unique index catch below as defense in depth).
    const existingOffersResult = await client.query<{ rider_id: string; status: string }>(
      'SELECT rider_id, status FROM offers WHERE order_id = $1',
      [orderId],
    );
    const previouslyOffered = new Set<string>();
    for (const row of existingOffersResult.rows) {
      if (row.status === 'PENDING' || row.status === 'ACCEPTED') {
        await client.query('ROLLBACK');
        return { outcome: 'already_offered' };
      }
      previouslyOffered.add(row.rider_id);
    }

    const candidate = await selectBestCandidate(
      client,
      redis,
      Number(order.pickup_lat),
      Number(order.pickup_lng),
      previouslyOffered,
    );

    if (!candidate) {
      // No eligible rider right now; release lock and retry with backoff outside txn.
      await client.query('ROLLBACK');
      shouldRequeue = true;
    } else {
      const offerId = crypto.randomUUID();
      try {
        // Guard 3: Partial unique index one_live_offer_per_order enforces at most one
        // PENDING/ACCEPTED offer per order even under concurrent workers.
        const offerInsert = await client.query<InsertedOfferRow>(
          `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
           VALUES ($1, $2, $3, 'PENDING', now() + make_interval(secs => $4))
           RETURNING id, order_id, rider_id, status, expires_at`,
          [offerId, orderId, candidate.riderId, offerTtlSeconds],
        );
        insertedOffer = offerInsert.rows[0] ?? null;
        chosenRadiusKm = candidate.radiusKm;
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        if (isPgUniqueViolation(err)) {
          // Another worker won the race to create a live offer; exit quietly.
          return { outcome: 'already_offered' };
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection is already broken.
    }
    throw err;
  } finally {
    client.release();
  }

  if (shouldRequeue) {
    const nextAttempt = attempt + 1;
    const delayMs = dispatchBackoffMs(attempt);
    await enqueueDispatch(orderId, { attempt: nextAttempt, delayMs });
    return { outcome: 'requeued', nextAttempt, delayMs };
  }

  if (!insertedOffer) {
    return { outcome: 'already_offered' };
  }

  await enqueueOfferExpiry(insertedOffer.id, orderId, offerTtlSeconds * 1000);

  if (redisPub) {
    const expiresAtIso =
      insertedOffer.expires_at instanceof Date
        ? insertedOffer.expires_at.toISOString()
        : new Date(insertedOffer.expires_at).toISOString();
    await redisPub.publish(
      `order:${orderId}`,
      JSON.stringify({
        type: 'offer.created',
        order_id: orderId,
        offer_id: insertedOffer.id,
        rider_id: insertedOffer.rider_id,
        expires_at: expiresAtIso,
        at: new Date().toISOString(),
      }),
    );
  }

  return {
    outcome: 'offered',
    offerId: insertedOffer.id,
    riderId: insertedOffer.rider_id,
    radiusKm: chosenRadiusKm,
  };
}

export async function runOfferExpiry(
  deps: Pick<DispatchDeps, 'pool' | 'enqueueDispatch'>,
  offerId: string,
): Promise<ExpiryResult> {
  const { pool, enqueueDispatch } = deps;

  // Guard: Only expire offers still in PENDING state whose expires_at has
  // actually passed (clock_timestamp() avoids stale now() snapshot); if already
  // accepted, rejected, or not yet expired, 0 rows update and dispatch is NOT re-triggered.
  const result = await pool.query<{ order_id: string }>(
    `UPDATE offers
     SET status = 'EXPIRED',
         responded_at = now()
     WHERE id = $1
       AND status = 'PENDING'
       AND expires_at <= clock_timestamp()
     RETURNING order_id`,
    [offerId],
  );
  const expired = result.rows[0];
  if (!expired) {
    return { outcome: 'skipped' };
  }

  await enqueueDispatch(expired.order_id, {
    attempt: 1,
    delayMs: 0,
    jobKey: `exp-${offerId}`,
  });

  return {
    outcome: 'expired',
    offerId,
    orderId: expired.order_id,
  };
}

export interface DispatchSweeperResult {
  expiredCount: number;
  requeuedOrderIds: string[];
}

export async function runDispatchSweeper(
  deps: Pick<DispatchDeps, 'pool' | 'enqueueDispatch'>,
): Promise<DispatchSweeperResult> {
  const { pool, enqueueDispatch } = deps;

  // Step 1: Expire any PENDING offers whose expires_at has passed, even if the
  // delayed BullMQ expiry job was lost or delayed.
  const expiredResult = await pool.query<{ id: string; order_id: string }>(
    `UPDATE offers
     SET status = 'EXPIRED',
         responded_at = now()
     WHERE status = 'PENDING'
       AND expires_at <= clock_timestamp()
     RETURNING id, order_id`,
  );

  // Step 2: Find READY unassigned orders with no live (PENDING or ACCEPTED) offer
  // and re-enqueue dispatch for each. Uses a unique sweep timestamp jobKey so
  // BullMQ deduplication never swallows a repair retry.
  const orphanedResult = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND o.ready_at < now() - interval '10 seconds'
       AND NOT EXISTS (
         SELECT 1
         FROM offers f
         WHERE f.order_id = o.id
           AND f.status IN ('PENDING', 'ACCEPTED')
       )
     ORDER BY o.ready_at ASC NULLS LAST
     LIMIT 100`,
  );

  const requeuedOrderIds: string[] = [];
  const sweepKey = `sweep-${Date.now()}`;

  for (const row of orphanedResult.rows) {
    try {
      await enqueueDispatch(row.id, {
        attempt: 1,
        delayMs: 0,
        jobKey: sweepKey,
      });
      requeuedOrderIds.push(row.id);
    } catch (err) {
      console.error(`[sweeper] failed to enqueue dispatch for order ${row.id}:`, err);
    }
  }

  return {
    expiredCount: expiredResult.rowCount ?? expiredResult.rows.length,
    requeuedOrderIds,
  };
}

export interface DispatchWorkerHandle {
  dispatchWorker: Worker<DispatchJobData>;
  expiryWorker: Worker<OfferExpiryJobData>;
  stop: () => Promise<void>;
}

export function startDispatchWorkers(
  bullmqConnection: Redis,
  deps: DispatchDeps,
): DispatchWorkerHandle {
  const dispatchConn = bullmqConnection.duplicate();
  const expiryConn = bullmqConnection.duplicate();

  dispatchConn.on('error', (err) => {
    console.error('[worker:dispatch:redis] error:', err.message);
  });
  expiryConn.on('error', (err) => {
    console.error('[worker:offer-expiry:redis] error:', err.message);
  });

  const dispatchWorker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      await runDispatch(deps, job.data.orderId, job.data.attempt);
    },
    {
      connection: dispatchConn,
      concurrency: 5,
    },
  );

  const expiryWorker = new Worker<OfferExpiryJobData>(
    OFFER_EXPIRY_QUEUE_NAME,
    async (job) => {
      await runOfferExpiry(deps, job.data.offerId);
    },
    {
      connection: expiryConn,
      concurrency: 5,
    },
  );

  dispatchWorker.on('failed', (job, err) => {
    console.error(`[worker:dispatch] job ${job?.id ?? 'unknown'} failed:`, err.message);
  });
  expiryWorker.on('failed', (job, err) => {
    console.error(`[worker:offer-expiry] job ${job?.id ?? 'unknown'} failed:`, err.message);
  });

  let sweepInFlight: Promise<void> | null = null;
  const sweepTimer = setInterval(() => {
    if (sweepInFlight) {
      return;
    }
    sweepInFlight = runDispatchSweeper(deps)
      .then((res) => {
        if (res.expiredCount > 0 || res.requeuedOrderIds.length > 0) {
          console.log(
            `[sweeper] expired=${res.expiredCount} requeued=${res.requeuedOrderIds.length}`,
          );
        }
      })
      .catch((err) => {
        console.error('[sweeper] tick failed:', err);
      })
      .finally(() => {
        sweepInFlight = null;
      });
  }, SWEEP_INTERVAL_MS);

  const stop = async (): Promise<void> => {
    clearInterval(sweepTimer);
    if (sweepInFlight) {
      await sweepInFlight;
    }
    await Promise.allSettled([dispatchWorker.close(), expiryWorker.close()]);
    await Promise.allSettled([
      dispatchConn.quit().catch(() => dispatchConn.disconnect()),
      expiryConn.quit().catch(() => expiryConn.disconnect()),
    ]);
    console.log('[worker] dispatch, offer-expiry, and sweeper stopped');
  };

  console.log('[worker] dispatch, offer-expiry, and 10s sweeper started');
  return { dispatchWorker, expiryWorker, stop };
}

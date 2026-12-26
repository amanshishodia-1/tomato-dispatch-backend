import { Queue } from 'bullmq';
import type Redis from 'ioredis';

export const DISPATCH_QUEUE_NAME = 'dispatch';
export const OFFER_EXPIRY_QUEUE_NAME = 'offer-expiry';
export const OFFER_TTL_SECONDS = 30;

export interface DispatchJobData {
  orderId: string;
  attempt: number;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
}

export type DispatchQueue = Queue<DispatchJobData>;
export type OfferExpiryQueue = Queue<OfferExpiryJobData>;

// removeOnComplete: true ensures completed job IDs do not stay in Redis and
// silently swallow later re-enqueues (e.g. sweeper or retry attempts).
const DEFAULT_JOB_OPTIONS = {
  removeOnComplete: true,
  removeOnFail: 1000,
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 500,
  },
};

export function createDispatchQueue(connection: Redis): DispatchQueue {
  return new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
    connection,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
}

export function createOfferExpiryQueue(connection: Redis): OfferExpiryQueue {
  return new Queue<OfferExpiryJobData>(OFFER_EXPIRY_QUEUE_NAME, {
    connection,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
}

// Backoff between no-candidate dispatch attempts: 5s -> 15s -> 30s (capped).
export function dispatchBackoffMs(attempt: number): number {
  if (attempt <= 1) {
    return 5_000;
  }
  if (attempt === 2) {
    return 15_000;
  }
  return 30_000;
}

export interface EnqueueDispatchOptions {
  attempt?: number;
  delayMs?: number;
  // Optional deterministic suffix (e.g. "exp-<offerId>", "rej-<offerId>", or
  // "sweep-<ts>") because BullMQ v5 forbids ":" in custom job IDs.
  jobKey?: string;
}

export async function enqueueDispatchJob(
  queue: DispatchQueue,
  orderId: string,
  options: EnqueueDispatchOptions = {},
): Promise<void> {
  const attempt = options.attempt ?? 1;
  const delayMs = options.delayMs ?? 0;
  const jobId = options.jobKey
    ? `dispatch-${orderId}-${options.jobKey}`
    : `dispatch-${orderId}-${attempt}`;

  await queue.add(
    'dispatch-order',
    { orderId, attempt },
    {
      jobId,
      delay: delayMs > 0 ? delayMs : undefined,
    },
  );
}

export async function enqueueOfferExpiryJob(
  queue: OfferExpiryQueue,
  offerId: string,
  orderId: string,
  delayMs: number = OFFER_TTL_SECONDS * 1000,
): Promise<void> {
  // Deterministic job ID prevents duplicate expiry timers for the same offer.
  // BullMQ v5 forbids ":" in custom job IDs, so "-" is used as separator.
  await queue.add(
    'expire-offer',
    { offerId, orderId },
    {
      jobId: `expire-${offerId}`,
      delay: delayMs,
    },
  );
}

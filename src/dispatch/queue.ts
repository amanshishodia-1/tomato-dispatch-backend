import { Queue } from 'bullmq';
import type Redis from 'ioredis';

export const DISPATCH_QUEUE_NAME = 'dispatch';

export interface DispatchJobData {
  orderId: string;
}

export type DispatchQueue = Queue<DispatchJobData>;

export function createDispatchQueue(connection: Redis): DispatchQueue {
  return new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      removeOnComplete: 1000,
      removeOnFail: 1000,
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 500,
      },
    },
  });
}

export async function enqueueDispatchJob(
  queue: DispatchQueue,
  orderId: string,
): Promise<void> {
  await queue.add(
    'dispatch-order',
    { orderId },
    {
      jobId: `dispatch-${orderId}`,
    },
  );
}

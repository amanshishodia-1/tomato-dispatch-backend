import type Redis from 'ioredis';

export const RIDERS_GEO_KEY = 'riders:geo';
export const ONLINE_WINDOW_MS = 60_000;

export function riderHashKey(riderId: string): string {
  return `rider:${riderId}`;
}

export function riderActiveOrdersKey(riderId: string): string {
  return `rider:${riderId}:active_orders`;
}

export function riderActiveOrdersCheckedKey(riderId: string): string {
  return `rider:${riderId}:active_orders_checked`;
}

export interface NearbyRider {
  id: string;
  distanceKm: number;
}

function isLastSeenOnline(rawLastSeen: string | null | undefined, nowMs: number): boolean {
  if (!rawLastSeen) {
    return false;
  }
  const lastSeenMs = Number(rawLastSeen);
  if (!Number.isFinite(lastSeenMs)) {
    return false;
  }
  return nowMs - lastSeenMs <= ONLINE_WINDOW_MS;
}

export async function isOnline(
  redis: Redis,
  riderId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const rawLastSeen = await redis.hget(riderHashKey(riderId), 'last_seen');
  return isLastSeenOnline(rawLastSeen, nowMs);
}

export async function nearestRiders(
  redis: Redis,
  lat: number,
  lng: number,
  radiusKm: number,
  limit: number,
  nowMs: number = Date.now(),
): Promise<NearbyRider[]> {
  if (limit <= 0 || radiusKm <= 0) {
    return [];
  }

  const rawResults = (await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
  )) as Array<[string, string]>;

  if (rawResults.length === 0) {
    return [];
  }

  const pipeline = redis.pipeline();
  for (const [riderId] of rawResults) {
    pipeline.hget(riderHashKey(riderId), 'last_seen');
  }
  const execResults = await pipeline.exec();
  if (!execResults) {
    throw new Error('Redis pipeline failed while checking rider presence');
  }

  const nearby: NearbyRider[] = [];
  for (let i = 0; i < rawResults.length && nearby.length < limit; i += 1) {
    const entry = rawResults[i];
    const lastSeenResult = execResults[i];
    if (!entry || !lastSeenResult) {
      continue;
    }

    const [err, value] = lastSeenResult;
    if (err) {
      throw err;
    }

    const lastSeenRaw = typeof value === 'string' ? value : null;
    if (!isLastSeenOnline(lastSeenRaw, nowMs)) {
      continue;
    }

    nearby.push({
      id: entry[0],
      distanceKm: Number(entry[1]),
    });
  }

  return nearby;
}

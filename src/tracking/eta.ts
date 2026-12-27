export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderForEta {
  status: string;
  pickup: LatLng;
  dropoff: LatLng;
}

export const EARTH_RADIUS_KM = 6371;
export const AVERAGE_RIDER_SPEED_KMH = 25;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function haversineKm(from: LatLng, to: LatLng): number {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const a =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));

  return EARTH_RADIUS_KM * c;
}

export function computeEtaMinutes(
  order: OrderForEta,
  rider: LatLng | null,
): number | null {
  if (!rider) {
    return null;
  }

  let target: LatLng | null = null;
  if (order.status === 'ACCEPTED' || order.status === 'READY') {
    target = order.pickup;
  } else if (order.status === 'PICKED_UP') {
    target = order.dropoff;
  }

  if (!target) {
    return null;
  }

  const distanceKm = haversineKm(rider, target);
  const minutes = (distanceKm / AVERAGE_RIDER_SPEED_KMH) * 60;
  return Math.max(1, Math.round(minutes));
}

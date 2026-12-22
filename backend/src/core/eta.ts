export interface Coordinates {
  lat: number;
  lng: number;
}

export interface EtaBreakdown {
  distance_km: number;
  prep_minutes: number;
  travel_minutes: number;
  eta_minutes: number;
}

export const EARTH_RADIUS_KM = 6371;
/**
 * Average urban delivery speed (25 km/h) plus 5-minute pickup/handoff buffer.
 * travel_minutes = ceil((distance_km / 25) * 60) + 5
 * eta_minutes = prep_minutes + travel_minutes
 */
export const DELIVERY_SPEED_KMH = 25;
export const PICKUP_BUFFER_MINUTES = 5;

export const CITY_DEFAULT_COORDS: Record<string, Coordinates> = {
  bengaluru: { lat: 12.96801, lng: 77.5871 },
  bangalore: { lat: 12.96801, lng: 77.5871 },
  mumbai: { lat: 19.05897, lng: 72.87822 },
  delhi: { lat: 28.62248, lng: 77.21457 },
  hyderabad: { lat: 17.38923, lng: 78.48036 },
  pune: { lat: 18.51159, lng: 73.87447 },
  chennai: { lat: 13.06893, lng: 80.27467 },
};

export function getCityDefaultCoords(city: string): Coordinates {
  const key = city.trim().toLowerCase();
  return CITY_DEFAULT_COORDS[key] ?? CITY_DEFAULT_COORDS.bengaluru;
}

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in kilometers between two lat/lng points.
 */
export function haversineKm(from: Coordinates, to: Coordinates): number {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Documented Delivery ETA formula:
 *   distance_km    = haversineKm(user, restaurant)
 *   travel_minutes = ceil((distance_km / 25) * 60) + 5
 *   eta_minutes    = prep_minutes + travel_minutes
 */
export function calculateDeliveryEta(
  prepMinutes: number,
  userCoords: Coordinates,
  restaurantCoords: Coordinates
): EtaBreakdown {
  const rawKm = haversineKm(userCoords, restaurantCoords);
  const distance_km = Math.round(rawKm * 100) / 100;
  const travel_minutes = Math.ceil((rawKm / DELIVERY_SPEED_KMH) * 60) + PICKUP_BUFFER_MINUTES;
  const prep_minutes = Math.max(0, Math.round(prepMinutes));
  return {
    distance_km,
    prep_minutes,
    travel_minutes,
    eta_minutes: prep_minutes + travel_minutes,
  };
}

/** Delivery ETA = prep time + distance-based travel time. */

export const CITY_CENTERS: Record<string, { lat: number; lng: number; address: string }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, address: "MG Road, Bengaluru 560001" },
  Mumbai: { lat: 19.076, lng: 72.8777, address: "Bandra West, Mumbai 400050" },
  Delhi: { lat: 28.6139, lng: 77.209, address: "Connaught Place, New Delhi 110001" },
  Hyderabad: { lat: 17.385, lng: 78.4867, address: "Banjara Hills, Hyderabad 500034" },
  Chennai: { lat: 13.0827, lng: 80.2707, address: "T. Nagar, Chennai 600017" },
  Pune: { lat: 18.5204, lng: 73.8567, address: "Koregaon Park, Pune 411001" },
};
export const CITIES = Object.keys(CITY_CENTERS);

export function normalizeCity(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const s = input.trim().toLowerCase();
  const aliases: Record<string, string> = { bangalore: "Bengaluru", bengaluru: "Bengaluru", bombay: "Mumbai", "new delhi": "Delhi", madras: "Chennai", poona: "Pune" };
  return aliases[s] ?? CITIES.find((c) => c.toLowerCase() === s);
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Road distance ≈ 1.4 × straight line; city rider speed ≈ 20 km/h; +5 min pickup/handover. */
export const ROAD_FACTOR = 1.4;
export const RIDER_KMPH = 20;
export const HANDOVER_MIN = 5;

export function travelMinutes(from: { lat: number; lng: number }, to: { lat: number; lng: number }): number {
  const km = haversineKm(from, to) * ROAD_FACTOR;
  return Math.round((km / RIDER_KMPH) * 60) + HANDOVER_MIN;
}

export function etaMinutes(prepMinutes: number, from: { lat: number; lng: number }, to: { lat: number; lng: number }) {
  return prepMinutes + travelMinutes(from, to);
}

/** "10:00-23:00" / "18:00-02:00" (overnight) in IST. */
export function isWithinOpenHours(openHours: string, now = new Date()): boolean {
  const m = openHours.match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!m) return true;
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const open = +m[1] * 60 + +m[2];
  const close = +m[3] * 60 + +m[4];
  return open <= close ? mins >= open && mins < close : mins >= open || mins < close;
}

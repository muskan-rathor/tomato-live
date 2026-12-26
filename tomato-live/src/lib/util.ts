import { randomBytes } from 'node:crypto';

export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString('hex')}`;

export interface Point { lat: number; lng: number }

/** Great-circle distance in metres. */
export function haversine(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** Random point within maxMetres of the centre. */
export function jitter(c: Point, maxMetres: number): Point {
  const r = maxMetres * Math.sqrt(Math.random());
  const t = 2 * Math.PI * Math.random();
  return {
    lat: c.lat + (r * Math.cos(t)) / 111_320,
    lng: c.lng + (r * Math.sin(t)) / (111_320 * Math.cos((c.lat * Math.PI) / 180)),
  };
}

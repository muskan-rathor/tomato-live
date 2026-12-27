import { config } from '../config.js';
import { publish, redis } from '../lib/redis.js';
import type { Point } from '../lib/util.js';

const GEO = 'riders:geo'; // position of every online rider
const SEEN = 'riders:seen'; // rider -> time of last ping (ms)
const cutoff = () => Date.now() - config.RIDER_OFFLINE_SECONDS * 1000;

/** One pipelined round trip and no Postgres write. Returns true when the rider has just come online. */
export async function recordPing(riderId: string, p: Point): Promise<boolean> {
  const now = Date.now();
  const r = await redis.pipeline()
    .zscore(SEEN, riderId)
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, now, riderId)
    .publish(`rider:${riderId}`, JSON.stringify({ ...p, at: now })) // costs nothing when nobody is tracking
    .exec();
  for (const [err] of r ?? []) if (err) throw err;
  return Number(r?.[0]?.[1] ?? 0) < cutoff();
}

export interface NearbyRider { id: string; distance: number }

/** Online riders within the radius, nearest first. Freshness is checked here, so a silent rider is excluded on time. */
export async function nearbyRiders(center: Point, radiusKm: number, limit = 200): Promise<NearbyRider[]> {
  const found = (await redis.geosearch(
    GEO, 'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', limit, 'WITHDIST',
  )) as unknown as [string, string][];
  if (!found.length) return [];
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  const min = cutoff();
  return found
    .filter((_, i) => Number(seen[i] ?? 0) >= min)
    .map(([id, km]) => ({ id, distance: Math.round(Number(km) * 1000) }));
}

export interface RiderPosition { online: boolean; last_seen: string | null; location: Point | null }

export async function riderPosition(riderId: string): Promise<RiderPosition> {
  const [pos, seen] = await Promise.all([redis.geopos(GEO, riderId), redis.zscore(SEEN, riderId)]);
  const at = pos[0];
  return {
    online: Number(seen ?? 0) >= cutoff(),
    last_seen: seen ? new Date(Number(seen)).toISOString() : null,
    location: at ? { lat: Number(at[1]), lng: Number(at[0]) } : null,
  };
}

export const onlineCount = () => redis.zcount(SEEN, cutoff(), '+inf');

/** Drops silent riders from the geo index so it only holds online ones. Their last-seen time stays for a day. */
export async function sweepOffline() {
  const min = cutoff();
  const stale = await redis.zrangebyscore(SEEN, '-inf', `(${min}`);
  if (stale.length) {
    const removed = await redis.zrem(GEO, ...stale);
    if (removed) stale.forEach((id) => publish(`rider:${id}`, { offline: true }));
  }
  await redis.zremrangebyscore(SEEN, '-inf', Date.now() - 86_400_000);
}

import { Router } from 'express';
import { config } from '../config.js';
import { pool, withTx, type Tx } from '../lib/db.js';
import { conflict, forbidden, notFound } from '../lib/errors.js';
import { publish } from '../lib/redis.js';
import { haversine, newId } from '../lib/util.js';
import { auth } from './auth.js';
import { nearbyRiders, riderPosition } from './locations.js';
import { enqueue, wakeWorkers, type Handler } from './queue.js';
import { getOrder, logEvent, orderJson } from './orders.js';

/*
 * Lock order is always: order row -> offer row -> rider row.
 * Everyone takes locks in that order, so these transactions cannot deadlock on each other.
 */

const SURGE_RATIO = 1.5; // waiting orders per free slot nearby
const SURGE_MIN_WAITING = 5;
const SURGE_RADIUS_FACTOR = 1.6;
const BATCH_DROP_METRES = 2000;

/** Takes one slot if there is one. Check and increment are a single statement, so parallel callers cannot both take the last slot. */
async function reserveSlot(tx: Tx, riderId: string): Promise<boolean> {
  const r = await tx.query('UPDATE riders SET load = load + 1 WHERE id=$1 AND load < capacity', [riderId]);
  return r.rowCount === 1;
}
export async function releaseSlot(tx: Tx, riderId: string) {
  await tx.query('UPDATE riders SET load = load - 1 WHERE id=$1', [riderId]);
}

/** Closes the pending offer of an order, if any, and gives the rider the slot back. Caller holds the order lock. */
export async function revokePendingOffer(tx: Tx, orderId: string) {
  const { rows: [o] } = await tx.query(
    `UPDATE offers SET status='REVOKED', responded_at=now() WHERE order_id=$1 AND status='PENDING' RETURNING rider_id`, [orderId]);
  if (o) await releaseSlot(tx, o.rider_id);
}

interface Candidate { id: string; distance: number; reason: 'NEAREST' | 'BATCH' }

/** Free riders in offer order: batch matches, then nearest. Riders who already passed on this order go last. */
async function rankCandidates(order: any): Promise<{ candidates: Candidate[]; surge: boolean }> {
  const restaurant = { lat: order.r_lat, lng: order.r_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const wide = await nearbyRiders(restaurant, config.DISPATCH_RADIUS_KM * SURGE_RADIUS_FACTOR);
  if (!wide.length) return { candidates: [], surge: false };

  const { rows } = await pool.query(
    `SELECT r.id, r.capacity - r.load AS free,
       (SELECT max(f.created_at) FROM offers f WHERE f.order_id=$2 AND f.rider_id=r.id) AS last_offered,
       (SELECT json_agg(json_build_object('lat', o.drop_lat, 'lng', o.drop_lng)) FROM orders o
         WHERE o.rider_id=r.id AND o.status='READY' AND o.restaurant_id=$3) AS same_restaurant_drops
     FROM riders r WHERE r.id = ANY($1) AND r.load < r.capacity`,
    [wide.map((r) => r.id), order.id, order.restaurant_id]);
  const free = new Map(rows.map((r) => [r.id, r]));

  const normalRadius = config.DISPATCH_RADIUS_KM * 1000;
  const slotsNearby = wide.filter((r) => r.distance <= normalRadius).reduce((n, r) => n + (free.get(r.id)?.free ?? 0), 0);
  const { rows: [w] } = await pool.query(
    `SELECT count(*)::int AS n FROM orders o JOIN users u ON u.id = o.restaurant_id
     WHERE o.status='READY' AND o.rider_id IS NULL AND abs(u.lat-$1) < $3 AND abs(u.lng-$2) < $3`,
    [restaurant.lat, restaurant.lng, config.DISPATCH_RADIUS_KM / 111]);
  // Surge: too few free slots nearby for the waiting orders, so search further out.
  const surge = w.n >= SURGE_MIN_WAITING && w.n > slotsNearby * SURGE_RATIO;

  const candidates = wide
    .filter((r) => free.has(r.id) && (surge || r.distance <= normalRadius))
    .map((r) => {
      const drops: { lat: number; lng: number }[] = free.get(r.id)!.same_restaurant_drops ?? [];
      const batch = drops.some((d) => haversine(d, drop) <= BATCH_DROP_METRES);
      return { id: r.id, distance: r.distance, reason: batch ? 'BATCH' as const : 'NEAREST' as const, last: free.get(r.id)!.last_offered as Date | null };
    })
    .sort((a, b) =>
      (a.last?.getTime() ?? 0) - (b.last?.getTime() ?? 0) ||
      Number(b.reason === 'BATCH') - Number(a.reason === 'BATCH') ||
      a.distance - b.distance);
  return { candidates, surge };
}

/** Queue job: offer one READY order to one rider. */
export const dispatchOrder: Handler = async (job) => {
  const { rows: [order] } = await pool.query(
    `SELECT o.*, u.lat AS r_lat, u.lng AS r_lng, extract(epoch FROM now() - COALESCE(o.search_started_at, o.ready_at)) AS waited
     FROM orders o JOIN users u ON u.id = o.restaurant_id WHERE o.id=$1`, [job.ref]);
  if (!order || order.status !== 'READY' || order.rider_id) return;

  const { candidates, surge } = await rankCandidates(order);

  const outcome = await withTx(async (tx) => {
    // The ranking above is only a hint. Everything that matters is checked again under the order lock.
    const { rows: [o] } = await tx.query('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [order.id]);
    if (o.status !== 'READY' || o.rider_id) return 'done';
    const live = await tx.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status IN ('PENDING','ACCEPTED')`, [order.id]);
    if (live.rowCount) return 'done';

    for (const c of candidates) {
      if (!(await reserveSlot(tx, c.id))) continue; // filled up since ranking, try the next one
      const { rows: [offer] } = await tx.query(
        `INSERT INTO offers (id, order_id, rider_id, reason, surge, distance_m, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7)) RETURNING id, expires_at`,
        [newId('off'), order.id, c.id, c.reason, surge, c.distance, config.OFFER_TTL_SECONDS]);
      await enqueue(tx, 'OFFER_TIMEOUT', offer.id, offer.expires_at);
      return 'done';
    }
    return 'no-rider';
  });

  if (outcome === 'done') return;
  if (order.waited > config.DISPATCH_GIVE_UP_SECONDS) {
    await pool.query('UPDATE orders SET dispatch_failed_at=now() WHERE id=$1', [order.id]);
    return; // shown to ops, who can call POST /api/orders/:id/redispatch
  }
  return Math.min(5, job.attempts); // 1s, 2s, ... 5s. Freed slots and new riders trigger an earlier retry.
};

/** Closes a pending offer without assigning it, frees the slot and moves the order on, all in one commit. */
async function closeOffer(offerId: string, to: 'EXPIRED' | 'DECLINED'): Promise<boolean> {
  const closed = await withTx(async (tx) => {
    const { rows: [ref] } = await tx.query('SELECT order_id FROM offers WHERE id=$1', [offerId]);
    if (!ref) return false;
    await tx.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [ref.order_id]);
    const { rows: [offer] } = await tx.query(
      `UPDATE offers SET status=$2, responded_at=now()
       WHERE id=$1 AND status='PENDING' AND ($2 = 'DECLINED' OR expires_at <= now()) RETURNING rider_id`, [offerId, to]);
    if (!offer) return false; // the rider answered first
    await releaseSlot(tx, offer.rider_id);
    await enqueue(tx, 'DISPATCH', ref.order_id);
    return true;
  });
  if (closed) wakeWorkers();
  return closed;
}

export const expireOffer: Handler = async (job) => { await closeOffer(job.ref, 'EXPIRED'); };

/**
 * Queue job: a rider accepted but may have disappeared before collecting the food.
 * After RIDER_LOST_SECONDS of silence the order goes back to dispatch. After pickup it stays with the rider, who has the food.
 */
export const checkRider: Handler = async (job) => {
  const { rows: [order] } = await pool.query('SELECT rider_id, status FROM orders WHERE id=$1', [job.ref]);
  if (!order?.rider_id || order.status !== 'READY') return;
  const { last_seen } = await riderPosition(order.rider_id);
  const silent = last_seen ? (Date.now() - Date.parse(last_seen)) / 1000 : Infinity;
  if (silent < config.RIDER_LOST_SECONDS) return Math.max(1, config.RIDER_LOST_SECONDS - silent); // look again when the silence could be long enough

  const taken = await withTx(async (tx) => {
    const r = await tx.query(
      `UPDATE orders SET rider_id=NULL, assigned_at=NULL, search_started_at=now()
       WHERE id=$1 AND status='READY' AND rider_id=$2`, [job.ref, order.rider_id]);
    if (!r.rowCount) return false; // picked up or cancelled in the meantime
    await tx.query(`UPDATE offers SET status='REVOKED' WHERE order_id=$1 AND status='ACCEPTED'`, [job.ref]);
    await releaseSlot(tx, order.rider_id);
    await enqueue(tx, 'DISPATCH', job.ref);
    await logEvent(tx, job.ref, 'RIDER_LOST', order.rider_id);
    return true;
  });
  if (taken) { publish(`order:${job.ref}`); wakeWorkers(); }
};

async function loadOffer(offerId: string, riderId: string) {
  const { rows: [offer] } = await pool.query('SELECT * FROM offers WHERE id=$1', [offerId]);
  if (!offer) throw notFound('Offer');
  if (offer.rider_id !== riderId) throw forbidden('This offer belongs to another rider');
  return offer;
}

async function acceptOffer(offerId: string, riderId: string) {
  const { order_id } = await loadOffer(offerId, riderId);
  const assigned = await withTx(async (tx) => {
    await tx.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [order_id]);
    // Postgres' clock decides, not the timeout job. A late accept fails even if that job has not run yet.
    const { rows: [f] } = await tx.query('SELECT status, expires_at <= now() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId]);
    if (f.status === 'ACCEPTED') return false; // the rider's app retried: same answer, no second effect
    if (f.status === 'EXPIRED' || (f.status === 'PENDING' && f.late)) {
      throw conflict('OFFER_EXPIRED', 'This offer timed out and has moved to another rider');
    }
    if (f.status !== 'PENDING') throw conflict('OFFER_CLOSED', `This offer is ${f.status.toLowerCase()}`);
    await tx.query(`UPDATE offers SET status='ACCEPTED', responded_at=now() WHERE id=$1`, [offerId]);
    await tx.query('UPDATE orders SET rider_id=$2, assigned_at=now(), dispatch_failed_at=NULL WHERE id=$1', [order_id, riderId]);
    await tx.query('DELETE FROM jobs WHERE key=$1', [`OFFER_TIMEOUT:${offerId}`]);
    await enqueue(tx, 'RIDER_CHECK', order_id, new Date(Date.now() + config.RIDER_LOST_SECONDS * 1000));
    await logEvent(tx, order_id, 'RIDER_ASSIGNED', riderId);
    return true; // load does not change: the offer's reserved slot becomes the order's slot
  });
  if (assigned) publish(`order:${order_id}`);
  return order_id as string;
}

export const offerRoutes = Router({ mergeParams: true });

offerRoutes.use(auth('rider', 'admin'), (req, _res, next) => {
  const riderId = String((req.params as any).id);
  if (req.user!.role === 'rider' && req.user!.id !== riderId) throw forbidden('You can only use your own offers');
  next();
});

offerRoutes.get('/', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT f.id AS offer_id, f.order_id, f.distance_m, f.reason, f.surge, f.expires_at, o.restaurant_id,
            u.lat AS restaurant_lat, u.lng AS restaurant_lng
     FROM offers f JOIN orders o ON o.id=f.order_id JOIN users u ON u.id=o.restaurant_id
     WHERE f.rider_id=$1 AND f.status='PENDING' AND f.expires_at > now() ORDER BY f.created_at`,
    [(req.params as any).id]);
  res.json({ offers: rows });
});

offerRoutes.post('/:offerId/accept', async (req, res) => {
  const offerId = req.params.offerId!;
  const orderId = await acceptOffer(offerId, String((req.params as any).id));
  res.json({ offer_id: offerId, order_id: orderId, accepted: true, order: await orderJson(await getOrder(orderId)) });
});

offerRoutes.post('/:offerId/decline', async (req, res) => {
  const offer = await loadOffer(req.params.offerId!, String((req.params as any).id));
  if (!(await closeOffer(offer.id, 'DECLINED'))) throw conflict('OFFER_CLOSED', 'This offer is no longer pending');
  res.json({ offer_id: offer.id, order_id: offer.order_id, accepted: false });
});


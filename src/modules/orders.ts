import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, withTx, type Tx } from '../lib/db.js';
import { AppError, badRequest, conflict, forbidden, notFound, parse } from '../lib/errors.js';
import { byUser, rateLimit } from '../lib/rateLimit.js';
import { publish } from '../lib/redis.js';
import { newId } from '../lib/util.js';
import { auth, type User } from './auth.js';
import { releaseSlot, revokePendingOffer } from './dispatch.js';
import { etaSeconds } from './eta.js';
import { riderPosition, type RiderPosition } from './locations.js';
import { assertTransition, STATUSES, type Status } from './orderState.js';
import { sendMockPayment } from './payments.js';
import { enqueue, pokeWaitingOrders, wakeWorkers } from './queue.js';

export interface OrderRow {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: Status; payment_status: string; items: unknown; total_paise: string;
  drop_lat: number; drop_lng: number; r_lat: number; r_lng: number; restaurant_name: string;
  promised_at: Date; placed_at: Date; paid_at: Date | null; accepted_at: Date | null; ready_at: Date | null;
  assigned_at: Date | null; picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null;
  dispatch_failed_at: Date | null; stop_before: { lat: number; lng: number } | null;
  offers_made: number; offers_unanswered: number;
}

// stop_before: the drop of an order the same rider took earlier and has not delivered yet
export const ORDER_SELECT = `
  SELECT o.*, u.lat AS r_lat, u.lng AS r_lng, u.name AS restaurant_name,
    (SELECT json_build_object('lat', b.drop_lat, 'lng', b.drop_lng) FROM orders b
      WHERE b.rider_id = o.rider_id AND b.id <> o.id AND b.status IN ('READY','PICKED_UP') AND b.assigned_at < o.assigned_at
      ORDER BY b.assigned_at DESC LIMIT 1) AS stop_before,
    (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id) AS offers_made,
    (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id AND f.status IN ('EXPIRED','DECLINED')) AS offers_unanswered
  FROM orders o JOIN users u ON u.id = o.restaurant_id`;

export async function getOrder(id: string): Promise<OrderRow> {
  const { rows: [o] } = await pool.query(`${ORDER_SELECT} WHERE o.id=$1`, [id]);
  if (!o) throw notFound('Order');
  return o;
}

export function canView(o: Pick<OrderRow, 'customer_id' | 'restaurant_id' | 'rider_id'>, u: User) {
  return u.role === 'admin' || u.id === o.customer_id || u.id === o.restaurant_id || u.id === o.rider_id;
}

export async function getOrderFor(id: string, u: User) {
  const o = await getOrder(id);
  if (!canView(o, u)) throw forbidden();
  return o;
}

export const etaOf = (o: OrderRow, rider: RiderPosition | null) => etaSeconds({
  status: o.status, acceptedAt: o.accepted_at, stopBefore: o.stop_before, rider: rider?.location ?? null,
  restaurant: { lat: o.r_lat, lng: o.r_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
});

export async function orderJson(o: OrderRow) {
  const rider = o.rider_id ? await riderPosition(o.rider_id) : null;
  return {
    id: o.id, status: o.status, total: Number(o.total_paise) / 100, currency: 'INR',
    payment_status: o.payment_status, customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    items: o.items, drop: { lat: o.drop_lat, lng: o.drop_lng }, restaurant: { lat: o.r_lat, lng: o.r_lng, name: o.restaurant_name },
    rider: o.rider_id ? { id: o.rider_id, ...rider } : null,
    eta_seconds: etaOf(o, rider), promised_at: o.promised_at,
    placed_at: o.placed_at, paid_at: o.paid_at, accepted_at: o.accepted_at, ready_at: o.ready_at, assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
  };
}

export async function logEvent(tx: Tx, orderId: string, type: string, actor: string) {
  await tx.query('INSERT INTO order_events (order_id, type, actor) VALUES ($1,$2,$3)', [orderId, type, actor]);
}

// ---------- request bodies ----------

const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

/** Copies known alternative field names onto the documented one, so clients using either work. */
const alias = (map: Record<string, string>) => (v: unknown) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const o: Record<string, unknown> = { ...v };
  for (const [from, to] of Object.entries(map)) if (o[to] === undefined && o[from] !== undefined) o[to] = o[from];
  return o;
};

export const pointBody = z.preprocess(alias({ latitude: 'lat', longitude: 'lng', lon: 'lng' }), point);

const item = z.preprocess(
  alias({ quantity: 'qty', unit_price: 'price', menu_item_id: 'name', item_id: 'name', id: 'name' }),
  z.object({
    name: z.string().trim().min(1).max(200),
    qty: z.number().int().min(1).max(50).default(1),
    price: z.number().min(0).max(100_000).default(100),
  }));

const createBody = z.preprocess(
  alias({ restaurantId: 'restaurant_id', dropoff: 'drop', drop_location: 'drop', delivery_location: 'drop', location: 'drop' }),
  z.object({ restaurant_id: z.string().min(1), items: z.array(item).min(1).max(50), drop: pointBody.optional() }));

const statusBody = z.object({ status: z.string().transform((s) => s.toUpperCase()).pipe(z.enum(STATUSES)) });

// ---------- operations ----------

async function createOrder(user: User, key: string, body: z.infer<typeof createBody>) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');

  const replay = async () => {
    const { rows: [o] } = await pool.query(`${ORDER_SELECT} WHERE o.customer_id=$1 AND o.idempotency_key=$2`, [user.id, key]);
    if (o && o.request_hash !== hash) throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different body');
    return o as OrderRow | undefined;
  };
  const existing = await replay();
  if (existing) return { order: existing, replayed: true };

  const { rows: [restaurant] } = await pool.query(`SELECT lat, lng FROM users WHERE id=$1 AND role='restaurant'`, [body.restaurant_id]);
  if (!restaurant) throw notFound('Restaurant');
  let drop = body.drop;
  if (!drop) {
    const { rows: [c] } = await pool.query('SELECT lat, lng FROM users WHERE id=$1', [user.id]);
    if (c?.lat == null || c.lng == null) throw badRequest('drop {lat, lng} is required: your account has no saved address');
    drop = { lat: c.lat, lng: c.lng };
  }
  const paise = body.items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.qty, 0);
  const promise = etaSeconds({ status: 'PLACED', restaurant, drop, rider: null, acceptedAt: null })!;

  const id = newId('ord');
  const created = await withTx(async (tx) => {
    // Two identical requests at the same moment: the UNIQUE key lets one insert, the other waits here and gets 0 rows.
    const r = await tx.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, items, total_paise, drop_lat, drop_lng, idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + make_interval(secs => $10))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING`,
      [id, user.id, body.restaurant_id, JSON.stringify(body.items), paise, drop.lat, drop.lng, key, hash, promise]);
    if (r.rowCount) await logEvent(tx, id, 'PLACED', user.id);
    return r.rowCount === 1;
  });
  if (!created) return { order: (await replay())!, replayed: true };
  return { order: await getOrder(id), replayed: false };
}

const TIME_COLUMN: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

async function changeStatus(id: string, to: Status, user: User) {
  const { siblings, freed } = await withTx(async (tx) => {
    const { rows: [o] } = await tx.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id]);
    if (!o) throw notFound('Order');
    if (!canView(o, user)) throw forbidden();
    assertTransition(o, to, user.role);

    const refund = to === 'CANCELLED' && o.payment_status === 'PAID';
    await tx.query(`UPDATE orders SET status=$2, ${TIME_COLUMN[to]}=now(), payment_status=$3 WHERE id=$1`,
      [id, to, refund ? 'REFUND_DUE' : o.payment_status]);
    await logEvent(tx, id, to, user.id);

    if (to === 'READY') await tx.query('UPDATE orders SET search_started_at=now() WHERE id=$1', [id]);
    if (to === 'READY') await enqueue(tx, 'DISPATCH', id); // same commit as the status: never READY without a dispatch job
    if (to === 'CANCELLED') await revokePendingOffer(tx, id);
    if (to === 'PICKED_UP' || to === 'CANCELLED') await tx.query('DELETE FROM jobs WHERE key=$1', [`RIDER_CHECK:${id}`]);
    const freed = (to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id !== null;
    if (freed) await releaseSlot(tx, o.rider_id);
    const { rows: siblings } = freed
      ? await tx.query(`SELECT id FROM orders WHERE rider_id=$1 AND id<>$2 AND status IN ('READY','PICKED_UP')`, [o.rider_id, id])
      : { rows: [] };
    return { siblings, freed };
  });

  publish(`order:${id}`);
  siblings.forEach((s: { id: string }) => publish(`order:${s.id}`)); // one stop fewer: their ETA changed
  if (to === 'READY') wakeWorkers();
  if (freed || to === 'CANCELLED') await pokeWaitingOrders(3);
  return getOrder(id);
}

// ---------- routes ----------

export const orderRoutes = Router();

orderRoutes.post('/', auth('customer'), rateLimit('orders', 600, byUser), async (req, res) => {
  const key = req.get('Idempotency-Key')?.trim();
  if (!key || key.length > 200) throw badRequest('Idempotency-Key header is required (1 to 200 characters)');
  const { order, replayed } = await createOrder(req.user!, key, parse(createBody, req.body));
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(replayed ? 200 : 201).json(await orderJson(order));
});

orderRoutes.get('/', auth(), async (req, res) => {
  const u = req.user!;
  const { rows } = await pool.query(
    `SELECT id, status, payment_status, total_paise::float8/100 AS total, restaurant_id, rider_id, placed_at FROM orders
     WHERE $1 = 'admin' OR customer_id=$2 OR restaurant_id=$2 OR rider_id=$2 ORDER BY placed_at DESC LIMIT 100`, [u.role, u.id]);
  res.json({ orders: rows });
});

orderRoutes.get('/:id', auth(), async (req, res) => {
  res.json(await orderJson(await getOrderFor(String(req.params.id), req.user!)));
});

orderRoutes.post('/:id/status', auth(), async (req, res) => {
  const { status } = parse(statusBody, req.body);
  res.json(await orderJson(await changeStatus(String(req.params.id), status, req.user!)));
});

/** Mock payment provider: signs an event and posts it to our own webhook, like a real provider would. */
orderRoutes.post('/:id/pay', auth('customer'), async (req, res) => {
  if (!config.MOCK_PAYMENTS_ENABLED) throw notFound('Route');
  const o = await getOrderFor(String(req.params.id), req.user!);
  const r = await sendMockPayment(o.id, Number(o.total_paise) / 100);
  if (!r.ok) throw new AppError(502, 'PAYMENT_FAILED', `Webhook answered ${r.status}`);
  res.json(await orderJson(await getOrder(o.id)));
});

orderRoutes.post('/:id/redispatch', auth('admin'), async (req, res) => {
  const o = await getOrder(String(req.params.id));
  if (o.status !== 'READY' || o.rider_id) throw conflict('NOT_WAITING', 'Order is not waiting for a rider');
  await withTx(async (tx) => {
    await tx.query('UPDATE orders SET dispatch_failed_at=NULL, search_started_at=now() WHERE id=$1', [o.id]);
    await enqueue(tx, 'DISPATCH', o.id);
  });
  wakeWorkers();
  res.status(202).json({ queued: true });
});

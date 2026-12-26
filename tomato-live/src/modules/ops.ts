import { Router } from 'express';
import { pool } from '../lib/db.js';
import { auth } from './auth.js';
import { classifyDelay } from './delay.js';
import { onlineCount, riderPosition } from './locations.js';
import { ORDER_SELECT, type OrderRow } from './orders.js';

export const opsRoutes = Router();
opsRoutes.use(auth('admin'));

/** Late orders of the last 24 hours, each with a classified reason. */
opsRoutes.get('/delays', async (_req, res) => {
  const { rows } = await pool.query<OrderRow>(
    `${ORDER_SELECT} WHERE o.status <> 'CANCELLED' AND o.placed_at > now() - interval '24 hours'
     AND COALESCE(o.delivered_at, now() + interval '1 hour') > o.promised_at ORDER BY o.placed_at DESC LIMIT 500`);
  const reports = await Promise.all(rows.map(async (o) => ({
    order_id: o.id, status: o.status, ...classifyDelay(o, o.rider_id ? await riderPosition(o.rider_id) : null),
  })));
  const orders = reports.filter((r) => r.is_late);
  const by_reason: Record<string, number> = {};
  for (const o of orders) by_reason[o.reason!] = (by_reason[o.reason!] ?? 0) + 1;
  res.json({ late: orders.length, by_reason, orders });
});

opsRoutes.get('/overview', async (_req, res) => {
  const [{ rows: status }, { rows: [d] }, riders_online] = await Promise.all([
    pool.query('SELECT status, count(*)::int AS n FROM orders GROUP BY status'),
    pool.query(`SELECT
      (SELECT count(*)::int FROM orders WHERE status='READY' AND rider_id IS NULL) AS waiting_for_rider,
      (SELECT count(*)::int FROM orders WHERE status='READY' AND rider_id IS NULL AND dispatch_failed_at IS NOT NULL) AS dispatch_gave_up,
      (SELECT count(*)::int FROM offers WHERE status='PENDING') AS offers_pending,
      (SELECT count(*)::int FROM jobs) AS jobs_queued`),
    onlineCount(),
  ]);
  res.json({ orders: Object.fromEntries(status.map((s) => [s.status, s.n])), ...d, riders_online });
});

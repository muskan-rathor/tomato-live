import type { RequestHandler } from 'express';
import { subscribe } from '../lib/redis.js';
import { unauthorized } from '../lib/errors.js';
import { verifyToken } from './auth.js';
import { riderPosition, type RiderPosition } from './locations.js';
import { etaOf, getOrder, getOrderFor, type OrderRow } from './orders.js';
import { isFinal } from './orderState.js';

const TICK_MS = 15_000;

/**
 * GET /api/orders/:id/track (SSE). Events: "status", "location", "eta".
 * Each stream listens on order:<id>, plus rider:<id> once a rider is assigned.
 * An order message only means "something changed": the stream reads the order again, so messages
 * that arrive late or out of order can never show a wrong status.
 */
export const trackOrder: RequestHandler = async (req, res) => {
  // Browsers' EventSource cannot set headers, so this route also takes ?token=
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : req.query.token;
  if (typeof token !== 'string') throw unauthorized();
  const user = verifyToken(token);
  let order: OrderRow = await getOrderFor(String(req.params.id), user);
  let rider: RiderPosition | null = null;
  let closed = false;
  let stopOrder = () => {};
  let stopRider = () => {};
  let watchedRider: string | null = null;

  const send = (event: 'status' | 'location' | 'eta') => {
    if (closed) return;
    const eta = etaOf(order, rider);
    res.write(`event: ${event}\ndata: ${JSON.stringify({
      type: event, order_id: order.id, status: order.status, payment_status: order.payment_status,
      rider: order.rider_id ? { id: order.rider_id, online: rider?.online ?? false, ...(rider?.location ?? { lat: null, lng: null }) } : null,
      eta_seconds: eta, eta_minutes: eta === null ? null : Math.ceil(eta / 60), at: new Date().toISOString(),
    })}\n\n`);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(tick);
    stopOrder();
    stopRider();
    res.end();
  };

  const onLocation = (msg: string) => {
    const m = JSON.parse(msg);
    if (m.offline) rider = { online: false, last_seen: rider?.last_seen ?? null, location: rider?.location ?? null };
    else rider = { online: true, last_seen: new Date(m.at).toISOString(), location: { lat: m.lat, lng: m.lng } };
    send('location');
  };

  const refresh = async () => {
    order = await getOrder(order.id);
    if (order.rider_id !== watchedRider) { // assigned, or taken away from a rider who disappeared
      watchedRider = order.rider_id;
      stopRider();
      stopRider = () => {};
      rider = null;
    }
    if (watchedRider && !rider) {
      stopRider = await subscribe(`rider:${watchedRider}`, onLocation);
      rider = await riderPosition(watchedRider);
      if (closed) stopRider();
    }
    send('status');
    if (isFinal(order.status)) close();
  };

  // Refreshes run one after another, so statuses are always sent in order.
  let chain = Promise.resolve();
  const queueRefresh = () => { chain = chain.then(() => (closed ? undefined : refresh())).catch((e) => { console.error('track:', e); close(); }); };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const tick = setInterval(() => send('eta'), TICK_MS); // keeps proxies from closing the stream and refreshes the ETA
  res.on('close', close);
  // Subscribe first, then read: a change in between is seen twice, never missed.
  stopOrder = await subscribe(`order:${order.id}`, queueRefresh);
  if (closed) stopOrder();
  queueRefresh();
};

// Short timers so the suite is quick. The rules are the same as in production.
Object.assign(process.env, {
  PORT: '3999', JWT_SECRET: 'test-secret-test-secret', PAYMENT_WEBHOOK_SECRET: 'whsec_test',
  EVAL_HOOKS_ENABLED: 'true', MOCK_PAYMENTS_ENABLED: 'true', DEMO_PASSWORD: 'demo-password',
  OFFER_TTL_SECONDS: '2', RIDER_OFFLINE_SECONDS: '6', RIDER_LOST_SECONDS: '7', GEMINI_API_KEY: '',
});
process.env.DATABASE_URL ??= 'postgres://postgres:postgres@127.0.0.1:5432/tomato_test';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6379/1';

const { start } = await import('../src/server.js');
export const { pool } = await import('../src/lib/db.js');
export const { sign } = await import('../src/modules/payments.js');
export const { signToken } = await import('../src/modules/auth.js');

export const boot = start;
export const BASE = 'http://127.0.0.1:3999';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Actor { id: string; token: string }

export async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const json: any = await res.json();
  return { status: res.status, body: json, headers: res.headers };
}

// Every test works in its own part of the map, so riders of one test never see orders of another.
let area = 0;
const lng = 60 + Math.random() * 30; // a rerun on the same database lands elsewhere
export const newArea = () => ({ lat: 10 + (area++) * 0.5, lng });

export async function actors(near: { lat: number; lng: number }, n: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number }) {
  const r = await call('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 1, customers: 1, near, ...n } });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };
}

export const ping = (r: Actor, p: { lat: number; lng: number }) => call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: p });
export const offers = async (r: Actor) => (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers as { offer_id: string; order_id: string; reason: string }[];
export const accept = (r: Actor, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });
export const setStatus = (a: Actor, id: string, status: string) => call('POST', `/api/orders/${id}/status`, { token: a.token, body: { status } });

export const place = (c: Actor, restaurant: Actor, key: string = crypto.randomUUID(), extra = {}) =>
  call('POST', '/api/orders', { token: c.token, headers: { 'Idempotency-Key': key }, body: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', qty: 2, price: 60.5 }], ...extra } });

export function webhook(event: unknown, o: { t?: number; signature?: string } = {}) {
  const raw = JSON.stringify(event);
  const t = o.t ?? Math.floor(Date.now() / 1000);
  return call('POST', '/api/payments/webhook', { raw, headers: { 'X-Signature': o.signature ?? `t=${t},v1=${sign(t, raw)}` } });
}
export const pay = (orderId: string, amount = 121, id = `evt_${crypto.randomUUID()}`) => webhook({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });

export async function readyOrder(c: Actor, r: Actor, extra = {}): Promise<string> {
  const { body } = await place(c, r, undefined, extra);
  await pay(body.id);
  await setStatus(r, body.id, 'ACCEPTED');
  const ready = await setStatus(r, body.id, 'READY');
  if (ready.status !== 200) throw new Error(JSON.stringify(ready.body));
  return body.id;
}

export async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, ms = 6000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(40);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/** The guarantees from the brief, checked in the database over everything the suite did. */
export async function assertInvariants() {
  const q = async (sql: string) => (await pool.query(sql)).rows;
  const twice = await q(`SELECT order_id FROM offers WHERE status IN ('PENDING','ACCEPTED') GROUP BY order_id HAVING count(*) > 1`);
  const wrongLoad = await q(`
    SELECT r.id, r.load FROM riders r WHERE r.load > r.capacity OR r.load <>
      (SELECT count(*) FROM orders o WHERE o.rider_id=r.id AND o.status IN ('READY','PICKED_UP')) +
      (SELECT count(*) FROM offers f WHERE f.rider_id=r.id AND f.status='PENDING')`);
  const mismatch = await q(`SELECT o.id FROM orders o JOIN offers f ON f.order_id=o.id AND f.status='ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id`);
  if (twice.length || wrongLoad.length || mismatch.length) throw new Error(JSON.stringify({ twice, wrongLoad, mismatch }));
}

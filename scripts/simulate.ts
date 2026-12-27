/**
 * Creates moving riders and a stream of orders through the public API only, then checks the guarantees.
 *   npm run simulate -- --url=http://localhost:3000 --orders=200 --riders=100 --seconds=120
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({ options: {
  url: { type: 'string', default: 'http://localhost:3000' }, orders: { type: 'string', default: '200' },
  riders: { type: 'string', default: '100' }, seconds: { type: 'string', default: '120' },
  ignore: { type: 'string', default: '0.1' }, // share of offers a rider lets time out
} });
const [ORDERS, RIDERS, SECONDS, IGNORE] = [Number(v.orders), Number(v.riders), Number(v.seconds), Number(v.ignore)];
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const near = { lat: 12.9 + Math.random() * 0.1, lng: 77.5 + Math.random() * 0.1 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errors: Record<string, number> = {};

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(v.url + path, {
    method, body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  });
  const json: any = await res.json();
  if (!res.ok) { const k = `${res.status} ${json.error?.code}`; errors[k] = (errors[k] ?? 0) + 1; }
  return json;
}

const actors = await api('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: 2 });
if (!actors.riders) throw new Error(`Could not create actors: ${JSON.stringify(actors)}`);
const CAPACITY = 2;
const assignedTo = new Map<string, string[]>(); // order -> riders whose accept succeeded
const readyAt = new Map<string, number>();
const latencies: number[] = [];
let delivered = 0;
let maxCarried = 0;
let running = true;

const step = (a: number, b: number, max = 0.0008) => a + Math.max(-max, Math.min(max, b - a));

async function rider(r: { id: string; token: string }) {
  let pos = { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 };
  const carrying = new Set<string>();
  const ignored = new Set<string>();
  let target = pos;
  const deliver = async (orderId: string) => {
    await sleep(3000 + Math.random() * 6000);
    await api('POST', `/api/orders/${orderId}/status`, r.token, { status: 'PICKED_UP' });
    await sleep(5000 + Math.random() * 10_000);
    const o = await api('POST', `/api/orders/${orderId}/status`, r.token, { status: 'DELIVERED' });
    if (o.status === 'DELIVERED') delivered++;
    carrying.delete(orderId);
  };
  await sleep(Math.random() * 5000);
  for (let tick = 0; running; tick++) {
    if (tick % 5 === 0) {
      if (!carrying.size) target = { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 };
      pos = { lat: step(pos.lat, target.lat), lng: step(pos.lng, target.lng) };
      await api('POST', `/api/riders/${r.id}/location`, r.token, pos);
    }
    const { offers = [] } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of offers) {
      if (ignored.has(o.offer_id)) continue;
      if (Math.random() < IGNORE) { ignored.add(o.offer_id); continue; }
      const res = await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
      if (!res.accepted) continue;
      assignedTo.set(o.order_id, [...(assignedTo.get(o.order_id) ?? []), r.id]);
      latencies.push(Date.now() - readyAt.get(o.order_id)!);
      carrying.add(o.order_id);
      maxCarried = Math.max(maxCarried, carrying.size);
      target = { lat: o.restaurant_lat, lng: o.restaurant_lng };
      deliver(o.order_id).catch((e) => console.error(e.message));
    }
    await sleep(1000);
  }
}

async function order(i: number) {
  const c = actors.customers[i % actors.customers.length];
  const rest = actors.restaurants[i % actors.restaurants.length];
  const o = await api('POST', '/api/orders', c.token, { restaurant_id: rest.id, items: [{ name: 'Thali', qty: 1, price: 180 }] }, { 'Idempotency-Key': randomUUID() });
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  await api('POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  await api('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'ACCEPTED' });
  readyAt.set(o.id, Date.now());
  await api('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'READY' });
}

console.log(`${RIDERS} riders, ${ORDERS} orders over ${SECONDS}s against ${v.url}`);
const riders = actors.riders.map((r: any) => rider(r).catch((e: Error) => console.error('rider stopped:', e.message)));
const orders: Promise<void>[] = [];
for (let i = 0; i < ORDERS; i++) {
  orders.push(order(i).catch((e) => console.error('order failed:', e.message)));
  await sleep((SECONDS * 1000) / ORDERS);
}
await Promise.all(orders);
const deadline = Date.now() + 120_000;
while (delivered < ORDERS && Date.now() < deadline) await sleep(500);
running = false;
await Promise.all(riders);

latencies.sort((a, b) => a - b);
const pct = (p: number) => ((latencies[Math.floor((latencies.length - 1) * p)] ?? 0) / 1000).toFixed(1);
const doubles = [...assignedTo.values()].filter((r) => r.length > 1).length;
console.log({
  orders_ready: readyAt.size, assigned: assignedTo.size, delivered, double_assignments: doubles,
  max_orders_carried_by_one_rider: maxCarried, ready_to_accepted_seconds: { p50: pct(0.5), p95: pct(0.95), max: pct(1) }, errors,
});
const ok = doubles === 0 && maxCarried <= CAPACITY && delivered === ORDERS;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);

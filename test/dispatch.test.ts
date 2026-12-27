import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { accept, actors, assertInvariants, boot, call, newArea, offers, ping, pool, readyOrder, setStatus, sleep, until } from './helpers.js';

let stop: () => Promise<void>;
before(async () => { stop = await boot(); });
after(async () => { await stop(); });

const north = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat + m / 111_320, lng: p.lng });

test('the nearest online rider gets the offer', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 3 });
  await ping(a.riders[0]!, north(at, 3000));
  await ping(a.riders[1]!, north(at, 700));
  await ping(a.riders[2]!, north(at, 30_000)); // outside the radius
  const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
  const o = await until('offer', async () => (await offers(a.riders[1]!))[0]);
  assert.equal(o.order_id, id);
  assert.equal((await offers(a.riders[0]!)).length, 0);
  await assertInvariants();
});

test('an unanswered offer moves to the next rider, and a late accept is refused', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 2 });
  const [near, far] = a.riders as [any, any];
  await ping(near, at); await ping(far, north(at, 1500));
  const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
  const first = await until('first offer', async () => (await offers(near))[0]);
  const second = await until('second offer', async () => (await offers(far))[0]);
  assert.equal(second.order_id, id);

  const late = await accept(near, first.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  const ok = await accept(far, second.offer_id);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.order.rider_id, far.id);
  await assertInvariants();
});

test('a late accept is refused even when the timeout job has not run', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 1 });
  await ping(a.riders[0]!, at);
  await readyOrder(a.customers[0]!, a.restaurants[0]!);
  const o = await until('offer', async () => (await offers(a.riders[0]!))[0]);
  await pool.query(`UPDATE jobs SET run_at = now() + interval '10 minutes' WHERE ref=$1`, [o.offer_id]);
  await pool.query(`UPDATE offers SET expires_at = now() - interval '1 ms' WHERE id=$1`, [o.offer_id]);
  assert.equal((await accept(a.riders[0]!, o.offer_id)).body.error.code, 'OFFER_EXPIRED');
  await pool.query('UPDATE jobs SET run_at = now() WHERE ref=$1', [o.offer_id]);
});

test('RACE: 20 parallel accepts of one offer assign the order once', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 2 });
  await ping(a.riders[0]!, at);
  const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
  const o = await until('offer', async () => (await offers(a.riders[0]!))[0]);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => accept(a.riders[i % 2]!, o.offer_id)));
  results.forEach((r, i) => assert.equal(r.status, i % 2 ? 403 : 200));
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM order_events WHERE order_id=$1 AND type='RIDER_ASSIGNED'`, [id]);
  assert.equal(rows[0].n, 1);
  await assertInvariants();
});

test('RACE: 12 orders ready at once never push 2 riders over capacity', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 2, customers: 12, rider_capacity: 2 });
  await Promise.all(a.riders.map((r) => ping(r, at)));
  await Promise.all(a.customers.map((c) => readyOrder(c, a.restaurants[0]!)));
  const accepted = new Set<string>();
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    await Promise.all(a.riders.map(async (r) => {
      await ping(r, at);
      for (const o of await offers(r)) if ((await accept(r, o.offer_id)).status === 200) accepted.add(o.order_id);
      const { body } = await call('GET', `/api/riders/${r.id}`, { token: r.token });
      assert.ok(body.load <= 2);
    }));
    await sleep(50);
  }
  assert.equal(accepted.size, 4); // 2 riders x 2 slots, the other 8 wait
  await assertInvariants();

  // Delivering one order frees a slot, and a waiting order takes it.
  const done = [...accepted][0]!;
  const { rows: [o] } = await pool.query('SELECT rider_id FROM orders WHERE id=$1', [done]);
  const rider = a.riders.find((r) => r.id === o.rider_id)!;
  await setStatus(rider, done, 'PICKED_UP');
  await setStatus(rider, done, 'DELIVERED');
  await until('waiting order offered', async () => (await offers(rider))[0]);
  await assertInvariants();
});

test('RACE: accept and cancel at the same moment leave one consistent result', async () => {
  for (let i = 0; i < 8; i++) {
    const at = newArea();
    const a = await actors(at, { riders: 1 });
    await ping(a.riders[0]!, at);
    const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const o = await until('offer', async () => (await offers(a.riders[0]!))[0]);
    const [acc, can] = await Promise.all([accept(a.riders[0]!, o.offer_id), setStatus(a.restaurants[0]!, id, 'CANCELLED')]);
    assert.equal(can.status, 200);
    assert.ok([200, 409].includes(acc.status));
    const { body } = await call('GET', `/api/riders/${a.riders[0]!.id}`, { token: a.riders[0]!.token });
    assert.equal(body.load, 0);
  }
  await assertInvariants();
});

test('RACE: accept against the timeout job has exactly one winner', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 1, customers: 6, rider_capacity: 6 });
  await ping(a.riders[0]!, at);
  await Promise.all(a.customers.map((c) => readyOrder(c, a.restaurants[0]!)));
  const list = await until('offers', async () => { const l = await offers(a.riders[0]!); return l.length === 6 && l; });
  const { rows: [t] } = await pool.query('SELECT extract(epoch FROM min(expires_at) - now()) * 1000 AS ms FROM offers WHERE id = ANY($1)', [list.map((o) => o.offer_id)]);
  await sleep(Math.max(0, Number(t.ms) - 15));
  const results = await Promise.all(list.map(async (o, i) => { await sleep(i * 8); return accept(a.riders[0]!, o.offer_id); }));
  for (const r of results) assert.ok(r.status === 200 || r.body.error.code === 'OFFER_EXPIRED');
  await sleep(300);
  await assertInvariants();
});

test('a rider who stops pinging goes offline and gets no offers', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 1 });
  const r = a.riders[0]!;
  await ping(r, at);
  assert.equal((await call('GET', `/api/riders/${r.id}`, { token: r.token })).body.online, true);
  await sleep(6300);
  assert.equal((await call('GET', `/api/riders/${r.id}`, { token: r.token })).body.online, false);
  await readyOrder(a.customers[0]!, a.restaurants[0]!);
  await sleep(1200);
  assert.equal((await offers(r)).length, 0);
  await ping(r, at); // back online: the waiting order arrives without waiting for its backoff
  await until('offer after coming back', async () => (await offers(r))[0]);
});

test('a rider who disappears after accepting loses the order to another rider', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 2 });
  const [lost, other] = a.riders as [any, any];
  await ping(lost, at);
  const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
  await accept(lost, (await until('offer', async () => (await offers(lost))[0])).offer_id);
  await sleep(6500); // silent, but not yet long enough to lose the order
  await ping(other, at);
  assert.equal((await offers(other)).length, 0);
  const o = await until('offer to the other rider', async () => (await offers(other))[0]);
  assert.equal(o.order_id, id);
  assert.equal((await accept(other, o.offer_id)).body.order.rider_id, other.id);
  assert.equal((await setStatus(lost, id, 'PICKED_UP')).status, 403);
  await assertInvariants();
});

test('BONUS: a second order on the same route goes to the rider already collecting there', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 2 });
  const [first, closer] = a.riders as [any, any];
  await ping(first, north(at, 900));
  const drop = north(at, 2000);
  await readyOrder(a.customers[0]!, a.restaurants[0]!, { drop });
  const o1 = await until('offer', async () => (await offers(first))[0]);
  await accept(first, o1.offer_id);
  await ping(closer, at);
  const id2 = await readyOrder(a.customers[0]!, a.restaurants[0]!, { drop: north(drop, 300) });
  const o2 = await until('batched offer', async () => (await offers(first))[0]);
  assert.equal(o2.order_id, id2);
  assert.equal(o2.reason, 'BATCH');
});

test('BONUS: in a surge the search radius grows', async () => {
  const at = newArea();
  const a = await actors(at, { riders: 1, customers: 6 });
  await ping(a.riders[0]!, north(at, 6500)); // outside the normal 5 km, inside the surge 8 km
  await readyOrder(a.customers[0]!, a.restaurants[0]!);
  await sleep(1200);
  assert.equal((await offers(a.riders[0]!)).length, 0);
  await Promise.all(a.customers.slice(1).map((c) => readyOrder(c, a.restaurants[0]!)));
  await until('surge offer', async () => (await offers(a.riders[0]!))[0]);
});

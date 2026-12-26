import { answerOffer, createActors, getOffers, h, moveTowards, near, pay, ping, placeOrder, setStatus, sleep } from './api.js';
import { fit, mark } from './map.js';

const RIDERS = 12, ORDERS = 24, CAPACITY = 2;

/** 24 orders become ready together. Riders accept whatever they are offered, and we count what the server allowed. */
export async function runRush() {
  const box = document.getElementById('rush-stats');
  const result = document.getElementById('rush-result');
  box.hidden = false;
  result.textContent = 'Placing and paying for the orders…';

  const centre = near({ lat: 12.9716, lng: 77.6 }, 9000);
  const a = await createActors({ riders: RIDERS, restaurants: 3, customers: ORDERS, near: centre, rider_capacity: CAPACITY });
  const restaurants = a.restaurants.map((r) => ({ ...r, at: { lat: r.lat, lng: r.lng } }));
  const riders = a.riders.map((r, i) => ({ ...r, number: i + 1, at: near(centre, 1800), carrying: [] }));
  const takenBy = new Map(); // order -> riders whose accept succeeded
  let ready = 0, delivered = 0, mostCarried = 0, running = true;

  const draw = () => {
    const twice = [...takenBy.values()].filter((l) => l.length > 1).length;
    const rows = [['Orders ready', ready], ['Assigned', takenBy.size], ['Delivered', delivered], ['Given to two riders', twice], ['Most carried by one rider', mostCarried]];
    box.replaceChildren(...rows.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, String(v)))));
    return twice;
  };
  restaurants.forEach((r) => mark(r.id, 'restaurant', r.at));
  riders.forEach((r) => mark(r.id, 'rider', r.at, { label: r.number }));
  fit([centre, ...riders.map((r) => r.at)]);
  await Promise.all(riders.map(ping));

  async function drive(r) {
    for (let tick = 0; running; tick++) {
      const job = r.carrying[0];
      if (job) {
        const target = job.picked ? job.drop : job.pickup;
        r.at = moveTowards(r.at, target, 150);
        if (r.at.lat === target.lat && r.at.lng === target.lng) {
          if (!job.picked) {
            await setStatus(r, job.id, 'PICKED_UP');
            job.picked = true;
          } else {
            await setStatus(r, job.id, 'DELIVERED');
            r.carrying.shift();
            delivered++;
          }
        }
      }
      if (tick % 3 === 0) await ping(r);
      if (r.carrying.length < CAPACITY) {
        for (const o of await getOffers(r)) {
          const res = await answerOffer(r, o.offer_id, 'accept').catch(() => null);
          if (!res) continue;
          takenBy.set(o.order_id, [...(takenBy.get(o.order_id) ?? []), r.id]);
          r.carrying.push({ id: o.order_id, pickup: { lat: o.restaurant_lat, lng: o.restaurant_lng }, drop: res.order.drop });
          mostCarried = Math.max(mostCarried, r.carrying.length);
        }
      }
      mark(r.id, 'rider', r.at, { label: r.number, busy: r.carrying.length > 0 });
      draw();
      await sleep(1000);
    }
  }

  const orders = await Promise.all(a.customers.map(async (c, i) => {
    const restaurant = restaurants[i % restaurants.length];
    const o = await placeOrder(c, { restaurant_id: restaurant.id, items: [{ name: 'Thali', qty: 1, price: 180 }], drop: near(centre, 1500) });
    await pay(c, o.id);
    await setStatus(restaurant, o.id, 'ACCEPTED');
    return { id: o.id, restaurant };
  }));
  result.textContent = 'All kitchens are ready at the same moment. Riders are being assigned…';
  await Promise.all(orders.map(async (o) => { await setStatus(o.restaurant, o.id, 'READY'); ready++; draw(); }));

  const driving = riders.map((r) => drive(r).catch(() => {}));
  const end = Date.now() + 180_000;
  while (delivered < ORDERS && Date.now() < end) await sleep(300);
  running = false;
  await Promise.all(driving);
  const twice = draw();
  result.textContent = delivered === ORDERS && !twice && mostCarried <= CAPACITY
    ? `All ${ORDERS} orders were delivered. None went to two riders, and no rider carried more than ${CAPACITY}.`
    : `${delivered} of ${ORDERS} orders were delivered in 3 minutes.`;
}

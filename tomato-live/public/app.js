import { answerOffer, api, createActors, getOffers, h, moveTowards, near, pay, ping, placeOrder, setStatus, sleep } from './api.js';
import { clearMap, drawRoute, fit, mark, onMapClick } from './map.js';
import { runRush } from './rush.js';
import './ops.js';

const MENU = [{ name: 'Masala dosa', price: 90 }, { name: 'Paneer tikka roll', price: 140 }, { name: 'Filter coffee', price: 40 }];
const OFFER_SECONDS = 30;
const STAGES = [['Order placed', 'placed_at'], ['Paid', 'paid_at'], ['Restaurant accepted', 'accepted_at'], ['Food ready', 'ready_at'], ['Rider assigned', 'assigned_at'], ['Picked up', 'picked_up_at'], ['Delivered', 'delivered_at']];
const $ = (id) => document.getElementById(id);

/** Everything on screen is drawn from this object. */
const s = { customer: null, restaurant: null, riders: [], drop: null, qty: [1, 1, 0], order: null, live: null, offer: null, auto: false, busy: false, rush: false };
let stream = null;

const finished = () => ['DELIVERED', 'CANCELLED'].includes(s.order?.status);
const activeRider = () => s.riders.find((r) => r.id === s.order?.rider_id);

function notice(text) {
  $('notice').textContent = text ?? '';
  $('notice').hidden = !text;
}

/** Runs one user action at a time and shows the API's message if it is refused. */
async function act(fn) {
  if (s.busy) return;
  s.busy = true;
  notice(null);
  render();
  try { await fn(); } catch (e) { s.auto = false; notice(e.message); }
  s.busy = false;
  render();
}

// ---------- set-up ----------

async function setUp() {
  // A random spot in the city keeps two visitors from sharing riders.
  const centre = near({ lat: 12.9716, lng: 77.6 }, 9000);
  const a = await createActors({ riders: 5, restaurants: 1, customers: 1, near: centre, rider_capacity: 2 });
  s.customer = a.customers[0];
  s.restaurant = { ...a.restaurants[0], at: { lat: a.restaurants[0].lat, lng: a.restaurants[0].lng } };
  s.riders = a.riders.map((r, i) => ({ ...r, number: i + 1, at: near(centre, 1600) }));
  s.drop = near(centre, 1800);
  await Promise.all(s.riders.map(ping));
  drawMap(true);
}

function drawMap(refit = false) {
  if (s.rush || !s.restaurant) return;
  mark('restaurant', 'restaurant', s.restaurant.at, { title: 'Restaurant' });
  mark('drop', 'drop', s.drop, { title: 'Customer' });
  for (const r of s.riders) mark(r.id, 'rider', r.at, { label: r.number, title: `Rider ${r.number}`, busy: !finished() && r.id === s.order?.rider_id });
  const r = finished() ? null : activeRider();
  drawRoute(r ? (s.order.status === 'PICKED_UP' ? [r.at, s.drop] : [r.at, s.restaurant.at, s.drop]) : null);
  if (refit) fit([s.restaurant.at, s.drop, ...s.riders.map((x) => x.at)]);
}

/** The browser plays the riders' phones: idle riders ping every 5 s, the active one drives and pings every second. */
async function ridersLoop() {
  for (let tick = 0; ; tick++) {
    await sleep(1000);
    if (s.rush || !s.riders.length) continue;
    const active = finished() ? null : activeRider();
    if (active) {
      const target = s.order.status === 'PICKED_UP' ? s.drop : s.restaurant.at;
      active.at = moveTowards(active.at, target, 90);
      active.arrived = active.at.lat === target.lat && active.at.lng === target.lng;
    }
    const due = s.riders.filter((r) => r === active || tick % 5 === 0);
    await Promise.all(due.map((r) => ping(r).catch(() => {})));
    drawMap();
    if (active) renderRider();
  }
}

/** While the order waits for a rider, look for the open offer. */
async function offersLoop() {
  for (;;) {
    await sleep(700);
    if (s.rush || s.order?.status !== 'READY' || s.order.rider_id) { s.offer = null; continue; }
    const lists = await Promise.all(s.riders.map((r) => getOffers(r).then((l) => ({ r, o: l.find((x) => x.order_id === s.order?.id) })).catch(() => ({}))));
    const hit = lists.find((x) => x.o);
    const next = hit ? { ...hit.o, rider: hit.r } : null;
    if (next?.offer_id !== s.offer?.offer_id) { s.offer = next; renderRider(); }
  }
}

// ---------- the order ----------

/** The server pushes status, rider position and ETA. The full order is read again only when the status event says so. */
function track(id) {
  stream?.close();
  stream = new EventSource(`/api/orders/${id}/track?token=${encodeURIComponent(s.customer.token)}`);
  const onEvent = (e) => { s.live = JSON.parse(e.data); renderEta(); };
  stream.addEventListener('location', onEvent);
  stream.addEventListener('eta', onEvent);
  stream.addEventListener('status', async (e) => {
    onEvent(e);
    if (['DELIVERED', 'CANCELLED'].includes(s.live.status)) stream.close(); // or the browser would reconnect
    const order = await api('GET', `/api/orders/${id}`, { token: s.customer.token }).catch(() => null);
    if (order && s.order?.id === id) { s.order = order; drawMap(); render(); }
  });
}

const actions = {
  place: async () => {
    const items = MENU.map((m, i) => ({ ...m, qty: s.qty[i] })).filter((m) => m.qty);
    s.order = await placeOrder(s.customer, { restaurant_id: s.restaurant.id, items, drop: s.drop });
    $('answer').replaceChildren();
    track(s.order.id);
  },
  pay: async () => { s.order = await pay(s.customer, s.order.id); },
  status: (who, status) => async () => { s.order = await setStatus(who, s.order.id, status); },
  answer: (answer) => async () => {
    const { rider, offer_id } = s.offer;
    s.offer = null;
    const r = await answerOffer(rider, offer_id, answer);
    if (r.order) s.order = r.order;
  },
  again: async () => { s.order = null; s.live = null; s.offer = null; s.riders.forEach((r) => { r.arrived = false; }); drawMap(true); },
};

/** The next step a person would take, or null while waiting. Used by "Play a full order for me". */
function nextStep() {
  const o = s.order;
  if (!o) return actions.place;
  if (o.status === 'PLACED') return o.payment_status === 'PENDING' ? actions.pay : actions.status(s.restaurant, 'ACCEPTED');
  if (o.status === 'ACCEPTED') return actions.status(s.restaurant, 'READY');
  if (o.status === 'READY' && !o.rider_id) return s.offer ? actions.answer('accept') : null;
  if (o.status === 'READY') return activeRider()?.arrived ? actions.status(activeRider(), 'PICKED_UP') : null;
  if (o.status === 'PICKED_UP') return activeRider()?.arrived ? actions.status(activeRider(), 'DELIVERED') : null;
  return null;
}

async function autoplay() {
  s.auto = true;
  if (finished()) await act(actions.again);
  while (s.auto && !finished()) {
    const step = nextStep();
    if (step) {
      const rider = activeRider();
      await act(step);
      if (rider) rider.arrived = false;
    }
    await sleep(step ? 1300 : 300);
  }
  s.auto = false;
  render();
}

// ---------- drawing ----------

const button = (text, fn, cls = '') => h('button', { type: 'button', className: `btn ${cls}`, disabled: s.busy, onclick: () => act(fn) }, text);
const p = (text, className = '') => h('p', { className }, text);
const rupees = (n) => `₹${n}`;

function fill(id, ...children) {
  const box = $(id);
  const hadFocus = box.contains(document.activeElement);
  box.replaceChildren(...children.flat().filter(Boolean));
  if (hadFocus) box.querySelector('button:not(:disabled)')?.focus();
}

function renderCustomer() {
  const o = s.order;
  $('ask').hidden = !o;
  if (!o) {
    const total = MENU.reduce((n, m, i) => n + m.price * s.qty[i], 0);
    const change = (i, d) => () => { s.qty[i] = Math.max(0, Math.min(9, s.qty[i] + d)); renderCustomer(); };
    fill('customer',
      h('ul', { className: 'menu' }, MENU.map((m, i) => h('li', {}, m.name, h('span', {}, rupees(m.price)), h('span', {},
        h('button', { type: 'button', onclick: change(i, -1), ariaLabel: `One ${m.name} fewer` }, '−'),
        h('output', {}, String(s.qty[i])),
        h('button', { type: 'button', onclick: change(i, 1), ariaLabel: `One more ${m.name}` }, '+'))))),
      h('div', { className: 'total' }, h('span', {}, 'Total'), h('span', {}, rupees(total))),
      p('Click the map to change the delivery address.', 'muted'),
      h('button', { type: 'button', className: 'btn btn-main', disabled: !total || s.busy || !s.customer || s.rush, onclick: () => act(actions.place) }, 'Place order'));
    return;
  }
  fill('customer',
    h('ol', { className: 'stages' }, STAGES.map(([label, key]) => h('li', { className: o[key] ? 'done' : '' }, h('span', {}, label),
      o[key] && h('time', {}, new Date(o[key]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }))))),
    o.status === 'CANCELLED' && p(o.payment_status === 'REFUND_DUE' ? 'Order cancelled. A refund is due.' : 'Order cancelled.', 'big'),
    h('div', { className: 'row' },
      o.status === 'PLACED' && o.payment_status === 'PENDING' && button(`Pay ${rupees(o.total)}`, actions.pay, 'btn-main'),
      ['PLACED', 'ACCEPTED'].includes(o.status) && button('Cancel order', actions.status(s.customer, 'CANCELLED')),
      finished() && button('Order again', actions.again, 'btn-main')));
}

function renderRestaurant() {
  const o = s.order;
  const items = o && h('p', { className: 'big' }, o.items.map((i) => `${i.qty} × ${i.name}`).join(', '));
  const text = !o ? 'New orders appear here.'
    : o.status === 'PLACED' ? (o.payment_status === 'PAID' ? 'Paid. Accept it to start cooking.' : 'Waiting for the payment. The server refuses to accept unpaid orders.')
    : o.status === 'ACCEPTED' ? 'Cooking. Mark it ready to call a rider.'
    : o.status === 'READY' ? (o.rider_id ? `Ready. Rider ${activeRider()?.number ?? ''} is coming to collect it.` : 'Ready. Looking for the nearest free rider.')
    : o.status === 'CANCELLED' ? 'This order was cancelled.' : 'Handed over to the rider.';
  fill('restaurant', items, p(text, o ? '' : 'muted'), o && h('div', { className: 'row' },
    o.status === 'PLACED' && o.payment_status === 'PAID' && button('Accept order', actions.status(s.restaurant, 'ACCEPTED'), 'btn-main'),
    o.status === 'ACCEPTED' && button('Food is ready', actions.status(s.restaurant, 'READY'), 'btn-main'),
    ['PLACED', 'ACCEPTED', 'READY'].includes(o.status) && button('Cancel order', actions.status(s.restaurant, 'CANCELLED'))));
}

const secondsLeft = () => Math.max(0, Math.ceil((Date.parse(s.offer.expires_at) - Date.now()) / 1000));

function renderRider() {
  const o = s.order, r = activeRider();
  if (s.offer && !o?.rider_id) {
    fill('rider', p(`Rider ${s.offer.rider.number} has an offer`, 'big'),
      p(`Pick-up is ${s.offer.distance_m} m away. Nearest free rider who has not passed on it.`),
      h('p', { id: 'left' }), h('div', { className: 'countdown' }, h('i', { id: 'bar' })),
      h('div', { className: 'row' }, button('Accept', actions.answer('accept'), 'btn-main'), button('Decline', actions.answer('decline'))),
      p('Do nothing and it moves to the next rider.', 'muted'));
    tickCountdown();
  } else if (r && o.status === 'READY') {
    fill('rider', p(`Rider ${r.number} is driving to the restaurant`, 'big'), p(r.arrived ? 'At the restaurant.' : 'On the way. Riders drive faster here than in real life.'), button('Picked up', actions.status(r, 'PICKED_UP'), 'btn-main'));
  } else if (r && o.status === 'PICKED_UP') {
    fill('rider', p(`Rider ${r.number} is driving to the customer`, 'big'), p(r.arrived ? 'At the door.' : 'The customer sees every move on the map.'), button('Delivered', actions.status(r, 'DELIVERED'), 'btn-main'));
  } else if (r && o.status === 'DELIVERED') fill('rider', p(`Rider ${r.number} delivered the order`, 'big'), p('Free for the next one.'));
  else if (o?.status === 'READY') fill('rider', p('Finding the nearest free rider…', 'big'));
  else fill('rider', p(s.riders.length ? `${s.riders.length} riders are online near the restaurant.` : 'Bringing riders online…'), p('An offer appears here when the food is ready.', 'muted'));
}

function tickCountdown() {
  if (!s.offer || !$('left')) return;
  $('left').textContent = `${secondsLeft()} seconds to accept`;
  $('bar').style.width = `${(secondsLeft() / OFFER_SECONDS) * 100}%`;
}

function renderEta() {
  const o = s.order, live = s.live;
  if (s.rush) return $('eta').replaceChildren(h('strong', {}, 'Rush hour'), '12 riders, 24 orders');
  if (!o) return $('eta').replaceChildren(h('strong', {}, s.customer ? 'Ready to order' : 'Setting up'), s.customer ? 'Pick your food on the white ticket.' : 'Bringing riders online.');
  const where = { PLACED: 'Waiting for the restaurant', ACCEPTED: 'Your food is being cooked', READY: o.rider_id ? 'A rider is on the way to the restaurant' : 'Looking for a rider', PICKED_UP: 'Your food is on its way', DELIVERED: 'Enjoy your food', CANCELLED: 'Nothing more will happen to this order' }[o.status];
  const head = o.status === 'DELIVERED' ? 'Delivered' : o.status === 'CANCELLED' ? 'Cancelled' : live?.eta_seconds == null ? '…'
    : live.eta_seconds < 120 ? `${live.eta_seconds} sec` : `${live.eta_minutes} min`;
  $('eta').replaceChildren(h('strong', {}, head), where);
}

function render() {
  renderCustomer(); renderRestaurant(); renderRider(); renderEta();
  $('autoplay').textContent = s.auto ? 'Stop playing' : 'Play a full order for me';
  $('autoplay').disabled = !s.customer || s.rush;
  $('rush').disabled = s.rush || !s.customer || (Boolean(s.order) && !finished());
}

// ---------- events ----------

$('autoplay').onclick = () => { if (s.auto) { s.auto = false; render(); } else autoplay(); };

$('rush').onclick = async () => {
  s.rush = true; notice(null); clearMap(); render();
  try { await runRush(); } catch (e) { notice(e.message); }
  s.rush = false; clearMap(); drawMap(true); render();
};

onMapClick((at) => { if (!s.order && !s.rush && s.customer) { s.drop = at; drawMap(); } });

$('ask').onsubmit = async (e) => {
  e.preventDefault();
  const question = $('question').value.trim() || 'Where is my order?';
  $('answer').replaceChildren(p('Checking the order…', 'muted'));
  try {
    const r = await api('POST', '/api/support/ask', { token: s.customer.token, body: { question, order_id: s.order.id } });
    const looked = r.tool_calls.map((t) => (t.tool === 'get_delay_report' ? 'delay report' : 'order status'));
    $('answer').replaceChildren(p(r.answer), p(`Checked: ${[...new Set(looked)].join(', ')}. Written by ${r.source === 'model' ? 'the AI model' : 'a template'}.`, 'muted'));
  } catch (err) { $('answer').replaceChildren(p(err.message)); }
};
document.querySelectorAll('[data-ask]').forEach((b) => { b.onclick = () => { $('question').value = b.dataset.ask; $('ask').requestSubmit(); }; });

render();
setInterval(tickCountdown, 250);
setUp().then(() => { ridersLoop(); offersLoop(); })
  .catch((e) => notice(e.status === 404 ? 'The demo needs EVAL_HOOKS_ENABLED=true on the server.' : `The demo could not start: ${e.message}`))
  .finally(render);

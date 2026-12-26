import { api, h, sleep } from './api.js';

const $ = (id) => document.getElementById(id);
const words = (code) => { const t = code.toLowerCase().replaceAll('_', ' '); return t[0].toUpperCase() + t.slice(1); };

async function draw(token) {
  const [o, d] = await Promise.all([api('GET', '/api/ops/overview', { token }), api('GET', '/api/ops/delays', { token })]);
  const stats = [['Riders online', o.riders_online], ['Waiting for a rider', o.waiting_for_rider], ['Open offers', o.offers_pending], ['Jobs queued', o.jobs_queued], ['Delivered', o.orders.DELIVERED ?? 0], ['Late today', d.late]];
  const rows = d.orders.slice(0, 8).map((x) => h('tr', {}, h('td', {}, x.order_id.slice(0, 12)), h('td', {}, words(x.status)), h('td', {}, `${x.late_by_minutes} min`), h('td', {}, words(x.reason))));
  $('ops').replaceChildren(
    h('dl', { className: 'stats' }, stats.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, String(v))))),
    rows.length
      ? h('div', { className: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Order', 'Status', 'Late by', 'Reason'].map((t) => h('th', {}, t)))), h('tbody', {}, rows)))
      : h('p', {}, 'No order is late in the last 24 hours.'));
}

$('ops-login').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { token } = await api('POST', '/api/auth/login', { body: { email: $('ops-email').value, password: $('ops-password').value } });
    await draw(token);
    $('ops-login').hidden = true;
    for (;;) {
      await sleep(5000);
      if (!document.hidden) await draw(token); // a background tab must not keep the database awake
    }
  } catch (err) { $('ops-login').hidden = false; $('ops').replaceChildren(h('p', { role: 'alert' }, err.message)); }
};

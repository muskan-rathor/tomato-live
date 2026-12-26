/** Small client for the public API. Throws an Error carrying the API's own message and code. */
export async function api(method, path, { token, body, headers } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error?.message ?? `Request failed (${res.status})`), { code: json.error?.code, status: res.status });
  return json;
}

export const setStatus = (who, orderId, status) => api('POST', `/api/orders/${orderId}/status`, { token: who.token, body: { status } });
export const ping = (rider) => api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: rider.at });
export const getOffers = async (rider) => (await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).offers;
export const answerOffer = (rider, offerId, answer) => api('POST', `/api/riders/${rider.id}/offers/${offerId}/${answer}`, { token: rider.token });
export const placeOrder = (customer, body) => api('POST', '/api/orders', { token: customer.token, body, headers: { 'Idempotency-Key': crypto.randomUUID() } });
export const pay = (customer, orderId) => api('POST', `/api/orders/${orderId}/pay`, { token: customer.token });
export const createActors = (body) => api('POST', '/api/eval/actors', { body });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Builds an element. Text is always set as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const M = 111_320; // metres per degree of latitude
export const near = (c, metres) => {
  const r = metres * Math.sqrt(Math.random()), t = Math.random() * 2 * Math.PI;
  return { lat: c.lat + (r * Math.cos(t)) / M, lng: c.lng + (r * Math.sin(t)) / (M * Math.cos((c.lat * Math.PI) / 180)) };
};
/** Moves a point towards a target by at most `metres`. */
export function moveTowards(from, to, metres) {
  const k = Math.cos((from.lat * Math.PI) / 180);
  const dist = Math.hypot((to.lat - from.lat) * M, (to.lng - from.lng) * M * k);
  const f = dist <= metres ? 1 : metres / dist;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

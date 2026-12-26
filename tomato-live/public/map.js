/* global L */
const map = L.map('map', { zoomControl: false, scrollWheelZoom: false }).setView([12.9716, 77.5946], 14);
map.attributionControl.setPrefix(false);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);

const markers = new Map();
let route = null;

/** Adds a marker or moves it. kind: restaurant, drop or rider. */
export function mark(id, kind, at, { label = '', busy = false, title = '' } = {}) {
  const size = kind === 'rider' ? (busy ? 28 : 24) : 24;
  const icon = () => L.divIcon({ className: kind === 'rider' ? 'moves' : '', iconSize: [size, size], html: `<i class="mk mk-${kind}${busy ? ' busy' : ''}">${Number(label) || ''}</i>` });
  const m = markers.get(id);
  if (!m) { markers.set(id, Object.assign(L.marker([at.lat, at.lng], { icon: icon(), title, keyboard: false, zIndexOffset: kind === 'rider' ? 500 : 0 }).addTo(map), { busy })); return; }
  if (m.busy !== busy) { m.setIcon(icon()); m.busy = busy; }
  m.setLatLng([at.lat, at.lng]);
}

export function clearMap() {
  markers.forEach((m) => m.remove());
  markers.clear();
  drawRoute(null);
}

export function drawRoute(points) {
  route?.remove();
  route = points && L.polyline(points.map((p) => [p.lat, p.lng]), { color: '#d3222f', weight: 4, dashArray: '2 9' }).addTo(map);
}

/** Leaves room for the ETA card and the ticket rail. */
export function fit(points) {
  const wide = window.innerWidth > 900;
  map.fitBounds(points.map((p) => [p.lat, p.lng]), { paddingTopLeft: wide ? [330, 50] : [30, 60], paddingBottomRight: wide ? [60, 60] : [30, 120], animate: false });
}

export const onMapClick = (fn) => map.on('click', (e) => fn({ lat: e.latlng.lat, lng: e.latlng.lng }));

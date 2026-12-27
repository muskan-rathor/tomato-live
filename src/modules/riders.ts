import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../lib/db.js';
import { forbidden, notFound, parse } from '../lib/errors.js';
import { byUser, rateLimit } from '../lib/rateLimit.js';
import { auth } from './auth.js';
import { offerRoutes } from './dispatch.js';
import { nearbyRiders, recordPing, riderPosition } from './locations.js';
import { pointBody } from './orders.js';
import { pokeWaitingOrders } from './queue.js';

export const riderRoutes = Router();

riderRoutes.post('/:id/location', auth('rider'), rateLimit('ping', 300, byUser), async (req, res) => {
  if (req.user!.id !== req.params.id) throw forbidden('You can only report your own location');
  const cameOnline = await recordPing(req.user!.id, parse(pointBody, req.body));
  if (cameOnline) pokeWaitingOrders(5).catch((e) => console.warn('poke failed:', e.message));
  res.json({ ok: true, online: true });
});

const nearbyQuery = z.object({
  lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(50).default(5),
});
riderRoutes.get('/nearby', auth('admin', 'restaurant'), async (req, res) => {
  const q = parse(nearbyQuery, req.query);
  const riders = await nearbyRiders(q, q.radius_km, 50);
  res.json({ riders: riders.map((r) => ({ id: r.id, distance_m: r.distance })) });
});

riderRoutes.use('/:id/offers', offerRoutes);

riderRoutes.get('/:id', auth('rider', 'admin'), async (req, res) => {
  const id = String(req.params.id);
  if (req.user!.role === 'rider' && req.user!.id !== id) throw forbidden();
  const { rows: [r] } = await pool.query('SELECT id, capacity, load FROM riders WHERE id=$1', [id]);
  if (!r) throw notFound('Rider');
  res.json({ ...r, ...(await riderPosition(id)) });
});

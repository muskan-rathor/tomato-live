import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { withTx } from '../lib/db.js';
import { notFound, parse } from '../lib/errors.js';
import { byIp, rateLimit } from '../lib/rateLimit.js';
import { jitter, newId, type Point } from '../lib/util.js';
import { signToken, type Role } from './auth.js';
import { pointBody } from './orders.js';

const count = z.number().int().min(0).max(1000).default(0);
const body = z.object({
  riders: count, restaurants: count, customers: count,
  near: pointBody.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

/** Test hook. Riders start offline: like any rider, they become available with their first location ping. */
export const evalRoutes = Router();

evalRoutes.post('/actors', rateLimit('eval', 120, byIp), async (req, res) => {
  if (!config.EVAL_HOOKS_ENABLED) throw notFound('Route');
  const b = parse(body, req.body);

  const make = (role: Role, n: number, at: () => Point | null) =>
    Array.from({ length: n }, (_, i) => ({ id: newId(role), role, name: role === 'restaurant' ? `Tomato Kitchen ${i + 1}` : `Test ${role} ${i + 1}`, at: at() }));
  const riders = make('rider', b.riders, () => null);
  const restaurants = make('restaurant', b.restaurants, () => jitter(b.near, 200));
  const customers = make('customer', b.customers, () => jitter(b.near, 2500)); // default delivery address
  const all = [...riders, ...restaurants, ...customers];

  await withTx(async (tx) => {
    await tx.query(
      `INSERT INTO users (id, role, name, lat, lng)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::float8[], $5::float8[])`,
      [all.map((u) => u.id), all.map((u) => u.role), all.map((u) => u.name), all.map((u) => u.at?.lat ?? null), all.map((u) => u.at?.lng ?? null)]);
    await tx.query('INSERT INTO riders (id, capacity) SELECT id, $2 FROM unnest($1::text[]) AS id', [riders.map((r) => r.id), b.rider_capacity]);
  });

  const out = (u: (typeof all)[number]) => ({ id: u.id, token: signToken(u), ...(u.at ?? {}) });
  res.status(201).json({
    riders: riders.map((r) => ({ id: r.id, token: signToken(r), capacity: b.rider_capacity })),
    restaurants: restaurants.map(out), customers: customers.map(out),
  });
});

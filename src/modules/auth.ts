import { Router, type RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, withTx } from '../lib/db.js';
import { conflict, forbidden, parse, unauthorized } from '../lib/errors.js';
import { byIp, rateLimit } from '../lib/rateLimit.js';
import { newId } from '../lib/util.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface User { id: string; role: Role }
declare global { namespace Express { interface Request { user?: User } } }

const scryptAsync = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;

async function hashPassword(pw: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scryptAsync(pw, salt, 32)).toString('hex')}`;
}
async function checkPassword(pw: string, stored: string) {
  const [salt = '', hash = ''] = stored.split(':');
  return timingSafeEqual(await scryptAsync(pw, salt, 32), Buffer.from(hash, 'hex'));
}

export const signToken = (u: User) =>
  jwt.sign({ role: u.role }, config.JWT_SECRET, { subject: u.id, expiresIn: '24h', algorithm: 'HS256' });

export function verifyToken(token: string): User {
  try {
    const p = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    return { id: p.sub!, role: p.role };
  } catch {
    throw unauthorized();
  }
}

/** Requires a valid bearer token and, when roles are given, one of those roles. No database read. */
export const auth = (...roles: Role[]): RequestHandler => (req, _res, next) => {
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) throw unauthorized();
  req.user = verifyToken(header.slice(7));
  if (roles.length && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  next();
};

interface NewUser {
  role: Role; name: string; email: string; password: string; lat?: number; lng?: number; capacity?: number;
}

async function createUser(u: NewUser): Promise<User> {
  const hash = await hashPassword(u.password);
  return withTx(async (tx) => {
    const id = newId(u.role);
    const r = await tx.query(
      `INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (email) DO NOTHING`,
      [id, u.role, u.name, u.email.toLowerCase(), hash, u.lat ?? null, u.lng ?? null],
    );
    if (r.rowCount === 0) throw conflict('EMAIL_TAKEN', 'That email is already registered');
    if (u.role === 'rider') await tx.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, u.capacity ?? 2]);
    return { id, role: u.role };
  });
}

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

const registerBody = z.object({
  role: z.enum(['customer', 'restaurant', 'rider']), // admins are never self-registered
  name: z.string().trim().min(1).max(100),
  email: z.email(),
  password: z.string().min(8).max(200),
  lat: lat.optional(), lng: lng.optional(),
  capacity: z.number().int().min(1).max(10).optional(),
}).refine((b) => b.role !== 'restaurant' || (b.lat !== undefined && b.lng !== undefined), {
  message: 'Restaurants need lat and lng', path: ['lat'],
});
const loginBody = z.object({ email: z.string().min(1), password: z.string().min(1) });

export const authRoutes = Router();
const limit = rateLimit('auth', 30, byIp);

authRoutes.post('/register', limit, async (req, res) => {
  const user = await createUser(parse(registerBody, req.body));
  res.status(201).json({ ...user, token: signToken(user) });
});

authRoutes.post('/login', limit, async (req, res) => {
  const b = parse(loginBody, req.body);
  const { rows: [u] } = await pool.query('SELECT id, role, password_hash FROM users WHERE email=$1', [b.email.toLowerCase()]);
  if (!u?.password_hash || !(await checkPassword(b.password, u.password_hash))) throw unauthorized('Wrong email or password');
  res.json({ id: u.id, role: u.role, token: signToken(u) });
});

/** One login per role for reviewers. Created only when DEMO_PASSWORD is set. */
export async function seedDemoUsers() {
  if (!config.DEMO_PASSWORD) return;
  const at = { lat: 12.9716, lng: 77.5946 };
  for (const role of ['customer', 'restaurant', 'rider', 'admin'] as const) {
    const email = `${role}@tomato.test`;
    const { rowCount } = await pool.query('SELECT 1 FROM users WHERE email=$1', [email]);
    if (!rowCount) {
      await createUser({ role, name: `Demo ${role}`, email, password: config.DEMO_PASSWORD, ...at }).catch((e) => {
        if (e.code !== 'EMAIL_TAKEN') throw e; // another instance seeded it first
      });
    }
  }
}

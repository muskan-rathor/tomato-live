import type { Role } from './auth.js';
import { AppError, conflict } from '../lib/errors.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/** from -> to -> roles that may do it. Anything missing here is illegal. */
const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] }, // food is cooked: customers can no longer cancel
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export const isFinal = (s: Status) => s === 'DELIVERED' || s === 'CANCELLED';

export function assertTransition(
  order: { status: Status; payment_status: string; rider_id: string | null }, to: Status, role: Role,
) {
  const next = TRANSITIONS[order.status];
  const roles = next[to];
  if (!roles) {
    throw conflict('ILLEGAL_TRANSITION', `Order cannot go from ${order.status} to ${to}`, { from: order.status, to, allowed: Object.keys(next) });
  }
  if (!roles.includes(role)) throw new AppError(403, 'FORBIDDEN', `A ${role} cannot move an order from ${order.status} to ${to}`);
  if (to === 'ACCEPTED' && order.payment_status !== 'PAID') throw conflict('PAYMENT_REQUIRED', 'Order can be accepted only after payment succeeds');
  if (to === 'PICKED_UP' && !order.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
}

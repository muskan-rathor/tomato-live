import { PLAN, travelSeconds } from './eta.js';
import type { RiderPosition } from './locations.js';
import type { OrderRow } from './orders.js';
import { etaOf } from './orders.js';

export const DELAY_TEXT = {
  PAYMENT_PENDING: 'payment has not been completed yet',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept the order',
  KITCHEN_SLOW: 'the kitchen is taking longer than planned to prepare the food',
  NO_RIDER_AVAILABLE: 'no free rider has been available near the restaurant',
  RIDERS_NOT_ACCEPTING: 'riders who were offered the order did not accept it',
  RIDER_SLOW_TO_RESTAURANT: 'the rider is taking longer than planned to collect the food',
  RIDER_SLOW_TO_CUSTOMER: 'the last leg to the customer is taking longer than planned',
  RIDER_OFFLINE: 'the rider has stopped sending location updates',
} as const;
export type DelayReason = keyof typeof DELAY_TEXT;

const LATE_AFTER_SECONDS = 120;

export interface DelayReport {
  is_late: boolean;
  late_by_minutes: number;
  reason: DelayReason | null;
  explanation: string | null;
  stages: { stage: DelayReason; actual_seconds: number; planned_seconds: number }[];
}

/**
 * Deterministic: compares how long each stage took (or is taking) with the plan behind the promised time.
 * The stage that overran most is the reason. No model is involved, so ops numbers can be reproduced.
 */
export function classifyDelay(o: OrderRow, rider: RiderPosition | null, now = new Date()): DelayReport {
  const end = o.delivered_at ?? o.cancelled_at ?? now;
  const stages: DelayReport['stages'] = [];
  const add = (stage: DelayReason, from: Date | null, to: Date | null, planned: number) => {
    if (from) stages.push({ stage, actual_seconds: Math.round(((to ?? end).getTime() - from.getTime()) / 1000), planned_seconds: Math.round(planned) });
  };
  const restaurant = { lat: o.r_lat, lng: o.r_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };

  add('PAYMENT_PENDING', o.placed_at, o.paid_at, PLAN.accept / 2);
  add('RESTAURANT_SLOW_TO_ACCEPT', o.paid_at, o.accepted_at, PLAN.accept / 2);
  add('KITCHEN_SLOW', o.accepted_at, o.ready_at, PLAN.prep);
  add(o.offers_unanswered > 0 ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE', o.ready_at, o.assigned_at, PLAN.assign);
  add('RIDER_SLOW_TO_RESTAURANT', o.assigned_at, o.picked_up_at, PLAN.toRestaurant + PLAN.handover);
  add('RIDER_SLOW_TO_CUSTOMER', o.picked_up_at, o.delivered_at, travelSeconds(restaurant, drop) + PLAN.handover);

  const eta = etaOf(o, rider);
  const finish = o.delivered_at?.getTime() ?? now.getTime() + (eta ?? 0) * 1000;
  const lateBy = (finish - o.promised_at.getTime()) / 1000;
  const is_late = o.status !== 'CANCELLED' && lateBy > LATE_AFTER_SECONDS;

  let reason: DelayReason | null = null;
  if (is_late) {
    const riderActive = o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP');
    if (riderActive && rider && !rider.online) reason = 'RIDER_OFFLINE';
    else reason = stages.reduce((a, b) => (b.actual_seconds - b.planned_seconds > a.actual_seconds - a.planned_seconds ? b : a)).stage;
  }
  return { is_late, late_by_minutes: is_late ? Math.ceil(lateBy / 60) : 0, reason, explanation: reason && DELAY_TEXT[reason], stages };
}

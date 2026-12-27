import { haversine, type Point } from '../lib/util.js';
import type { Status } from './orderState.js';

/** Planned seconds per stage. The delay classifier compares real durations with the same numbers. */
export const PLAN = { accept: 180, prep: 900, assign: 60, toRestaurant: 300, handover: 60 };

const ROAD_FACTOR = 1.3; // roads are longer than straight lines
const SPEED_MPS = 20_000 / 3600; // 20 km/h average city riding

export const travelSeconds = (a: Point, b: Point) => (haversine(a, b) * ROAD_FACTOR) / SPEED_MPS;

export interface EtaInput {
  status: Status;
  restaurant: Point;
  drop: Point;
  rider: Point | null; // last known position of the assigned rider
  stopBefore?: Point | null; // drop of a batched order that is delivered first
  acceptedAt: Date | null;
  now?: Date;
}

/** Seconds until delivery, or null when the order is finished. */
export function etaSeconds(o: EtaInput): number | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  const route = (...points: Point[]) =>
    points.slice(1).reduce((sum, p, i) => sum + travelSeconds(points[i]!, p) + PLAN.handover, 0);
  const lastLeg = o.stopBefore ? [o.stopBefore, o.drop] : [o.drop];
  const fromRestaurant = route(o.restaurant, ...lastLeg);

  let s: number;
  if (o.status === 'PICKED_UP') s = o.rider ? route(o.rider, ...lastLeg) : fromRestaurant;
  else if (o.rider) s = route(o.rider, o.restaurant, ...lastLeg);
  else {
    s = PLAN.assign + PLAN.toRestaurant + fromRestaurant;
    if (o.status === 'PLACED') s += PLAN.accept + PLAN.prep;
    if (o.status === 'ACCEPTED') {
      const cooking = ((o.now ?? new Date()).getTime() - (o.acceptedAt?.getTime() ?? 0)) / 1000;
      s += Math.max(60, PLAN.prep - cooking);
    }
  }
  return Math.round(s);
}

import type { Request, RequestHandler } from 'express';
import { redis } from './redis.js';
import { AppError } from './errors.js';

/** Fixed one-minute window in Redis, so the limit is shared by every instance. */
export function rateLimit(name: string, perMinute: number, keyOf: (req: Request) => string): RequestHandler {
  return async (req, res, next) => {
    const now = Date.now();
    const window = Math.floor(now / 60_000);
    const resetIn = 60 - Math.floor((now / 1000) % 60);
    const key = `rl:${name}:${keyOf(req)}:${window}`;
    let used = 0;
    try {
      const r = await redis.multi().incr(key).expire(key, 60).exec();
      used = Number(r?.[0]?.[1] ?? 0);
    } catch {
      return next(); // fail open: losing Redis should not also take down the API
    }
    res.setHeader('RateLimit-Limit', perMinute);
    res.setHeader('RateLimit-Remaining', Math.max(0, perMinute - used));
    res.setHeader('RateLimit-Reset', resetIn);
    if (used <= perMinute) return next();
    res.setHeader('Retry-After', resetIn);
    next(new AppError(429, 'RATE_LIMITED', `Limit is ${perMinute} requests per minute, retry in ${resetIn}s`));
  };
}

export const byIp = (req: Request) => req.ip ?? 'unknown';
export const byUser = (req: Request) => req.user!.id;

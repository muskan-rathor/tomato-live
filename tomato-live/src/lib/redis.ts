import { Redis } from 'ioredis';
import { config } from '../config.js';

export const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
const sub = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null }); // a subscribed connection cannot run commands
redis.on('error', (e) => console.warn('redis:', e.message));
sub.on('error', (e) => console.warn('redis sub:', e.message));

type Handler = (msg: string) => void;
const handlers = new Map<string, Set<Handler>>();

sub.on('message', (channel, msg) => handlers.get(channel)?.forEach((h) => h(msg)));

/** One Redis subscription per channel, shared by all local listeners. Returns an unsubscribe function. */
export async function subscribe(channel: string, handler: Handler): Promise<() => void> {
  let set = handlers.get(channel);
  if (!set) handlers.set(channel, (set = new Set()));
  set.add(handler);
  await sub.subscribe(channel);
  return () => {
    set.delete(handler);
    if (set.size === 0 && handlers.get(channel) === set) {
      handlers.delete(channel);
      sub.unsubscribe(channel).catch(() => {});
    }
  };
}

/** Best effort: realtime messages are hints, Postgres holds the truth. */
export function publish(channel: string, payload: unknown = {}) {
  redis.publish(channel, JSON.stringify(payload)).catch((e) => console.warn('publish failed:', e.message));
}

export const closeRedis = () => { redis.disconnect(); sub.disconnect(); };

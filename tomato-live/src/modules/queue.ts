import { pool, type Queryable } from '../lib/db.js';
import { publish, subscribe } from '../lib/redis.js';

export interface Job { key: string; type: 'DISPATCH' | 'OFFER_TIMEOUT' | 'RIDER_CHECK'; ref: string; attempts: number; version: number }
/** Handlers may run twice (at-least-once), so they must check current state. Returning a number retries after that many seconds. */
export type Handler = (job: Job) => Promise<number | void>;

const LEASE = '30 seconds';
const BATCH = 8;
const IDLE_POLL_MS = 30 * 60_000; // only a safety net, see waitForWork

/** Pass the transaction, so the job exists if and only if the change that caused it was committed. */
export async function enqueue(db: Queryable, type: Job['type'], ref: string, runAt: Date | null = null) {
  await db.query(
    `INSERT INTO jobs (key, type, ref, run_at) VALUES ($1, $2, $3, COALESCE($4, now()))
     ON CONFLICT (key) DO UPDATE SET run_at = EXCLUDED.run_at, locked_until = NULL, attempts = 0, version = jobs.version + 1`,
    [`${type}:${ref}`, type, ref, runAt],
  );
}

let localWake = () => {};
/** Call after COMMIT. Wakes this process directly and any others through Redis. */
export function wakeWorkers() {
  localWake();
  publish('jobs:wake');
}

/** A slot opened or a rider came online: retry the longest-waiting orders now instead of after their backoff. */
export async function pokeWaitingOrders(limit: number) {
  const r = await pool.query(
    `UPDATE jobs SET run_at = now() WHERE key IN (
       SELECT j.key FROM jobs j JOIN orders o ON o.id = j.ref
       WHERE j.type = 'DISPATCH' AND j.run_at > now() AND o.status = 'READY' AND o.rider_id IS NULL
       ORDER BY o.ready_at LIMIT $1 FOR UPDATE OF j SKIP LOCKED)`, [limit]);
  if (r.rowCount) wakeWorkers();
}

async function claim(): Promise<Job[]> {
  const { rows } = await pool.query(
    `UPDATE jobs SET locked_until = now() + interval '${LEASE}', attempts = attempts + 1
     WHERE key IN (
       SELECT key FROM jobs WHERE run_at <= now() AND (locked_until IS NULL OR locked_until < now())
       ORDER BY run_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
     RETURNING key, type, ref, attempts, version`);
  return rows;
}

async function runJob(job: Job, handlers: Record<Job['type'], Handler>) {
  let retryIn: number | void;
  try {
    retryIn = await handlers[job.type](job);
  } catch (e) {
    console.error(`job ${job.key} failed (attempt ${job.attempts}):`, e);
    retryIn = Math.min(30, 2 ** job.attempts);
  }
  // The version check keeps a job that was enqueued again while this run was in progress.
  if (retryIn === undefined) await pool.query('DELETE FROM jobs WHERE key=$1 AND version=$2', [job.key, job.version]);
  else {
    await pool.query(
      `UPDATE jobs SET run_at = now() + make_interval(secs => $3), locked_until = NULL WHERE key=$1 AND version=$2`,
      [job.key, job.version, retryIn]);
  }
}

export async function startWorker(handlers: Record<Job['type'], Handler>) {
  let stopped = false;
  let woken = false;
  let wakeSleeper = () => {};
  localWake = () => { woken = true; wakeSleeper(); };
  const unsubscribe = await subscribe('jobs:wake', () => localWake());

  /** Sleeps until the next job is due or someone wakes us. No constant polling, so an idle database can suspend. */
  async function waitForWork() {
    const { rows: [r] } = await pool.query(
      `SELECT extract(epoch FROM min(GREATEST(run_at, COALESCE(locked_until, run_at))) - now()) * 1000 AS ms FROM jobs`);
    const ms = r.ms === null ? IDLE_POLL_MS : Math.min(IDLE_POLL_MS, Math.max(5, Number(r.ms) + 5));
    if (woken || stopped) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      wakeSleeper = () => { clearTimeout(t); resolve(); };
    });
  }

  const loop = (async () => {
    while (!stopped) {
      try {
        woken = false;
        const jobs = await claim();
        if (jobs.length) await Promise.all(jobs.map((j) => runJob(j, handlers)));
        else await waitForWork();
      } catch (e) {
        console.error('worker loop error:', e);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();

  return async () => { stopped = true; localWake(); unsubscribe(); await loop; };
}

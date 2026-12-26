import pg from 'pg';
import { config } from '../config.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 15, idleTimeoutMillis: 30_000 });
// A serverless Postgres drops idle connections when it suspends. Without this listener that would crash the process.
pool.on('error', (e) => console.warn('idle pg client error:', e.message));

export type Tx = pg.PoolClient;
export type Queryable = Pick<pg.Pool, 'query'> | Tx;

const RETRYABLE = new Set(['40P01', '40001']); // deadlock, serialization failure

/** Runs fn in one transaction. Side effects outside Postgres belong after this resolves, i.e. after COMMIT. */
export async function withTx<T>(fn: (tx: Tx) => Promise<T>, attempt = 1): Promise<T> {
  const tx = await pool.connect();
  let broken: Error | undefined;
  try {
    await tx.query('BEGIN');
    const out = await fn(tx);
    await tx.query('COMMIT');
    return out;
  } catch (e: any) {
    await tx.query('ROLLBACK').catch((r) => { broken = r; });
    if (!RETRYABLE.has(e?.code) || attempt >= 4) throw e;
  } finally {
    tx.release(broken);
  }
  return withTx(fn, attempt + 1);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- load = accepted-but-undelivered orders + offers waiting for an answer.
-- The CHECK makes "more than capacity" impossible to commit, whatever the code does.
CREATE TABLE IF NOT EXISTS riders (
  id       text PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL CHECK (capacity > 0),
  load     int NOT NULL DEFAULT 0,
  CONSTRAINT rider_never_over_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              text PRIMARY KEY,
  customer_id     text NOT NULL REFERENCES users(id),
  restaurant_id   text NOT NULL REFERENCES users(id),
  rider_id        text REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_DUE')),
  items           jsonb NOT NULL,
  total_paise     bigint NOT NULL CHECK (total_paise >= 0),
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  promised_at     timestamptz NOT NULL,
  placed_at       timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  dispatch_failed_at timestamptz,
  UNIQUE (customer_id, idempotency_key)
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS search_started_at timestamptz; -- when the current rider search began
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  type text NOT NULL,
  actor text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id           text PRIMARY KEY,
  order_id     text NOT NULL REFERENCES orders(id),
  rider_id     text NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','DECLINED','EXPIRED','REVOKED')),
  reason       text NOT NULL CHECK (reason IN ('NEAREST','BATCH')),
  surge        boolean NOT NULL DEFAULT false,
  distance_m   int NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- At most one live offer per order: the database refuses a second rider.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY, -- the provider's event id, so a replay hits the primary key
  order_id    text NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Durable queue. Living in the same database lets a job commit atomically with the change that caused it.
CREATE TABLE IF NOT EXISTS jobs (
  key          text PRIMARY KEY, -- 'dispatch:<order>' or 'timeout:<offer>', which also de-duplicates
  type         text NOT NULL,
  ref          text NOT NULL,
  run_at       timestamptz NOT NULL,
  locked_until timestamptz,
  attempts     int NOT NULL DEFAULT 0,
  version      int NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (run_at);
`;

export async function migrate() {
  await withTx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727001)'); // two instances booting together take turns
    await tx.query(SCHEMA);
  });
}

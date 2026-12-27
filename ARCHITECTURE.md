# Architecture

One deployable with separate modules. Postgres holds the truth, Redis holds what may be lost.

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|status| API
  P[Payment provider] -->|signed webhook| API
  D[Rider] -->|ping every 5 s| LOC[Location ingestion]
  D -->|offers, accept| API[Order API]
  API -->|order + job in one transaction| PG[(Postgres)]
  W[Dispatch worker] -->|claim jobs, SKIP LOCKED| PG
  W -->|nearest riders| RD[(Redis GEO)]
  LOC --> RD
  RD -->|pub/sub| SSE[Realtime gateway]
  API -->|order changed| RD
  SSE -->|status, location, ETA| C
```

| Module | File |
| --- | --- |
| Order API and state machine | `src/modules/orders.ts`, `orderState.ts` |
| Queue and worker loop | `src/modules/queue.ts` |
| Dispatch, offers | `src/modules/dispatch.ts` |
| Location store | `src/modules/locations.ts` |
| Realtime gateway, ETA | `src/modules/tracking.ts`, `eta.ts` |
| Payments | `src/modules/payments.ts` |
| Support and delay reasons | `src/modules/support.ts`, `delay.ts` |
| Demo page | `public/` |

## Data model

- **users**: every actor. **riders** adds `capacity` and `load`.
- **orders**: status, payment status, rider, and one timestamp per stage. Unique on `(customer_id, idempotency_key)`.
- **offers**: one row per order-rider attempt: PENDING, ACCEPTED, DECLINED, EXPIRED or REVOKED.
- **jobs**: the durable queue. The key (`DISPATCH:<order>`, `OFFER_TIMEOUT:<offer>`, `RIDER_CHECK:<order>`) removes duplicates.
- **payment_events**: primary key is the provider's event id.
- **order_events**: who changed what, and when.
- **Redis**: `riders:geo` (positions), `riders:seen` (last ping), pub/sub channels, rate-limit counters.

## How double assignment is prevented

1. When an order becomes READY, the status change and a `DISPATCH` job commit together. A crash cannot leave a READY order without a job.
2. Workers claim jobs with `FOR UPDATE SKIP LOCKED`, so two workers do not take the same job.
3. Ranking riders uses Redis and is only a hint. The decision happens in a transaction that locks the order row and checks again that it is READY, has no rider and has no live offer.
4. A rider's slot is reserved with one statement: `UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity`. Two dispatches going for the last slot run one after the other, and the second updates 0 rows.
5. The slot is taken when the offer is made, not when it is accepted. A rider can therefore accept every offer they hold without going over capacity.

If this code had a bug, the database would still refuse: a partial unique index allows one PENDING or ACCEPTED offer per order, and a CHECK keeps `load` between 0 and `capacity`.

Transactions lock in the order: order, offer, rider. That avoids deadlocks. If Postgres reports one anyway, the transaction is retried.

## What happens when a rider accepts after the timeout

They get `409 OFFER_EXPIRED`. The accept transaction locks the order and compares `expires_at` with Postgres' clock, so it does not matter whether the timeout job has run yet.

The timeout job locks the same order row. Whoever gets the lock first wins:

- Accept first: the job sees the offer is no longer PENDING and does nothing.
- Timeout first: the offer becomes EXPIRED, the slot is freed and a new DISPATCH job is added, all in one commit. The next rider is asked, and riders who already passed go to the back of the line.

Accepting the same offer twice returns 200 both times and has one effect, because phones retry.

## What happens when a rider disappears after accepting

Accepting also adds a `RIDER_CHECK` job for 5 minutes later. If the rider has been silent that long and the food is not picked up, one transaction removes the rider, frees the slot and adds a new `DISPATCH` job. If the rider is still pinging, the job checks again later. After pickup the order stays with the rider, because they have the food, and ops see it as `RIDER_OFFLINE` once it is late.

## How location writes scale

- A ping is one Redis pipeline (`GEOADD`, `ZADD`, `PUBLISH`). The position never goes to Postgres, and the JWT is checked without a lookup. Only a rider's first ping after being offline touches Postgres, to retry waiting orders at once. The rate limiter adds one more Redis round trip.
- Redis stores only the latest position, so memory grows with riders, not with pings.
- 100 riders are 20 pings a second. One process handled about 2,000 a second in a local test.
- Next step for many cities: one geo key per city, which also allows spreading cities over Redis nodes. API instances are stateless and can be added freely.
- If Redis restarts, positions return with the next pings, within about 5 seconds.

Offline detection reads the last ping time during each rider search, so a silent rider is excluded after exactly 60 seconds. A sweep every 5 seconds only cleans up the index.

## Realtime tracking

Each SSE stream listens on `order:<id>`, and on `rider:<id>` once a rider is assigned. Order messages carry no data: the stream reads the order again, so a late or repeated message cannot show an old status. It subscribes before the first read, so no change is missed.

**ETA** is straight-line distance times 1.3, at 20 km/h, plus one minute per stop and the planned time of stages that have not happened yet. If a batched order is delivered first, the route includes that stop.

## AI support

The server picks the order and checks access. The model can only call `get_order_status` and `get_delay_report`, and neither takes an order id, so a prompt cannot reach another customer's order. The first model turn is forced to call a tool.

The answer is then compared with the tool results. If it claims another status or contains an unknown number, a template answer built from the same data replaces it. This is a pattern check, so it catches wrong statuses and numbers, not every possible wrong sentence. If the first model is busy, a second one is tried. The template answers when both fail or there is no key. The response shows `tool_calls` and `source`.

**Delay reasons** use no model. Each stage's real duration is compared with the plan behind the promised time, and the stage that overran most is the reason. `GET /api/ops/delays` groups late orders by reason.

## Bonus features

- **Batching:** a rider already collecting from the same restaurant, with a drop within 2 km, is asked first.
- **Surge:** with at least 5 waiting orders and more than 1.5 per free slot nearby, the radius grows from 5 to 8 km.
- **Rate limiting:** fixed one-minute windows in Redis, shared by all instances. If Redis is down, requests pass.

## Trade-offs

| Choice | Gain | Cost |
| --- | --- | --- |
| Queue in Postgres, not Redis or Kafka | Job and order commit together, one system less | Lower ceiling than a broker. 50,000 orders a day is under 1 a second on average, far below it |
| One order offered to one rider at a time | No wasted accepts, simple to reason about | An unanswered offer costs 30 seconds |
| Slot reserved at offer time | Capacity can never be exceeded | A rider who ignores offers holds slots for 30 seconds |
| Worker sleeps until the next job is due | An idle free-tier database can suspend | Relies on wake-ups, with a check every 30 minutes as a safety net |
| API and worker in one process | Fits a free instance | They share CPU. They talk only through Postgres and Redis, so they can be split |
| Straight-line ETA | No maps API or key | Ignores traffic and rivers |
| Prices from the request | Matches the brief, which has no menu API | A real product must price from the restaurant's menu |
| Fixed-window rate limit | One counter per user | Allows a short burst across a window edge |

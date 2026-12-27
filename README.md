# Tomato Live

Backend for food order dispatch and live tracking: orders, signed payments, nearest-rider dispatch that stays correct under parallel load, live tracking over SSE, and grounded AI support.

**Stack:** Node 22, TypeScript, Express 5, PostgreSQL, Redis. The demo page is plain HTML, CSS and JavaScript with Leaflet, no build step. See [ARCHITECTURE.md](ARCHITECTURE.md) for the design.

- Live demo: `https://tomato-live-b5bi.onrender.com`
- API docs: `/docs` (OpenAPI JSON at `/openapi.json`)
- Health: `/health` (process), `/ready` (Postgres and Redis)

## Run it locally

```bash
docker compose up -d          # Postgres and Redis
cp .env.example .env          # fill in JWT_SECRET, PAYMENT_WEBHOOK_SECRET, DEMO_PASSWORD
npm install
npm run dev                   # http://localhost:3000/docs
```

Tables are created on boot.

```bash
npm test                      # needs a database called tomato_test, or set DATABASE_URL
npm run simulate -- --url=http://localhost:3000 --orders=200 --riders=100 --seconds=120
```

Create the test database once: `docker compose exec postgres createdb -U postgres tomato_test`.
The simulator signs webhooks with `PAYMENT_WEBHOOK_SECRET`, falling back to the brief's test value.

## Test logins

`POST /api/auth/login` with password `tomato-demo`:

| Role | Email |
| --- | --- |
| Customer | customer@tomato.test |
| Restaurant | restaurant@tomato.test |
| Rider | rider@tomato.test |
| Admin | admin@tomato.test |

This password is public on purpose: the deployment holds only test data. `POST /api/eval/actors` creates extra actors with tokens.

## The demo page

Open `/`. One order is shown as three copies of a ticket, and you play all three roles:

- **Customer:** order, pay, track on the map, ask support
- **Restaurant:** accept, mark ready, cancel
- **Rider:** accept or decline within 30 seconds, pick up, deliver

**Play a full order for me** does it all by itself. **Rush hour** makes 24 orders ready at once for 12 riders and counts double assignments. **Operations desk** shows the queue and late orders (admin login). The page uses only the public API, and gets its test actors from `POST /api/eval/actors`.

## One order, start to finish

| Step | Who | Call |
| --- | --- | --- |
| 1 | Customer | `POST /api/orders` with an `Idempotency-Key` header |
| 2 | Provider | `POST /api/payments/webhook`, or `POST /api/orders/:id/pay` to use the mock provider |
| 3 | Restaurant | `POST /api/orders/:id/status` `{"status":"ACCEPTED"}`, then `{"status":"READY"}` |
| 4 | Rider | `POST /api/riders/:id/location` every 5 seconds |
| 5 | Rider | `GET /api/riders/:id/offers`, then `POST /api/riders/:id/offers/:offerId/accept` |
| 6 | Rider | `POST /api/orders/:id/status` `{"status":"PICKED_UP"}`, then `{"status":"DELIVERED"}` |

Order body: `{"restaurant_id": "...", "items": [{"name": "Dosa", "qty": 2, "price": 60.5}], "drop": {"lat": 12.97, "lng": 77.59}}`. `drop` defaults to the customer's saved address.

## Live tracking (SSE)

```bash
curl -N -H "Authorization: Bearer $TOKEN" $URL/api/orders/$ID/track
```

Events are `status`, `location` and `eta`. All carry the same JSON:

```json
{"type":"location","order_id":"ord_…","status":"PICKED_UP","payment_status":"PAID","rider":{"id":"rider_…","online":true,"lat":12.97,"lng":77.59},"eta_seconds":412,"eta_minutes":7,"at":"…"}
```

A browser's `EventSource` cannot set headers, so this route also accepts `?token=`. The stream ends after DELIVERED or CANCELLED.

## Rules worth knowing

- **Errors** always look like `{"error": {"code", "message", "details?", "request_id"}}`.
- **Cancelling:** customers until READY, restaurants until PICKED_UP. A paid order becomes `REFUND_DUE`.
- **Idempotency:** same key and body returns the first order (200). Same key, different body returns 409.
- **Webhooks:** a bad signature or a timestamp older than 5 minutes gets 401. A wrong amount gets 422. A repeated event id gets 200 with `duplicate: true` and changes nothing, so the provider stops retrying.
- **Riders** are offline until their first ping and again after 60 silent seconds.
- **Dispatch** searches 5 km, or 8 km in a surge. After 5 minutes without a rider it stops and shows the order to ops, who can call `POST /api/orders/:id/redispatch`.
- **Lost riders:** a rider who accepted but sends no location for 5 minutes before pickup loses the order, and the next rider is asked.
- **Rate limits per minute:** support 20 per user, auth 30 per IP, orders 600 per user, pings 300 per rider. Over the limit: 429 with `Retry-After`.

## Feature status

| Item | Status |
| --- | --- |
| M1 Auth, roles, validation, errors | Done |
| M2 State machine, idempotent creation | Done |
| M3 Rider locations (Redis GEO), offline after 60 s | Done |
| M4 Dispatch, 30 s offers, race-safe | Done |
| M5 Live tracking with ETA | Done (SSE) |
| M6 Signed, idempotent payments | Done |
| M7 AI support and delay reasons | Done. Uses Gemini when `GEMINI_API_KEY` is set, a second Gemini model if the first is busy, templates over the same tools otherwise |
| G1 Race tests | Done, `test/dispatch.test.ts` |
| G2 Simulator | Done, `scripts/simulate.ts` |
| Bonus: batching, surge radius, rate limiting | Done |
| Extra: demo page, reassignment when a rider disappears | Done |

Not built: real refunds, and restaurant menus in the API (item prices come from the request).

## Deploy (Render and Neon, free tiers)

1. Create a Neon project in Singapore and copy its connection string.
2. In Render choose New, then Blueprint, and select this repository. `render.yaml` creates the web service and Redis.
3. Paste `DATABASE_URL` and `GEMINI_API_KEY` when asked.
4. Free web services sleep after 15 idle minutes. An uptime monitor calling `/health` every 10 minutes keeps it awake.

## AI usage log

| Tool | Used for |
| --- | --- |
| Claude | Wrote the initial code, tests, simulator, demo page and docs from the problem statement |
| Gemini | Runtime model behind `POST /api/support/ask` |

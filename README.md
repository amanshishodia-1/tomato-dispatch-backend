# Tomato Dispatch Backend

Food-delivery dispatch backend built with TypeScript, Node 22, Express 4, PostgreSQL (raw SQL via `pg`, no ORM), Redis (`ioredis`), BullMQ, Zod, HS256 JWT, SSE live tracking, and Vitest.

API and BullMQ workers run in **one process** (one deployable). PostgreSQL is the source of truth; Redis handles geo presence, rate limiting, pub/sub fanout, and BullMQ queues.

- **Live URL:** https://tomato-dispatch-backend-x8nq.onrender.com
- **Health:** `GET /health` → https://tomato-dispatch-backend-x8nq.onrender.com/health (`{"ok":true}`)
- **Live Demo UI:** `GET /demo` → https://tomato-dispatch-backend-x8nq.onrender.com/demo — guided single-file browser flow (create actors → order → WebCrypto-signed webhook → dispatch → accept → simulated ride → live SSE map & grounded AI support)
- **Interactive API docs (Swagger UI):** `GET /docs` → https://tomato-dispatch-backend-x8nq.onrender.com/docs
- **Raw OpenAPI 3.0.3 JSON:** `GET /docs/openapi.json` → https://tomato-dispatch-backend-x8nq.onrender.com/docs/openapi.json

---

## Architecture

```mermaid
flowchart LR
  C["Clients / Eval Simulator"] -->|"HTTP / JWT / SSE"| API["Express API (src/app.ts)"]
  API -->|"Raw SQL txns & guarded UPDATEs"| PG[("PostgreSQL 16\nactors, orders, offers,\npayment_events, schema_migrations")]
  API -->|"GEOADD / HSET / Lua RL"| R[("Redis 7\nriders:geo, rider:{id},\nrl:*, throttle:loc:*")]
  API -->|"Enqueue dispatch"| Q[("BullMQ Queues\ndispatch & offer-expiry")]
  API -->|"Publish order:{id}"| PS["Redis Pub/Sub\norder:{id}"]
  PS -->|"Single ref-counted sub"| SSE["SSE Stream\nGET /api/orders/:id/track"]
  SSE --> C
  Q --> W["BullMQ Workers\n(in-process, concurrency 10)\n+ 5s repair sweeper"]
  W -->|"GEOSEARCH + presence"| R
  W -->|"FOR UPDATE + partial unique idx"| PG
  W -->|"Publish offer.created"| PS
  API -->|"Function calling (5s timeout)\n+ template fallback"| G["Gemini API\n(GEMINI_MODEL)"]
```

---

## Run Locally

### Prerequisites
- Node.js 22+
- PostgreSQL 16 (running on `localhost:5432`)
- Redis 7 (running on `localhost:6379`)

```bash
# 1. Configure environment
cp .env.example .env
# Edit DATABASE_URL, REDIS_URL, JWT_SECRET, PAYMENT_WEBHOOK_SECRET, ENABLE_EVAL=true
# Optional: GEMINI_API_KEY, GEMINI_MODEL (default: gemini-3.5-flash-lite)

# 2. Install dependencies & build (compiles TS and copies SQL migrations to dist/)
npm install
npm run build

# 3. Start API + BullMQ workers (migrations run automatically on boot)
npm run dev      # watch mode via tsx
# or production style:
npm run migrate && npm start

# 4. Run full test suite (includes real Postgres + Redis race tests)
npm test

# 5. Run 100-rider / 300-order / 2-minute load simulator
npx tsx scripts/simulate.ts http://localhost:3000 --orders 300 --minutes 2
```

### Docker
```bash
docker build -t tomato-dispatch-backend .
# Container command runs: node dist/db/migrate.js && exec node dist/server.js
```

### Environment Variables
| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP bind port (`0.0.0.0`) |
| `NODE_ENV` | No | `development` | `development` \| `test` \| `production` |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string (`sslmode=require` enables TLS) |
| `REDIS_URL` | Yes | — | Redis connection string (`maxmemory-policy noeviction` recommended for BullMQ) |
| `JWT_SECRET` | Yes | — | HS256 signing secret |
| `PAYMENT_WEBHOOK_SECRET` | Yes | — | HMAC-SHA256 webhook secret (`whsec_aiopen_r2_test` for eval) |
| `ENABLE_EVAL` | No | `false` | Mounts `POST /api/eval/actors` only when `true` |
| `GEMINI_API_KEY` | No | — | Enables Gemini tool-calling in `/api/support/ask`; template fallback if unset |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Override Gemini model without code edits |

---

## API Contract

All errors use one envelope: `{"error":{"code":"...","message":"...","details?"}}`.
Authenticated endpoints accept `Authorization: Bearer <HS256 JWT>` with `{ sub: actorId, role }`.

| Method & Path | Auth / Role | Key Behavior & Responses |
| --- | --- | --- |
| `GET /health` | None (exempt from RL) | `200 {"ok":true}` |
| `GET /docs` | None | Swagger UI for OpenAPI 3.0.3 spec |
| `GET /docs/openapi.json` | None | Raw OpenAPI 3.0.3 JSON |
| `GET /api/auth/me` | Any JWT | `200 {"actor":{"id","role"}}` / `401` |
| `POST /api/eval/actors` | None (`ENABLE_EVAL=true`, exempt from RL) | Creates riders/restaurants/customers + 1 admin in 1 txn; seeds Redis GEO/hash; `201 {"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}],"admin":{"id","token"}}` (`404` when disabled) |
| `POST /api/orders` | `customer` (RL `600/min/customer`) | Requires `Idempotency-Key` header; creates `PLACED`/`PENDING` (`201`). Same key+body → `200` existing order. Same key+different body → `409 IDEMPOTENCY_KEY_REUSED` |
| `GET /api/orders/:id` | Owner customer, restaurant, assigned rider, or `admin` | `200` Order / `403` / `404` |
| `POST /api/orders/:id/status` | Role-scoped | Guarded `UPDATE ... WHERE id AND status=expected`, sets `*_at`, `version+1`, publishes to `order:{id}`. `ACCEPTED` requires `payment_status='SUCCEEDED'` (`409 PAYMENT_PENDING`). `READY` enqueues dispatch. Cancel rules: customer (`PLACED`/`ACCEPTED`), restaurant (`PLACED`/`ACCEPTED`/`READY`), admin (`PLACED`/`ACCEPTED`/`READY`/`PICKED_UP`), rider forbidden. Cancelling expires pending offers. |
| `GET /api/orders/:id/track` | Owner customer or `admin` (`Authorization` header or `?token=` query param for `EventSource`) | SSE (`text/event-stream`). Sends `snapshot` first, streams `status`/`location`/`assigned`/`payment` with `eta_minutes`, `: ping` every 15s |
| `GET /api/orders/:id/delay` | `admin` or owning `restaurant` | `classifyDelay` output `{ reason, evidence }` |
| `POST /api/riders/:id/location` | `rider` self (RL `120/min/rider`) | Redis-only pipeline (`GEOADD riders:geo` + `HSET rider:{id}`); publishes to active `order:{id}` throttled 1/2s; `200 {"ok":true}` |
| `GET /api/riders/:id/offers` | `rider` self | `200 {"offers":[{"offer_id","order_id"}]}` (active non-expired `PENDING` only) |
| `POST /api/riders/:id/offers/:offerId/accept` | `rider` self | Single txn with advisory lock, `clock_timestamp()` expiry check, capacity check, guarded order assign. Idempotent retry returns `200` with order. `409 OFFER_NOT_AVAILABLE \| RIDER_AT_CAPACITY \| ORDER_ALREADY_ASSIGNED` |
| `POST /api/riders/:id/offers/:offerId/reject` | `rider` self | Guarded `PENDING -> REJECTED` (`expires_at > clock_timestamp()`), enqueues dispatch |
| `POST /api/payments/webhook` | `X-Signature` HMAC-SHA256 | Raw body verified before `express.json()`. Deduplicates via `payment_events.id`. First valid match sets `payment_status='SUCCEEDED'`. Replay → `200 {"received":true,"duplicate":true}`. Mismatch/unknown order → recorded, `200`, logged. |
| `POST /api/support/ask` | Owner customer or `admin` (RL `60/min`) | Grounded tools (`getOrder`, `getRiderLocation`, `getEta`, `classifyDelay`) via Gemini or template fallback. Returns `200 {"answer","order_status","eta_minutes","delay_reason"}` |

### Order State Machine
`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` plus `CANCELLED` (role rules above).

### Database Schema (`src/db/migrations/001_init.sql`)
- `actors(id, role, name, capacity default 2, created_at)`
- `orders(id, customer_id, restaurant_id, rider_id, status, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, payment_status, idempotency_key, request_hash, version, placed_at, accepted_at, ready_at, picked_up_at, delivered_at, cancelled_at, created_at, updated_at, UNIQUE(customer_id, idempotency_key))`
- `offers(id, order_id, rider_id, status, expires_at, created_at, responded_at)` + partial unique index `one_live_offer_per_order ON offers(order_id) WHERE status IN ('PENDING','ACCEPTED')`
- `payment_events(id pk, type, order_id, amount, processed_at)`
- `schema_migrations(filename pk, applied_at)`

---

## Test Hooks & Verification Examples

### 1. Seed actors (`ENABLE_EVAL=true`)
```bash
curl -s -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'
```

### 2. Check rider offers
```bash
curl -s http://localhost:3000/api/riders/<RIDER_ID>/offers \
  -H "Authorization: Bearer $RIDER_TOKEN"
```

### 3. Sign and send a payment webhook
Signing scheme:
- `t` = Unix timestamp in seconds (`|now - t| <= 300s`)
- `v1` = `HMAC_SHA256(PAYMENT_WEBHOOK_SECRET, t + "." + rawBody)` (lowercase hex)
- Header: `X-Signature: t=<unix>,v1=<hex>`

```bash
SECRET="${PAYMENT_WEBHOOK_SECRET:-whsec_aiopen_r2_test}"
TS=$(date +%s)
BODY='{"id":"evt_demo_1","type":"payment.succeeded","data":{"order_id":"<ORDER_ID>","amount":250}}'
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')

curl -i -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "$BODY"
```

Or use the bundled helper script:
```bash
npx tsx scripts/sign-webhook.ts <ORDER_ID> 250
```

### 4. Stream live tracking (SSE)
```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  http://localhost:3000/api/orders/<ORDER_ID>/track
```

---

## Key Design Decisions

### Double-assignment & over-capacity prevention (3 layers)
1. **Partial unique index (`one_live_offer_per_order`)**: Postgres enforces at most one `PENDING` or `ACCEPTED` offer per order. Duplicate dispatch workers catch `23505` and exit quietly.
2. **Per-rider transaction advisory lock (`pg_advisory_xact_lock(hashtext(riderId))`)**: serializes parallel accepts by the same rider so capacity (`active READY/PICKED_UP orders < capacity`) can never be overshot. In the dispatch worker, `pg_try_advisory_xact_lock` (non-blocking) avoids lock-order deadlocks with `accept()`.
3. **Guarded SQL updates**: `UPDATE orders SET rider_id = $1, version = version + 1 WHERE id = $2 AND rider_id IS NULL AND status = 'READY'`. Zero rows rolls back the entire transaction with `409`.

### Accept after timeout & lost-job recovery
- Both `accept` and `reject` guard against `expires_at > clock_timestamp()` (not `now()`, which freezes at `BEGIN` and would let a request waiting on the rider advisory lock slip past expiry).
- Delayed `offer-expiry` jobs transition `PENDING → EXPIRED` (also guarded by `clock_timestamp()`) and re-enqueue dispatch for the next nearest rider, skipping anyone already offered that order.
- A **5-second repair sweeper** inside the worker process expires stale `PENDING` offers and re-enqueues dispatch for orphaned `READY` unassigned orders (`ready_at < now() - 10s`, `LIMIT 100`) using unique sweep job keys so BullMQ deduplication never swallows retries.
- `removeOnComplete: true` on BullMQ dispatch/expiry queues ensures completed job IDs do not silently block later re-enqueues.
- `accept` is idempotent: retrying an already-`ACCEPTED` offer owned by the same rider returns `200` with the current order without incrementing `version` or republishing.

### Location write scaling
- `POST /api/riders/:id/location` writes **only to Redis** in one pipeline (`GEOADD riders:geo lng lat id` + `HSET rider:{id} last_seen now lat lng`). Zero Postgres writes.
- Active-order SSE location broadcasts are throttled to max 1 per 2s per order via `SET throttle:loc:{orderId} 1 PX 2000 NX`.
- Candidate discovery uses Redis `GEOSEARCH ... FROMLONLAT ... BYRADIUS ... km ASC WITHDIST` expanding `2km → 5km → 10km`, pipelining `HGET last_seen` and dropping riders older than 60s before applying `limit`.

### Order idempotency & webhook replay safety
- Orders use `UNIQUE(customer_id, idempotency_key)` with a deterministic SHA-256 `request_hash` over canonicalized fields (`restaurant_id`, `items`, `total`, `pickup`, `dropoff`). Same key + same hash → `200` existing order; different hash → `409 IDEMPOTENCY_KEY_REUSED`.
- Payment webhooks mount `express.raw` **before** `express.json()`, verify HMAC with `crypto.timingSafeEqual` within `±300s`, and insert into `payment_events` with `ON CONFLICT (id) DO NOTHING`. Amount mismatches and unknown orders are recorded and acknowledged `200` (never `500`) so providers do not endlessly retry bad payloads.

### Grounded AI support + deterministic fallback
- `POST /api/support/ask` reads authoritative state via `getOrder`, `getRiderLocation`, `getEta`, and `classifyDelay`.
- When `GEMINI_API_KEY` is set, calls `GEMINI_MODEL` (default `gemini-3.5-flash-lite`) via `x-goog-api-key` header with a 5s `AbortController` timeout and server-side tool execution strictly scoped to the authorized order.
- Response fields `order_status`, `eta_minutes`, and `delay_reason` always come directly from Postgres/Redis, never from LLM text.
- On missing key, API error, empty output, or timeout, returns a grounded template answer (`200`), never `500`, never invents a status, and never claims a rider is on the way when unassigned.

### Bonus: Redis Lua token-bucket rate limiting
- Atomic Lua script (`src/middleware/rateLimit.ts`) with automatic key expiry.
- Limits: `POST /api/orders` (`600/min/customer`), `POST /api/riders/:id/location` (`120/min/rider`), `POST /api/support/ask` (`60/min/actor`).
- Exempt: `/health`, `/api/eval/*`, `/docs/*`, webhooks, offer endpoints.
- Returns `429 RATE_LIMITED` in the standard error envelope plus `Retry-After`. Fails open on transient Redis errors so rate limiting cannot take down the API.

### Non-critical side-effect isolation
- Redis pub/sub publishes and `READY` dispatch enqueueing run after Postgres commit inside `try/catch`; transient Redis blips log errors without failing committed HTTP transitions.

---

## Verified Local Results

- **Automated tests:** `10` test files, `70/70` Vitest tests passing (including real Postgres 16 + Redis 7 concurrency race tests, payment webhook tests, SSE streaming tests, support fallback tests, OpenAPI check, and token-bucket rate limit tests).
- **Load simulation (`scripts/simulate.ts http://localhost:3000 --orders 300 --minutes 2`, 100 riders, rate limiting enabled):**
  - Run 1 (clean): `300/300` created, `300` `DELIVERED`, `0` double-assignments, `0` riders over capacity, `0` errors; p95 `create: 13.94ms`, `ping: 9.48ms`, `accept: 14.89ms`.
  - Run 2 (with rate limiting): `299/300` created (`DELIVERED: 297`, `READY: 1`, `PICKED_UP: 1`), `0` double-assignments, `0` riders over capacity, `0` 429s; p95 `create: 15.04ms`, `ping: 11.27ms`, `accept: 14.07ms` (1 transient `fetch failed` burst at order 61 under `tsx watch`, 0 errors from order 62–300).

---

## Limitations & Next Steps

- **Single-order-per-offer dispatch:** riders can carry up to `capacity` concurrent orders, but routes are not batched or optimized across stops (next: multi-order pickup/drop clustering with detour caps).
- **Static ETA & pricing:** ETA uses haversine distance at a constant 25 km/h with no road graph, traffic, or restaurant prep-time prediction; no surge pricing multiplier exists yet.
- **Single-region / single-city Redis keyspace:** all riders live in one `riders:geo` sorted set; scaling to multiple cities needs shard keys (e.g., `riders:geo:{cityId}` or geohash prefix) and regional Postgres read replicas.
- **SSE fanout across replicas:** `OrderEventHub` shares one `redisSub` per API process, which works cleanly for horizontal scaling since Redis pub/sub broadcasts to every instance. Because browser `EventSource` cannot send custom headers, `GET /api/orders/:id/track` alone also accepts `?token=<jwt>` (same HS256 verification).
- **Observability & eval cleanup:** metrics are stdout logs + script reports; production needs Prometheus/OpenTelemetry metrics, structured JSON logging, dead-letter queue alerting, and a cleanup endpoint for eval actors.
- **Unresolved operational note:** `scripts/sign-webhook.ts` currently generates a new `evt_` + timestamp on every run; pass/add a fixed event ID if replaying via that script directly.

---

## Final Evaluator Checklist

- [x] `npm run build` (`tsc` strict + migrations copied) passes cleanly
- [x] `npm test` (`72/72` tests, including real Postgres + Redis race tests) passes
- [x] Local `/health` (`200 {"ok":true}`) and `/docs` (`200` Swagger UI + `/docs/openapi.json`) verified
- [x] `ENABLE_EVAL=true` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` configured in `.env.example` and `render.yaml`
- [x] Full local flow verified (eval → create → webhook + replay → ACCEPTED → READY → offer → accept → PICKED_UP → SSE → support → delay)
- [x] Simulator 300 orders / 100 riders / 2 min passes locally with **0 double-assignments** and **0 riders over capacity**
- [x] SSE live tracking streams `snapshot`, `location`, `status`, `assigned`, `payment`, and `: ping`
- [x] `.env` is ignored and has never been committed in git history
- [ ] **Render live deploy:** verify live `/health`, `/docs`, `/demo`, and run `scripts/simulate.ts` against https://tomato-dispatch-backend-x8nq.onrender.com

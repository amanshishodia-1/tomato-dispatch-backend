Tomato Dispatch — Architecture

Backend for a food-delivery dispatch system: when an order is ready, the
nearest available rider is offered it within seconds; no order is ever
assigned to two riders; no rider exceeds capacity; customers track their
rider live with ETA. One deployable service with clear modules — API,
async dispatch worker, and realtime gateway in a single process, backed
by PostgreSQL (source of truth) and Redis (speed layer).
Live: https://tomato-dispatch-backend-x8nq.onrender.com
Demo: https://tomato-dispatch-backend-x8nq.onrender.com/demo
API docs: https://tomato-dispatch-backend-x8nq.onrender.com/docs
Stack
•  TypeScript, Node 22, Express — HTTP API + SSE gateway
•  PostgreSQL 16 (raw SQL via pg, no ORM) — source of truth
•  Redis (ioredis) — GEO location index, pub/sub, rate limiting, caches
•  BullMQ — dispatch and offer-expiry queues
•  zod — request validation; JWT — auth with roles
  (customer, restaurant, rider, admin)
•  Vitest + supertest — integration tests, incl. dispatch races
•  Docker on Render (Singapore): web service + Postgres + Redis, one region
System diagram
Customer / Restaurant / Rider / Admin
                |
                |  HTTPS (JWT)          SSE (tracking)
                v
        +-------------------+
        |  Express API      |  orders, status, locations,
        |  + SSE gateway    |  offers, payments webhook,
        |                   |  AI support, /docs, /demo
        +----+---------+----+
             |         |
   enqueue   |         |  guarded SQL (source of truth)
   dispatch  v         v
        +---------+  +------------+
        | BullMQ  |  | PostgreSQL |
        | queues  |  | orders     |
        +----+----+  | offers     |
             |       | actors     |
             v       | payments   |
        +---------+  +------------+
        | Dispatch|        ^
        | worker  |        | transactions + advisory locks
        +----+----+
             |
             | GEOSEARCH, pub/sub, caches
             v
        +------------+
        |   Redis    |  rider GEO, last-seen, active-order
        |            |  cache, order event channels
        +------------+
Core design rule

Postgres is the source of truth; Redis and BullMQ are for speed and
scheduling only. Every state change is a guarded UPDATE ... WHERE
<expected state>; zero rows affected means 409 CONFLICT. If Redis is
flushed or the process crashes, a repair sweeper rebuilds correct
behaviour from Postgres alone.
Order lifecycle
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, with
cancellation rules per state. Illegal transitions return 409.
•  Order creation is idempotent via the Idempotency-Key header: a
  unique index on (customer, key) makes retries return the original
  order instead of creating duplicates.
•  An order is only acceptable by the restaurant after payment succeeds
  (see Payments).
•  READY enqueues a dispatch job — dispatch never runs inside the
  HTTP request.
Dispatch (the correctness core)
When an order becomes READY, the worker:
1.  Locks the order row (SELECT ... FOR UPDATE) and checks it is still
   READY and unassigned.
2.  Finds candidate riders with Redis GEOSEARCH around the restaurant,
   expanding radius as needed; riders silent for 60s are treated as
   offline via last-seen timestamps.
3.  Ranks candidates by distance and current load, skipping riders who
   already rejected/expired for this order and riders at capacity.
4.  Inserts one PENDING offer with a 30s expiry. A partial unique
   index — one_live_offer_per_order on offers where status in
   (PENDING, ACCEPTED) — makes a second live offer for the same order
   impossible at the database level, under any concurrency.
5.  Schedules an expiry job; on timeout the offer is marked EXPIRED and
   dispatch re-runs for the next rider.
Accept runs in a single transaction:
•  Per-rider advisory lock serialises capacity checks for that rider.
•  Guarded offer update requires status PENDING and
  expires_at > clock_timestamp() — accept-after-timeout fails cleanly
  with 409 (clock_timestamp, not now(), so transaction start time
  cannot smuggle in an expired accept).
•  Capacity is re-checked under the lock (active orders < capacity).
•  Guarded order update requires rider_id IS NULL and status READY.
•  Retry-safe: if the same rider already accepted, a repeated accept
  returns 200 with the order instead of a false 409.
Result: double assignment would require violating a unique index, two
guarded updates, and an advisory lock simultaneously. The simulator
(100 riders, 300 orders) verifies zero double-assignments and zero
riders over capacity.
Rider locations
•  Pings (POST /api/riders/:id/location, every ~5s) write only to
  Redis: GEOADD + last-seen hash, pipelined. No Postgres write per
  ping — this is the highest-frequency path in the system.
•  The rider's active order ids are cached in a Redis set
  (rider:{id}:active_orders, maintained on accept/deliver/cancel),
  so publishing location updates to tracking subscribers needs no DB
  query. A Postgres fallback repopulates the set if Redis is cold.
•  Riders with no ping for 60 seconds are excluded from dispatch.
Scaling path: shard the GEO index by city/geohash prefix, batch pings
at the edge, and move ingestion to a dedicated service. The API
contract does not change.
Live tracking
GET /api/orders/:id/track is an SSE stream. Order events (status,
rider location, ETA) are published to a Redis channel per order; the
gateway forwards them to subscribers. SSE was chosen over WebSocket:
tracking is server-to-client only, SSE reconnects automatically, and
it passes through proxies cleanly. ETA is computed from rider distance
to pickup/dropoff at an assumed average speed, updated on each ping
(throttled).
Payments
Mock payment webhook (POST /api/payments/webhook) with
Stripe-style signatures: X-Signature: t=<unix>,v1=<hex
HMAC-SHA256(secret, "<t>.<raw body>")>.
•  Raw-body HMAC verification with timing-safe comparison.
•  5-minute timestamp window rejects stale replays.
•  Event id is a primary key: a replayed event is processed once;
  duplicates return 200 without side effects.
•  Orders move out of PLACED only after payment.succeeded.
AI support
POST /api/support/ask answers "where is my order?" / "why is it
late?" using a small LLM with tools (get_order, get_rider_location,
get_eta, classify_delay) over real order data. The model never
invents status: answers are grounded in tool results, and if the LLM
call fails, a deterministic template built from the same data answers
instead — the endpoint does not 500. Delay reasons are classified for
ops from timestamps (prep time, dispatch wait, travel time).
Reliability
•  Repair sweeper (every 10s): expires stale PENDING offers and
  re-enqueues dispatch for orphan READY orders (bounded with LIMIT and
  a ready_at age filter). Covers crashes between commit and enqueue.
•  Idempotency everywhere it matters: order creation, payment
  webhook, offer accept.
•  Rate limiting on API routes (generous limits; eval/health
  exempt) so abuse cannot starve dispatch.
•  Consistent errors: one error envelope with machine-readable
  codes; zod validation on every input; role checks on every route.
•  Eval hooks (ENABLE_EVAL=true): POST /api/eval/actors mints
  rider/restaurant/customer actors with tokens for automated testing;
  GET /api/riders/:id/offers exposes live offers.
Performance notes
Verified with the included simulator against the live deployment
(Render free tier, Singapore — 0.15 CPU, 512 MB, single instance
running API + workers):
•  300/300 orders delivered, 0 double-assignments, 0 riders over
  capacity, 0 errors
•  p95 latency ~2s under full simulator load (300 orders, ~2,800
  location pings, 100 riders)
What made the difference on a tiny instance: Redis-only location
path, indexes on offers/orders hot queries, bounded sweeper, worker
concurrency tuned so dispatch does not starve HTTP.
Scale-out path with budget: larger instance -> separate worker service
(same image) -> read replicas for tracking/support reads -> city-sharded
GEO and dispatch queues -> dedicated location ingestion. The guarded-
update design means correctness does not depend on instance count.
Trade-offs and limitations
•  Previously-offered riders are excluded for an order; if every nearby
  rider rejects, the order waits for new riders rather than re-offering
  immediately. A reset rule (re-offer after N minutes) is the planned
  fix.
•  ETA uses straight-line distance and a fixed average speed, not road
  routing or traffic.
•  Single-region deployment; multi-city would shard by city as above.
•  The demo page signs the payment webhook in-browser with the brief's
  public test secret, clearly labelled demo-only. Production would
  never expose a webhook secret to a client.
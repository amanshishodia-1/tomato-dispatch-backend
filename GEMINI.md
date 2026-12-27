Building "Tomato", a food-delivery dispatch backend for a timed - done 
evaluation with automated tests. Stack: TypeScript, Node 22, Express, - done 
PostgreSQL raw SQL via pg (no ORM), Redis via ioredis, BullMQ, zod, JWT, - done
SSE tracking, Vitest. One deployable: API + worker in one process, modules - done
in src/{auth,orders,riders,dispatch,tracking,payments,support,eval,db}. - done
Roles: customer, restaurant, rider, admin. One error format:
{"error":{"code","message","details?"}}.
Order states: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, plus
CANCELLED (customer/restaurant in PLACED/ACCEPTED, restaurant also READY,
admin before DELIVERED, nobody after PICKED_UP). ACCEPTED requires payment
succeeded. Invariants: Postgres is source of truth; dispatch runs in a
BullMQ worker, never in an HTTP request; every state change is a guarded
UPDATE (WHERE status=expected), 0 rows = 409; location pings write only to
Redis; never two riders per order; never over rider capacity.
Reply with complete file contents, no placeholders, and tell me how to
verify. Keep code boring and explicit.
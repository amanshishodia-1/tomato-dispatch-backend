export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Dispatch Backend API',
    version: '0.1.0',
    description:
      'Food-delivery dispatch backend (API + BullMQ workers in one process). Postgres is source of truth; Redis handles geo presence, rate-limited location updates, pub/sub, and BullMQ queues.',
  },
  servers: [
    {
      url: '/',
      description: 'Current server (works on localhost and Render)',
    },
  ],
  tags: [
    { name: 'System' },
    { name: 'Auth' },
    { name: 'Eval' },
    { name: 'Orders' },
    { name: 'Tracking' },
    { name: 'Riders' },
    { name: 'Payments' },
    { name: 'Support' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'JWT signed with HS256 containing payload `{ sub: "<actor-uuid>", role: "customer" | "restaurant" | "rider" | "admin" }`.',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', example: 'ILLEGAL_TRANSITION' },
              message: {
                type: 'string',
                example: 'Cannot transition order from PLACED to READY',
              },
              details: { nullable: true },
            },
          },
        },
        example: {
          error: {
            code: 'UNAUTHORIZED',
            message: 'Missing Authorization header',
          },
        },
      },
      Coords: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90, example: 12.9716 },
          lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 },
        },
      },
      OrderItem: {
        type: 'object',
        required: ['name', 'qty', 'price'],
        properties: {
          name: { type: 'string', example: 'Margherita Pizza' },
          qty: { type: 'integer', minimum: 1, example: 2 },
          price: { type: 'number', minimum: 0, example: 150 },
        },
      },
      OrderStatus: {
        type: 'string',
        enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      },
      Order: {
        type: 'object',
        required: [
          'id',
          'status',
          'total',
          'customer_id',
          'restaurant_id',
          'rider_id',
          'payment_status',
          'pickup',
          'dropoff',
          'version',
          'placed_at',
          'accepted_at',
          'ready_at',
          'picked_up_at',
          'delivered_at',
          'cancelled_at',
          'created_at',
          'updated_at',
        ],
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          total: { type: 'number', example: 300 },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          payment_status: { type: 'string', example: 'PENDING' },
          pickup: { $ref: '#/components/schemas/Coords' },
          dropoff: { $ref: '#/components/schemas/Coords' },
          version: { type: 'integer', example: 0 },
          placed_at: { type: 'string', format: 'date-time', nullable: true },
          accepted_at: { type: 'string', format: 'date-time', nullable: true },
          ready_at: { type: 'string', format: 'date-time', nullable: true },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true },
          delivered_at: { type: 'string', format: 'date-time', nullable: true },
          cancelled_at: { type: 'string', format: 'date-time', nullable: true },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
        example: {
          id: 'b42d74cc-bca9-4b19-9d27-b2a4348c0627',
          status: 'PLACED',
          total: 300,
          customer_id: '11111111-1111-4111-8111-111111111111',
          restaurant_id: '22222222-2222-4222-8222-222222222222',
          rider_id: null,
          payment_status: 'PENDING',
          pickup: { lat: 12.9716, lng: 77.5946 },
          dropoff: { lat: 13.0616, lng: 77.5946 },
          version: 0,
          placed_at: '2026-12-27T00:00:00.000Z',
          accepted_at: null,
          ready_at: null,
          picked_up_at: null,
          delivered_at: null,
          cancelled_at: null,
          created_at: '2026-12-27T00:00:00.000Z',
          updated_at: '2026-12-27T00:00:00.000Z',
        },
      },
      DelayClassification: {
        type: 'object',
        required: ['reason', 'evidence'],
        properties: {
          reason: {
            type: 'string',
            enum: [
              'PAYMENT_PENDING',
              'RESTAURANT_DELAY',
              'NO_RIDER_AVAILABLE',
              'RIDER_DELAY',
              'ON_TIME',
            ],
          },
          evidence: {
            type: 'object',
            properties: {
              status: { $ref: '#/components/schemas/OrderStatus' },
              payment_status: { type: 'string' },
              rider_id: { type: 'string', format: 'uuid', nullable: true },
              placed_at: { type: 'string', format: 'date-time', nullable: true },
              accepted_at: { type: 'string', format: 'date-time', nullable: true },
              ready_at: { type: 'string', format: 'date-time', nullable: true },
              picked_up_at: { type: 'string', format: 'date-time', nullable: true },
              delivered_at: { type: 'string', format: 'date-time', nullable: true },
              cancelled_at: { type: 'string', format: 'date-time', nullable: true },
              rider_last_seen: { type: 'string', format: 'date-time', nullable: true },
              elapsed_minutes: { type: 'integer' },
              eta_minutes: { type: 'integer', nullable: true },
            },
          },
        },
      },
    },
    responses: {
      BadRequest: {
        description: 'Validation or header error',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      Unauthorized: {
        description: 'Missing or invalid JWT bearer token',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      Forbidden: {
        description: 'Authenticated actor lacks permission for this resource',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      NotFound: {
        description: 'Resource not found',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      Conflict: {
        description: 'State transition, idempotency, capacity, or assignment conflict',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['System'],
        summary: 'Health check',
        responses: {
          '200': {
            description: 'Service is healthy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ok'],
                  properties: { ok: { type: 'boolean', example: true } },
                },
                example: { ok: true },
              },
            },
          },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Return current authenticated actor',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'Current actor identity from JWT',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['actor'],
                  properties: {
                    actor: {
                      type: 'object',
                      required: ['id', 'role'],
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        role: {
                          type: 'string',
                          enum: ['customer', 'restaurant', 'rider', 'admin'],
                        },
                      },
                    },
                  },
                },
                example: {
                  actor: {
                    id: '11111111-1111-4111-8111-111111111111',
                    role: 'customer',
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        summary: 'Seed test actors and rider geo locations (ENABLE_EVAL=true only)',
        description:
          'Mounted only when `ENABLE_EVAL=true` (returns 404 otherwise). Creates all requested actors plus one `admin` in one Postgres transaction and seeds riders into Redis `riders:geo` and `rider:{id}`.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['riders', 'restaurants', 'customers', 'near'],
                properties: {
                  riders: { type: 'integer', minimum: 0, maximum: 500, example: 2 },
                  restaurants: { type: 'integer', minimum: 0, maximum: 500, example: 1 },
                  customers: { type: 'integer', minimum: 0, maximum: 500, example: 1 },
                  near: { $ref: '#/components/schemas/Coords' },
                  rider_capacity: {
                    type: 'integer',
                    minimum: 1,
                    maximum: 100,
                    default: 2,
                    example: 2,
                  },
                },
              },
              example: {
                riders: 2,
                restaurants: 1,
                customers: 1,
                near: { lat: 12.9716, lng: 77.5946 },
                rider_capacity: 2,
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Seeded actors with JWT bearer tokens',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['riders', 'restaurants', 'customers', 'admin'],
                  properties: {
                    riders: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token', 'capacity'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                          capacity: { type: 'integer' },
                        },
                      },
                    },
                    restaurants: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                        },
                      },
                    },
                    customers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                        },
                      },
                    },
                    admin: {
                      type: 'object',
                      required: ['id', 'token'],
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        token: { type: 'string' },
                      },
                    },
                  },
                },
                example: {
                  riders: [
                    {
                      id: '33333333-3333-4333-8333-333333333333',
                      token: 'eyJhbGciOiJIUzI1NiJ9...',
                      capacity: 2,
                    },
                  ],
                  restaurants: [
                    {
                      id: '22222222-2222-4222-8222-222222222222',
                      token: 'eyJhbGciOiJIUzI1NiJ9...',
                    },
                  ],
                  customers: [
                    {
                      id: '11111111-1111-4111-8111-111111111111',
                      token: 'eyJhbGciOiJIUzI1NiJ9...',
                    },
                  ],
                  admin: {
                    id: '44444444-4444-4444-8444-444444444444',
                    token: 'eyJhbGciOiJIUzI1NiJ9...',
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order (customer only, idempotent)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description:
              'Unique key per customer. Replaying with the same payload returns 200 with the existing order; reusing with a different payload returns 409 `IDEMPOTENCY_KEY_REUSED`.',
            example: 'order-key-001',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'pickup', 'dropoff'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: {
                    type: 'array',
                    minItems: 1,
                    items: { $ref: '#/components/schemas/OrderItem' },
                  },
                  total: {
                    type: 'number',
                    minimum: 0,
                    description: 'Optional if `items` is provided; otherwise computed from `items`.',
                  },
                  pickup: { $ref: '#/components/schemas/Coords' },
                  dropoff: { $ref: '#/components/schemas/Coords' },
                },
              },
              example: {
                restaurant_id: '22222222-2222-4222-8222-222222222222',
                items: [{ name: 'Margherita Pizza', qty: 2, price: 150 }],
                pickup: { lat: 12.9716, lng: 77.5946 },
                dropoff: { lat: 13.0616, lng: 77.5946 },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'New order created in PLACED / PENDING state',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Order' } },
            },
          },
          '200': {
            description: 'Idempotent replay returned existing order',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Order' } },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order by ID (owner customer, its restaurant, assigned rider, or admin)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Order details',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Order' } },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status via guarded UPDATE',
        description:
          'Transitions: `PLACED -> ACCEPTED` (restaurant, requires `payment_status=SUCCEEDED`), `ACCEPTED -> READY` (restaurant, enqueues BullMQ dispatch job), `READY -> PICKED_UP` (assigned rider), `PICKED_UP -> DELIVERED` (assigned rider). `CANCELLED`: customer (`PLACED`/`ACCEPTED`), restaurant (`PLACED`/`ACCEPTED`/`READY`), admin (`PLACED`/`ACCEPTED`/`READY`/`PICKED_UP`). Cancelling also expires pending offers.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                },
              },
              example: { status: 'ACCEPTED' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Updated order',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Order' } },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': {
            description: 'PAYMENT_PENDING or ILLEGAL_TRANSITION',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Error' } },
            },
          },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Stream live order tracking events via SSE (owner customer or admin)',
        description:
          'Returns `text/event-stream`. Immediately flushes headers and emits a `snapshot` event first, then streams `status`, `location`, `assigned`, and `payment` events subscribed from Redis `order:{id}`. Sends `: ping` comment heartbeat every 15 seconds.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Server-Sent Events stream',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
                examples: {
                  snapshotAndUpdates: {
                    summary: 'Snapshot followed by location, status, and heartbeat',
                    value: [
                      'data: {"type":"snapshot","order":{"id":"b42d74cc-bca9-4b19-9d27-b2a4348c0627","status":"READY"},"rider":{"lat":12.9266,"lng":77.5946},"eta_minutes":12}',
                      '',
                      'data: {"type":"location","status":"READY","rider":{"lat":12.9716,"lng":77.5946},"eta_minutes":1,"ts":"2026-12-27T00:10:42.137Z"}',
                      '',
                      'data: {"type":"status","status":"PICKED_UP","rider":{"lat":12.9716,"lng":77.5946},"eta_minutes":24,"ts":"2026-12-27T00:10:42.361Z"}',
                      '',
                      'data: {"type":"assigned","status":"READY","rider":{"lat":12.9266,"lng":77.5946},"eta_minutes":12,"ts":"2026-12-27T00:10:43.000Z"}',
                      '',
                      'data: {"type":"payment","status":"PLACED","rider":null,"eta_minutes":null,"ts":"2026-12-27T00:09:00.000Z"}',
                      '',
                      ': ping',
                      '',
                    ].join('\n'),
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/orders/{id}/delay': {
      get: {
        tags: ['Support'],
        summary: 'Classify order delay with evidence timestamps (admin or owning restaurant)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Delay classification result',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/DelayClassification' },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ping rider location (rider self only, Redis-only write)',
        description:
          'Writes only to Redis (`GEOADD riders:geo lng lat id` + `HSET rider:{id} last_seen now lat lng`). Never writes to Postgres. If the rider has an active assigned `READY`/`PICKED_UP` order, publishes a `rider.location` event to `order:{orderId}` throttled to max 1 per 2s per order.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', minimum: -85.05112878, maximum: 85.05112878, example: 12.975 },
                  lng: { type: 'number', minimum: -180, maximum: 180, example: 77.6 },
                },
              },
              example: { lat: 12.975, lng: 77.6 },
            },
          },
        },
        responses: {
          '200': {
            description: 'Location recorded',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ok'],
                  properties: { ok: { type: 'boolean', example: true } },
                },
                example: { ok: true },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active PENDING offers for this rider (rider self only)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Active non-expired PENDING offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['offers'],
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['offer_id', 'order_id'],
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                        },
                      },
                    },
                  },
                },
                example: {
                  offers: [
                    {
                      offer_id: '30f0805c-3af7-43c9-a90c-b455bae1662a',
                      order_id: 'b42d74cc-bca9-4b19-9d27-b2a4348c0627',
                    },
                  ],
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Accept a dispatch offer (rider self only, transactional & idempotent)',
        description:
          'Single Postgres transaction: `pg_advisory_xact_lock(hashtext(riderId))`, guarded offer claim with `expires_at > clock_timestamp()`, capacity re-check, and guarded `UPDATE orders SET rider_id ... WHERE rider_id IS NULL AND status=\'READY\'`. Safe to retry: if this rider already ACCEPTED the offer and owns the order, returns 200 with the order.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'offerId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Offer accepted and order assigned (or idempotent retry)',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Order' } },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': {
            description: 'OFFER_NOT_AVAILABLE, RIDER_AT_CAPACITY, or ORDER_ALREADY_ASSIGNED',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Error' } },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a pending offer (rider self only)',
        description:
          'Guarded update `PENDING -> REJECTED` with `expires_at > clock_timestamp()`, then enqueues dispatch for the next candidate.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'offerId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Offer rejected',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ok', 'offer_id', 'order_id', 'status'],
                  properties: {
                    ok: { type: 'boolean', example: true },
                    offer_id: { type: 'string', format: 'uuid' },
                    order_id: { type: 'string', format: 'uuid' },
                    status: { type: 'string', example: 'REJECTED' },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Payment provider webhook (raw body + HMAC-SHA256 signature)',
        description: [
          'Mounted before `express.json()` to verify exact raw request bytes.',
          '',
          '**Signing scheme:**',
          '1. Compute `t = Math.floor(Date.now() / 1000)` (Unix seconds; must be within `±300s` of server clock).',
          '2. Compute `v1 = HMAC_SHA256(PAYMENT_WEBHOOK_SECRET, t + "." + rawBody)` as lowercase hex.',
          '3. Set header `X-Signature: t=<unix>,v1=<hex>`.',
          '4. Server compares digests with `crypto.timingSafeEqual`.',
          '',
          'Events are deduplicated via `payment_events.id` (`ON CONFLICT DO NOTHING`). Amount mismatches and unknown orders are recorded with HTTP `200` and logged (never `500`).',
        ].join('\n'),
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Format: `t=<unix_seconds>,v1=<hmac_sha256_hex>`',
            example:
              't=1798328600,v1=458d1d02922c6723ad7e4c8b7278284de05e36c64488470fe57cb56f2df5c7f6',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_1798328600000' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', minimum: 0, example: 300 },
                    },
                  },
                },
              },
              example: {
                id: 'evt_1798328600000',
                type: 'payment.succeeded',
                data: {
                  order_id: 'b42d74cc-bca9-4b19-9d27-b2a4348c0627',
                  amount: 300,
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Event processed or safely ignored/deduplicated',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['received', 'duplicate'],
                  properties: {
                    received: { type: 'boolean', example: true },
                    duplicate: { type: 'boolean', example: false },
                  },
                },
                examples: {
                  processed: {
                    summary: 'First time processed',
                    value: { received: true, duplicate: false },
                  },
                  replay: {
                    summary: 'Duplicate replay',
                    value: { received: true, duplicate: true },
                  },
                },
              },
            },
          },
          '400': {
            description: 'INVALID_SIGNATURE or INVALID_JSON',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Error' } },
            },
          },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask AI support about an order (owner customer or admin)',
        description:
          'Grounded in real Postgres/Redis state via server-side tools (`getOrder`, `getRiderLocation`, `getEta`, `classifyDelay`). Uses Gemini (`GEMINI_MODEL`, default `gemini-3.5-flash-lite`) with 5s timeout when `GEMINI_API_KEY` is set; falls back to a grounded template answer on missing key, error, or timeout.',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', minLength: 1, maxLength: 1000 },
                },
              },
              example: {
                order_id: 'b42d74cc-bca9-4b19-9d27-b2a4348c0627',
                question: 'where is my order?',
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Grounded answer with real order status, ETA, and delay reason',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['answer', 'order_status', 'eta_minutes', 'delay_reason'],
                  properties: {
                    answer: { type: 'string' },
                    order_status: { $ref: '#/components/schemas/OrderStatus' },
                    eta_minutes: { type: 'integer', nullable: true },
                    delay_reason: {
                      type: 'string',
                      enum: [
                        'PAYMENT_PENDING',
                        'RESTAURANT_DELAY',
                        'NO_RIDER_AVAILABLE',
                        'RIDER_DELAY',
                        'ON_TIME',
                      ],
                    },
                  },
                },
                example: {
                  answer:
                    'Your order is currently READY at the restaurant. No rider is currently assigned (reason: NO_RIDER_AVAILABLE), so no ETA is available yet.',
                  order_status: 'READY',
                  eta_minutes: null,
                  delay_reason: 'NO_RIDER_AVAILABLE',
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
  },
} as const;

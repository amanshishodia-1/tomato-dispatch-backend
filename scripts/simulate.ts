import 'dotenv/config';
import crypto from 'node:crypto';

interface CliOptions {
  baseUrl: string;
  orders: number;
  minutes: number;
  riders: number;
  restaurants: number;
  customers: number;
  capacity: number;
  drainSeconds: number;
}

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Actor[];
  customers: Actor[];
  admin: Actor;
}

interface LatLng {
  lat: number;
  lng: number;
}

interface RiderState {
  id: string;
  token: string;
  capacity: number;
  pos: LatLng;
  activeOrders: number;
  maxActiveOrders: number;
  seenOffers: Set<string>;
}

const CENTER: LatLng = { lat: 28.6139, lng: 77.209 };

function parseFlag(args: string[], name: string, fallback: number): number {
  const inline = args.find((a) => a.startsWith(`--${name}=`));
  if (inline) {
    return Number(inline.slice(name.length + 3));
  }
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && args[idx + 1] !== undefined) {
    return Number(args[idx + 1]);
  }
  return fallback;
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  let baseUrl = 'http://localhost:3000';

  const urlInline = args.find((a) => a.startsWith('--url='));
  if (urlInline) {
    baseUrl = urlInline.slice('--url='.length);
  } else {
    const urlIdx = args.indexOf('--url');
    if (urlIdx !== -1 && args[urlIdx + 1]) {
      baseUrl = args[urlIdx + 1]!;
    } else {
      const positional = args.find((a) => !a.startsWith('--') && /^https?:\/\//.test(a));
      if (positional) {
        baseUrl = positional;
      }
    }
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    orders: parseFlag(args, 'orders', 300),
    minutes: parseFlag(args, 'minutes', 2),
    riders: parseFlag(args, 'riders', 100),
    restaurants: parseFlag(args, 'restaurants', 10),
    customers: parseFlag(args, 'customers', 50),
    capacity: parseFlag(args, 'capacity', 2),
    drainSeconds: parseFlag(args, 'drain-seconds', 30),
  };
}

function jitter(base: LatLng, degrees: number): LatLng {
  return {
    lat: base.lat + (Math.random() * 2 - 1) * degrees,
    lng: base.lng + (Math.random() * 2 - 1) * degrees,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

async function timedFetch(
  url: string,
  init: RequestInit,
  bucket?: number[],
): Promise<Response> {
  const start = performance.now();
  try {
    return await fetch(url, init);
  } finally {
    if (bucket) {
      bucket.push(performance.now() - start);
    }
  }
}

async function sendSignedWebhook(
  baseUrl: string,
  secret: string,
  eventId: string,
  orderId: string,
  amount: number,
): Promise<Response> {
  const t = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${rawBody}`)
    .digest('hex');

  return fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': `t=${t},v1=${v1}`,
    },
    body: rawBody,
  });
}

async function main(): Promise<void> {
  const opts = parseArgs();
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
  const runId = crypto.randomUUID().slice(0, 8);

  console.log(`[sim] target=${opts.baseUrl} runId=${runId}`);
  console.log(
    `[sim] riders=${opts.riders} restaurants=${opts.restaurants} customers=${opts.customers} capacity=${opts.capacity} orders=${opts.orders} over ${opts.minutes}m`,
  );

  // 1. Seed actors
  const evalRes = await fetch(`${opts.baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: opts.riders,
      restaurants: opts.restaurants,
      customers: opts.customers,
      near: CENTER,
      rider_capacity: opts.capacity,
    }),
  });
  if (!evalRes.ok) {
    throw new Error(`POST /api/eval/actors failed: ${evalRes.status} ${await evalRes.text()}`);
  }
  const actors = (await evalRes.json()) as EvalActorsResponse;

  const riders: RiderState[] = actors.riders.map((r) => ({
    id: r.id,
    token: r.token,
    capacity: r.capacity,
    pos: jitter(CENTER, 0.008),
    activeOrders: 0,
    maxActiveOrders: 0,
    seenOffers: new Set<string>(),
  }));
  const restaurants = actors.restaurants.map((r) => ({
    ...r,
    pos: jitter(CENTER, 0.005),
  }));
  const customers = actors.customers;
  const admin = actors.admin;

  const createLatencies: number[] = [];
  const pingLatencies: number[] = [];
  const acceptLatencies: number[] = [];

  const orderAcceptedBy = new Map<string, Set<string>>();
  const orderPickupDropoff = new Map<string, { pickup: LatLng; dropoff: LatLng }>();
  const createdOrderIds: string[] = [];
  const deliveredOrderIds = new Set<string>();
  const failedOrders: string[] = [];

  let expiredOfferResponses = 0;
  let atCapacityResponses = 0;
  let otherErrors = 0;
  let running = true;

  const deliveryTasks: Promise<void>[] = [];

  // 2. Rider location ping loop (every 5s, staggered)
  const pingRider = async (rider: RiderState): Promise<void> => {
    rider.pos = jitter(rider.pos, 0.0005);
    try {
      const res = await timedFetch(
        `${opts.baseUrl}/api/riders/${rider.id}/location`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify(rider.pos),
        },
        pingLatencies,
      );
      if (!res.ok) {
        otherErrors += 1;
      }
    } catch {
      otherErrors += 1;
    }
  };

  // 3. Rider offer poll + accept + delivery loop (every 2s, staggered)
  const deliverOrder = async (rider: RiderState, orderId: string): Promise<void> => {
    try {
      const coords = orderPickupDropoff.get(orderId);
      if (coords) {
        rider.pos = coords.pickup;
        await timedFetch(
          `${opts.baseUrl}/api/riders/${rider.id}/location`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify(coords.pickup),
          },
          pingLatencies,
        );
      }

      await sleep(250);
      const pickupRes = await fetch(`${opts.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      if (!pickupRes.ok) {
        otherErrors += 1;
        return;
      }

      if (coords) {
        rider.pos = coords.dropoff;
        await timedFetch(
          `${opts.baseUrl}/api/riders/${rider.id}/location`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify(coords.dropoff),
          },
          pingLatencies,
        );
      }

      await sleep(400);
      const deliverRes = await fetch(`${opts.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      if (!deliverRes.ok) {
        otherErrors += 1;
        return;
      }

      deliveredOrderIds.add(orderId);
    } catch {
      otherErrors += 1;
    } finally {
      rider.activeOrders = Math.max(0, rider.activeOrders - 1);
    }
  };

  const pollRiderOffers = async (rider: RiderState): Promise<void> => {
    try {
      const res = await fetch(`${opts.baseUrl}/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      if (!res.ok) {
        otherErrors += 1;
        return;
      }
      const data = (await res.json()) as {
        offers: Array<{ offer_id: string; order_id: string }>;
      };

      for (const offer of data.offers) {
        if (rider.seenOffers.has(offer.offer_id)) {
          continue;
        }
        rider.seenOffers.add(offer.offer_id);

        const acceptRes = await timedFetch(
          `${opts.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${rider.token}` },
          },
          acceptLatencies,
        );

        if (acceptRes.ok) {
          let acceptors = orderAcceptedBy.get(offer.order_id);
          if (!acceptors) {
            acceptors = new Set<string>();
            orderAcceptedBy.set(offer.order_id, acceptors);
          }
          acceptors.add(rider.id);

          rider.activeOrders += 1;
          if (rider.activeOrders > rider.maxActiveOrders) {
            rider.maxActiveOrders = rider.activeOrders;
          }

          deliveryTasks.push(deliverOrder(rider, offer.order_id));
        } else if (acceptRes.status === 409) {
          const errBody = (await acceptRes.json().catch(() => null)) as
            | { error?: { code?: string } }
            | null;
          const code = errBody?.error?.code;
          if (code === 'OFFER_NOT_AVAILABLE') {
            expiredOfferResponses += 1;
          } else if (code === 'RIDER_AT_CAPACITY') {
            atCapacityResponses += 1;
          } else {
            otherErrors += 1;
          }
        } else {
          otherErrors += 1;
        }
      }
    } catch {
      otherErrors += 1;
    }
  };

  const riderLoops: Promise<void>[] = riders.flatMap((rider, idx) => {
    const pingLoop = (async () => {
      await sleep((idx * 50) % 5000);
      while (running) {
        await pingRider(rider);
        await sleep(5000);
      }
    })();

    const offerLoop = (async () => {
      await sleep((idx * 20) % 2000);
      while (running) {
        await pollRiderOffers(rider);
        await sleep(2000);
      }
    })();

    return [pingLoop, offerLoop];
  });

  // 4. Create orders evenly across M minutes
  const totalDurationMs = opts.minutes * 60_000;
  const intervalMs = opts.orders > 0 ? totalDurationMs / opts.orders : 0;
  const orderTasks: Promise<void>[] = [];

  const runOrderLifecycle = async (index: number): Promise<void> => {
    const customer = customers[index % customers.length]!;
    const restaurant = restaurants[index % restaurants.length]!;
    const pickup = restaurant.pos;
    const dropoff = jitter(CENTER, 0.015);
    const total = 150 + (index % 5) * 50;

    try {
      const createRes = await timedFetch(
        `${opts.baseUrl}/api/orders`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${customer.token}`,
            'Idempotency-Key': `sim-${runId}-${index}`,
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            total,
            pickup,
            dropoff,
          }),
        },
        createLatencies,
      );
      if (!createRes.ok) {
        otherErrors += 1;
        failedOrders.push(`create:${index}:${createRes.status}`);
        return;
      }

      const order = (await createRes.json()) as { id: string };
      createdOrderIds.push(order.id);
      orderPickupDropoff.set(order.id, { pickup, dropoff });

      const whRes = await sendSignedWebhook(
        opts.baseUrl,
        webhookSecret,
        `evt_sim_${runId}_${index}`,
        order.id,
        total,
      );
      if (!whRes.ok) {
        otherErrors += 1;
        failedOrders.push(`webhook:${order.id}:${whRes.status}`);
        return;
      }

      const acceptRes = await fetch(`${opts.baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restaurant.token}`,
        },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      if (!acceptRes.ok) {
        otherErrors += 1;
        failedOrders.push(`accept:${order.id}:${acceptRes.status}`);
        return;
      }

      const readyRes = await fetch(`${opts.baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restaurant.token}`,
        },
        body: JSON.stringify({ status: 'READY' }),
      });
      if (!readyRes.ok) {
        otherErrors += 1;
        failedOrders.push(`ready:${order.id}:${readyRes.status}`);
      }
    } catch (err) {
      otherErrors += 1;
      failedOrders.push(`err:${index}:${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const simStartMs = Date.now();
  for (let i = 0; i < opts.orders; i += 1) {
    const targetMs = simStartMs + i * intervalMs;
    const waitMs = targetMs - Date.now();
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    orderTasks.push(runOrderLifecycle(i));

    if ((i + 1) % 50 === 0 || i + 1 === opts.orders) {
      console.log(
        `[sim] dispatched ${i + 1}/${opts.orders} orders (delivered=${deliveredOrderIds.size}, errors=${otherErrors})`,
      );
    }
  }

  await Promise.allSettled(orderTasks);

  // 5. Drain phase: wait for remaining offers/deliveries
  const drainDeadline = Date.now() + opts.drainSeconds * 1000;
  while (Date.now() < drainDeadline && deliveredOrderIds.size < createdOrderIds.length) {
    await sleep(1000);
  }

  running = false;
  await Promise.allSettled(deliveryTasks);
  await Promise.allSettled(riderLoops);

  // 6. Verify authoritative order statuses from server via admin token
  const ordersByStatus: Record<string, number> = {};
  const batchSize = 20;
  for (let i = 0; i < createdOrderIds.length; i += batchSize) {
    const batch = createdOrderIds.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (orderId) => {
        try {
          const res = await fetch(`${opts.baseUrl}/api/orders/${orderId}`, {
            headers: { Authorization: `Bearer ${admin.token}` },
          });
          if (!res.ok) {
            ordersByStatus['UNKNOWN'] = (ordersByStatus['UNKNOWN'] ?? 0) + 1;
            return;
          }
          const order = (await res.json()) as { status: string };
          ordersByStatus[order.status] = (ordersByStatus[order.status] ?? 0) + 1;
        } catch {
          ordersByStatus['UNKNOWN'] = (ordersByStatus['UNKNOWN'] ?? 0) + 1;
        }
      }),
    );
  }

  // 7. Compute invariant violations
  const doubleAssignments: Array<{ orderId: string; riders: string[] }> = [];
  for (const [orderId, riderSet] of orderAcceptedBy.entries()) {
    if (riderSet.size > 1) {
      doubleAssignments.push({ orderId, riders: [...riderSet] });
    }
  }

  const ridersOverCapacity = riders.filter((r) => r.maxActiveOrders > r.capacity);

  console.log('\n========== SIMULATION REPORT ==========');
  console.log(`Target:               ${opts.baseUrl}`);
  console.log(`Orders created:       ${createdOrderIds.length}/${opts.orders}`);
  console.log(`Orders by status:     ${JSON.stringify(ordersByStatus)}`);
  console.log(`Double-assignments:   ${doubleAssignments.length}`);
  console.log(`Riders over capacity: ${ridersOverCapacity.length}`);
  console.log(`Expired/unavail offers: ${expiredOfferResponses}`);
  console.log(`At-capacity 409s:     ${atCapacityResponses}`);
  console.log(`Other errors:         ${otherErrors}`);
  console.log(
    `p95 create latency:   ${percentile(createLatencies, 95)} ms (n=${createLatencies.length})`,
  );
  console.log(
    `p95 ping latency:     ${percentile(pingLatencies, 95)} ms (n=${pingLatencies.length})`,
  );
  console.log(
    `p95 accept latency:   ${percentile(acceptLatencies, 95)} ms (n=${acceptLatencies.length})`,
  );
  if (failedOrders.length > 0) {
    console.log(`Sample failed orders: ${failedOrders.slice(0, 5).join(', ')}`);
  }
  console.log('=======================================\n');

  if (doubleAssignments.length > 0 || ridersOverCapacity.length > 0) {
    console.error('[sim] FAIL: invariant violation detected');
    if (doubleAssignments.length > 0) {
      console.error('[sim] doubleAssignments:', doubleAssignments.slice(0, 10));
    }
    if (ridersOverCapacity.length > 0) {
      console.error(
        '[sim] ridersOverCapacity:',
        ridersOverCapacity.slice(0, 10).map((r) => ({
          id: r.id,
          capacity: r.capacity,
          maxActiveOrders: r.maxActiveOrders,
        })),
      );
    }
    process.exit(1);
  }

  console.log('[sim] PASS: zero double-assignments, zero riders over capacity');
}

main().catch((err) => {
  console.error('[sim] fatal:', err);
  process.exit(1);
});

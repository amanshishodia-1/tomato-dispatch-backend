import crypto from 'node:crypto';
import express, { Router } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError, asyncHandler } from '../errors';
import { serializeOrder, type OrderRow } from '../orders/router';

export const MAX_WEBHOOK_SKEW_SECONDS = 300;
const HEX_SHA256_REGEX = /^[0-9a-fA-F]{64}$/;
const DIGITS_REGEX = /^\d+$/;

export const paymentWebhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().finite().nonnegative(),
  }),
});

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
}

export function formatSignatureHeader(timestamp: number, hexSignature: string): string {
  return `t=${timestamp},v1=${hexSignature}`;
}

export function verifyWebhookSignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowUnixSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) {
    return false;
  }

  let timestampStr: string | undefined;
  let signatureHex: string | undefined;

  for (const part of header.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }
    const key = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();
    if (key === 't') {
      timestampStr = value;
    } else if (key === 'v1') {
      signatureHex = value;
    }
  }

  if (!timestampStr || !DIGITS_REGEX.test(timestampStr)) {
    return false;
  }
  if (!signatureHex || !HEX_SHA256_REGEX.test(signatureHex)) {
    return false;
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp)) {
    return false;
  }
  if (Math.abs(nowUnixSeconds - timestamp) > MAX_WEBHOOK_SKEW_SECONDS) {
    return false;
  }

  const expectedHex = computeWebhookSignature(secret, timestamp, rawBody);
  const actualBuf = Buffer.from(signatureHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function toCents(amount: number | string): number {
  return Math.round(Number(amount) * 100);
}

export interface PaymentsRouterDeps {
  pool: Pool;
  redisPub?: Redis;
  webhookSecret: string;
}

export function createPaymentsRouter(deps: PaymentsRouterDeps): Router {
  const { pool, redisPub, webhookSecret } = deps;
  const router = Router();

  // MUST be mounted before express.json() so rawBody matches exact bytes signed by sender.
  router.post(
    '/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    asyncHandler(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) {
        throw new AppError(400, 'INVALID_SIGNATURE', 'Missing raw webhook body');
      }
      const rawBody = req.body;
      const signatureHeader = req.header('X-Signature');

      if (!verifyWebhookSignature(signatureHeader, rawBody, webhookSecret)) {
        throw new AppError(400, 'INVALID_SIGNATURE', 'Invalid or expired webhook signature');
      }

      let decoded: unknown;
      try {
        decoded = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new AppError(400, 'INVALID_JSON', 'Malformed JSON webhook body');
      }

      const event = paymentWebhookSchema.parse(decoded);

      const client = await pool.connect();
      let updatedOrder: OrderRow | null = null;
      let duplicate = false;

      try {
        await client.query('BEGIN');

        // Idempotency guard: primary key on payment_events.id ensures each webhook
        // event is processed at most once even under concurrent replays.
        const insertEvent = await client.query<{ id: string }>(
          `INSERT INTO payment_events (id, type, order_id, amount)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [event.id, event.type, event.data.order_id, event.data.amount],
        );

        if (insertEvent.rowCount === 0) {
          await client.query('COMMIT');
          duplicate = true;
        } else if (event.type === 'payment.succeeded') {
          const orderResult = await client.query<OrderRow>(
            'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
            [event.data.order_id],
          );
          const order = orderResult.rows[0];

          if (!order) {
            console.warn(
              `[payments] unknown order ${event.data.order_id} for event ${event.id}; recorded event only`,
            );
            await client.query('COMMIT');
          } else if (toCents(order.total) !== toCents(event.data.amount)) {
            console.warn(
              `[payments] amount mismatch for order ${event.data.order_id}: expected ${order.total}, got ${event.data.amount} (event ${event.id}); recorded event only`,
            );
            await client.query('COMMIT');
          } else {
            const updateResult = await client.query<OrderRow>(
              `UPDATE orders
               SET payment_status = 'SUCCEEDED',
                   updated_at = now()
               WHERE id = $1
                 AND payment_status <> 'SUCCEEDED'
               RETURNING *`,
              [event.data.order_id],
            );
            updatedOrder = updateResult.rows[0] ?? null;
            await client.query('COMMIT');
          }
        } else {
          await client.query('COMMIT');
        }
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (duplicate) {
        res.status(200).json({ received: true, duplicate: true });
        return;
      }

      if (updatedOrder && redisPub) {
        const serialized = serializeOrder(updatedOrder);
        try {
          await redisPub.publish(
            `order:${serialized.id}`,
            JSON.stringify({
              type: 'payment.succeeded',
              order_id: serialized.id,
              payment_event_id: event.id,
              amount: event.data.amount,
              payment_status: serialized.payment_status,
              version: serialized.version,
              order: serialized,
              at: new Date().toISOString(),
            }),
          );
        } catch (err) {
          // Postgres already committed payment_status='SUCCEEDED'; never fail webhook on Redis publish.
          console.error(
            `[payments] failed to publish payment.succeeded for order ${serialized.id}:`,
            err,
          );
        }
      }

      res.status(200).json({ received: true, duplicate: false });
    }),
  );

  return router;
}

import 'dotenv/config';
import crypto from 'node:crypto';
import {
  computeWebhookSignature,
  formatSignatureHeader,
} from '../src/payments/router';

function getArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) {
    return inline.slice(prefix.length);
  }
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error('PAYMENT_WEBHOOK_SECRET is required in environment or .env');
  }

  const orderId = getArg('order-id');
  const amountRaw = getArg('amount');
  if (!orderId || amountRaw === undefined) {
    console.error(
      'Usage: npx tsx scripts/sign-webhook.ts --order-id <uuid> --amount <number> [--id <eventId>] [--url <webhookUrl>] [--type <eventType>] [--timestamp <unix>] [--tamper]',
    );
    process.exit(1);
  }

  const amount = Number(amountRaw);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`Invalid --amount: ${amountRaw}`);
  }

  const url = getArg('url') ?? 'http://localhost:3000/api/payments/webhook';
  const eventId = getArg('id') ?? `evt_${crypto.randomUUID()}`;
  const eventType = getArg('type') ?? 'payment.succeeded';
  const timestampRaw = getArg('timestamp');
  const timestamp = timestampRaw
    ? Number(timestampRaw)
    : Math.floor(Date.now() / 1000);
  const tamper = process.argv.includes('--tamper');

  const payload = JSON.stringify({
    id: eventId,
    type: eventType,
    data: {
      order_id: orderId,
      amount,
    },
  });

  const signedBody = Buffer.from(payload, 'utf8');
  const sigHex = computeWebhookSignature(secret, timestamp, signedBody);
  const header = formatSignatureHeader(timestamp, sigHex);

  const bodyToSend = tamper
    ? JSON.stringify({
        id: eventId,
        type: eventType,
        data: {
          order_id: orderId,
          amount: amount + 1,
        },
      })
    : payload;

  console.log(`POST ${url}`);
  console.log(`Event ID: ${eventId}`);
  console.log(`X-Signature: ${header}`);
  if (tamper) {
    console.log('Tampered: true (amount modified after signing)');
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': header,
    },
    body: bodyToSend,
  });

  const text = await res.text();
  console.log(`Status: ${res.status}`);
  console.log(`Response: ${text}`);
}

main().catch((err) => {
  console.error('[sign-webhook] failed:', err);
  process.exit(1);
});

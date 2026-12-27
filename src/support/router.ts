import { Router } from 'express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  createRequireAuth,
  requireRole,
  type AuthenticatedActor,
} from '../auth/jwt';
import { AppError, asyncHandler } from '../errors';
import { createRateLimiter } from '../middleware/rateLimit';
import type { SerializedOrder } from '../orders/router';
import {
  SUPPORT_SYSTEM_INSTRUCTION,
  SUPPORT_TOOL_DECLARATIONS,
  classifyDelay,
  getEta,
  getOrder,
  getRiderLocation,
  type DelayClassification,
  type RiderLocationSnapshot,
} from './tools';

const uuidSchema = z.string().uuid();
const askSupportSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_TIMEOUT_MS = 5_000;
const MAX_TOOL_TURNS = 4;

function buildGeminiEndpoint(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

interface GeminiPart {
  text?: string;
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: 'model';
      parts?: GeminiPart[];
    };
  }>;
}

export function buildTemplateAnswer(
  order: SerializedOrder,
  riderLocation: RiderLocationSnapshot | null,
  etaMinutes: number | null,
  delay: DelayClassification,
): string {
  const parts: string[] = [];

  if (order.status === 'PLACED') {
    if (order.payment_status !== 'SUCCEEDED') {
      parts.push(
        `Your order is currently PLACED, and payment is pending (status: ${order.payment_status}).`,
      );
      parts.push('No rider has been assigned yet because the restaurant cannot accept the order until payment succeeds.');
    } else {
      parts.push(
        'Your order is currently PLACED with payment confirmed, waiting for the restaurant to accept it.',
      );
      parts.push('No rider has been assigned yet.');
    }
  } else if (order.status === 'ACCEPTED') {
    parts.push('Your order is currently ACCEPTED and being prepared by the restaurant.');
    if (!order.rider_id) {
      parts.push('No rider has been assigned yet.');
    } else if (etaMinutes !== null) {
      parts.push(`A rider is assigned with an estimated ETA to the restaurant of ${etaMinutes} min.`);
    } else {
      parts.push('A rider is assigned, though live rider location is currently unavailable.');
    }
  } else if (order.status === 'READY') {
    if (!order.rider_id) {
      parts.push('Your order is currently READY at the restaurant.');
      parts.push('No rider is currently assigned (reason: NO_RIDER_AVAILABLE), so no ETA is available yet.');
    } else if (etaMinutes !== null) {
      parts.push(
        `Your order is currently READY with a rider assigned (ETA to pickup: ${etaMinutes} min).`,
      );
    } else {
      parts.push(
        'Your order is currently READY with a rider assigned, but live rider location is currently unavailable so ETA is missing.',
      );
    }
  } else if (order.status === 'PICKED_UP') {
    if (etaMinutes !== null && riderLocation) {
      parts.push(
        `Your order is currently PICKED_UP and on the way. Latest rider location is (${riderLocation.lat.toFixed(4)}, ${riderLocation.lng.toFixed(4)}), estimated ETA: ${etaMinutes} min.`,
      );
    } else {
      parts.push(
        'Your order is currently PICKED_UP, but live rider location is currently unavailable so ETA is missing.',
      );
    }
  } else if (order.status === 'DELIVERED') {
    parts.push(
      `Your order is DELIVERED${order.delivered_at ? ` (delivered at ${order.delivered_at})` : ''}.`,
    );
  } else if (order.status === 'CANCELLED') {
    parts.push(
      `Your order is CANCELLED${order.cancelled_at ? ` (cancelled at ${order.cancelled_at})` : ''}.`,
    );
  }

  if (
    delay.reason !== 'ON_TIME' &&
    delay.reason !== 'NO_RIDER_AVAILABLE' &&
    delay.reason !== 'PAYMENT_PENDING'
  ) {
    parts.push(`Delay classification: ${delay.reason}.`);
  }

  return parts.join(' ');
}

async function runGeminiWithTools(
  apiKey: string,
  model: string,
  question: string,
  order: SerializedOrder,
  riderLocation: RiderLocationSnapshot | null,
  etaMinutes: number | null,
  delay: DelayClassification,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  const endpoint = buildGeminiEndpoint(model);

  const executeTool = (name: string): Record<string, unknown> => {
    switch (name) {
      case 'getOrder':
        return { order };
      case 'getRiderLocation':
        return {
          rider_location: riderLocation
            ? {
                lat: riderLocation.lat,
                lng: riderLocation.lng,
                last_seen: riderLocation.last_seen,
              }
            : null,
        };
      case 'getEta':
        return { eta_minutes: etaMinutes };
      case 'classifyDelay':
        return { delay };
      default:
        return { error: `Unknown tool: ${name}` };
    }
  };

  const contents: GeminiContent[] = [
    {
      role: 'user',
      parts: [
        {
          text: `Authorized order_id: ${order.id}\nCustomer question: ${question}`,
        },
      ],
    },
  ];

  try {
    for (let turn = 0; turn < MAX_TOOL_TURNS; turn += 1) {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: SUPPORT_SYSTEM_INSTRUCTION }],
          },
          tools: [
            {
              functionDeclarations: SUPPORT_TOOL_DECLARATIONS,
            },
          ],
          contents,
          generationConfig: {
            temperature: 0,
          },
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        let errorBody = '';
        try {
          errorBody = (await res.text()).slice(0, 1000);
        } catch {
          errorBody = '<unreadable response body>';
        }
        throw new Error(`Gemini HTTP ${res.status} (model=${model}): ${errorBody}`);
      }

      const data = (await res.json()) as GeminiResponse;
      const modelContent = data.candidates?.[0]?.content;
      const parts = modelContent?.parts ?? [];
      if (parts.length === 0) {
        throw new Error('Gemini returned empty content');
      }

      const functionCalls = parts.filter((part) => part.functionCall !== undefined);
      if (functionCalls.length === 0) {
        const text = parts
          .map((part) => part.text ?? '')
          .join('')
          .trim();
        if (!text) {
          throw new Error('Gemini returned no text');
        }
        return text;
      }

      contents.push({
        role: 'model',
        parts,
      });

      const responseParts: GeminiPart[] = functionCalls.map((part) => {
        const call = part.functionCall!;
        return {
          functionResponse: {
            name: call.name,
            response: executeTool(call.name),
          },
        };
      });

      contents.push({
        role: 'user',
        parts: responseParts,
      });
    }

    throw new Error('Gemini exceeded maximum tool-calling turns');
  } finally {
    clearTimeout(timer);
  }
}

export interface SupportRouterDeps {
  pool: Pool;
  redis: Redis;
  jwtSecret?: string;
  geminiApiKey?: string;
  geminiModel?: string;
}

export function createSupportRouter(deps: SupportRouterDeps): Router {
  const {
    pool,
    redis,
    jwtSecret,
    geminiApiKey,
    geminiModel = DEFAULT_GEMINI_MODEL,
  } = deps;
  const router = Router();
  const requireAuthMiddleware = createRequireAuth(jwtSecret);
  const supportLimiter = createRateLimiter({
    redis,
    bucket: 'support',
    maxPerMinute: 60,
  });

  router.post(
    '/support/ask',
    requireAuthMiddleware,
    supportLimiter,
    asyncHandler(async (req, res) => {
      const { order_id: orderId, question } = askSupportSchema.parse(req.body);
      const actor = req.actor as AuthenticatedActor;

      const order = await getOrder(pool, orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      if (
        actor.role !== 'admin' &&
        !(actor.role === 'customer' && order.customer_id === actor.id)
      ) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Only the order customer or admin can ask support about this order',
        );
      }

      const riderLocation = await getRiderLocation(redis, order.rider_id);
      const etaMinutes = getEta(order, riderLocation);
      const delay = classifyDelay(order, riderLocation);

      let answer: string;
      if (geminiApiKey) {
        try {
          answer = await runGeminiWithTools(
            geminiApiKey,
            geminiModel,
            question,
            order,
            riderLocation,
            etaMinutes,
            delay,
          );
        } catch (err) {
          console.error('[support] Gemini failed, using grounded template fallback:', err);
          answer = buildTemplateAnswer(order, riderLocation, etaMinutes, delay);
        }
      } else {
        answer = buildTemplateAnswer(order, riderLocation, etaMinutes, delay);
      }

      res.status(200).json({
        answer,
        order_status: order.status,
        eta_minutes: etaMinutes,
        delay_reason: delay.reason,
      });
    }),
  );

  router.get(
    '/orders/:id/delay',
    requireAuthMiddleware,
    requireRole('admin', 'restaurant'),
    asyncHandler(async (req, res) => {
      const orderId = uuidSchema.parse(req.params.id);
      const actor = req.actor as AuthenticatedActor;

      const order = await getOrder(pool, orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Restaurants can only inspect delay classification for their own orders',
        );
      }

      const riderLocation = await getRiderLocation(redis, order.rider_id);
      const delay = classifyDelay(order, riderLocation);

      res.status(200).json(delay);
    }),
  );

  return router;
}

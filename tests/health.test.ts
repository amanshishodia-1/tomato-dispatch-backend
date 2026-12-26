import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';

describe('skeleton HTTP app', () => {
  it('GET /health returns { ok: true }', async () => {
    const app = createApp();
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('returns standard error envelope for unknown routes', async () => {
    const app = createApp();
    const res = await request(app).get('/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found: GET /does-not-exist',
      },
    });
  });

  it('returns INVALID_JSON error envelope for malformed JSON', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"bad":');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body',
      },
    });
  });
});

describe('config loader', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato',
    REDIS_URL: 'redis://localhost:6379',
    JWT_SECRET: 'test-secret',
    PAYMENT_WEBHOOK_SECRET: 'whsec_test',
  };

  it('parses valid environment variables with defaults', () => {
    const parsed = loadConfig(baseEnv);
    expect(parsed.PORT).toBe(3000);
    expect(parsed.ENABLE_EVAL).toBe(false);
    expect(parsed.GEMINI_API_KEY).toBeUndefined();
  });

  it('parses ENABLE_EVAL=false as boolean false and treats empty GEMINI_API_KEY as undefined', () => {
    const parsed = loadConfig({
      ...baseEnv,
      PORT: '4000',
      ENABLE_EVAL: 'false',
      GEMINI_API_KEY: '   ',
    });
    expect(parsed.PORT).toBe(4000);
    expect(parsed.ENABLE_EVAL).toBe(false);
    expect(parsed.GEMINI_API_KEY).toBeUndefined();
  });

  it('parses ENABLE_EVAL=true as boolean true', () => {
    const parsed = loadConfig({
      ...baseEnv,
      ENABLE_EVAL: 'true',
      GEMINI_API_KEY: 'key-123',
    });
    expect(parsed.ENABLE_EVAL).toBe(true);
    expect(parsed.GEMINI_API_KEY).toBe('key-123');
  });

  it('throws when required env vars are missing', () => {
    expect(() => loadConfig({})).toThrow(/Invalid environment configuration/);
  });
});

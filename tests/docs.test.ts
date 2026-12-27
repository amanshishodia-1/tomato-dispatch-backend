import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

describe('OpenAPI docs', () => {
  it('GET /docs/ serves Swagger UI HTML', async () => {
    const app = createApp();
    const res = await request(app).get('/docs/');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('swagger-ui');
  });

  it('GET /docs/openapi.json exposes OpenAPI 3.0.3 with all required paths and schemas', async () => {
    const app = createApp();
    const res = await request(app).get('/docs/openapi.json');

    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
    expect(res.body.components.securitySchemes.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
    expect(res.body.components.schemas.Error).toBeDefined();

    const expectedPaths = [
      '/api/orders',
      '/api/orders/{id}',
      '/api/orders/{id}/status',
      '/api/orders/{id}/track',
      '/api/orders/{id}/delay',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/riders/{id}/offers/{offerId}/reject',
      '/api/payments/webhook',
      '/api/support/ask',
      '/api/eval/actors',
    ];

    for (const p of expectedPaths) {
      expect(res.body.paths[p]).toBeDefined();
    }

    expect(
      res.body.paths['/api/orders/{id}/track'].get.responses['200'].content[
        'text/event-stream'
      ],
    ).toBeDefined();
  });
});

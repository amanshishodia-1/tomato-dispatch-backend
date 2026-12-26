import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    env: {
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-jwt-secret',
      PAYMENT_WEBHOOK_SECRET: 'whsec_test',
      ENABLE_EVAL: 'false',
    },
  },
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../src/app.js';

describe('GET /ready rate limit', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({
      enableRateLimitInTests: true,
      rateLimitNamespace: `reservio:test:health-ready:${process.pid}:`,
    });

    await app.ready();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it('allows 30 requests per minute and rejects the 31st', async () => {
    const statuses: number[] = [];

    for (let index = 0; index < 31; index += 1) {
      const response = await app.inject({
        method: 'GET',
        url: '/ready',
      });

      statuses.push(response.statusCode);
    }

    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

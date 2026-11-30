
import { randomUUID } from 'node:crypto';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from 'vitest';

import type { FastifyInstance } from 'fastify';

import { prisma } from '@reservio/database';
import { buildApp } from '../src/app.js';

const RATE_LIMIT_NAMESPACE =
  `reservio:api:rate-limit:test:${randomUUID()}:`;

const TEST_OPTIONS = {
  enableRateLimitInTests: true,
  rateLimitNamespace: RATE_LIMIT_NAMESPACE,
};

const UNKNOWN_ID = '00000000-0000-4000-8000-000000000001';

const IP_A = '198.51.100.10';
const IP_B = '198.51.100.20';

let app: FastifyInstance | undefined;

const createdTestUserIds = new Set<string>();

async function createTestApp(): Promise<FastifyInstance> {
  const instance = await buildApp(TEST_OPTIONS);
  await instance.ready();
  return instance;
}

function createToken(
  role: 'admin' | 'customer',
  userId: string,
): string {
  if (!app) {
    throw new Error('Test application is not initialized');
  }

  return app.jwt.sign({ sub: userId, role });
}

async function createActiveTestUser(
  role: 'admin' | 'customer',
): Promise<{ id: string }> {
  const user = await prisma.user.create({
    data: {
      email: `rate-limit-${randomUUID()}@example.invalid`,
      passwordHash: 'rate-limit-test-hash',
      fullName: 'Rate Limit Test User',
      role,
      status: 'ACTIVE',
    },
    select: {
      id: true,
    },
  });

  createdTestUserIds.add(user.id);

  return user;
}

async function cleanupTestUsers(): Promise<void> {
  const userIds = [...createdTestUserIds];

  if (userIds.length === 0) {
    return;
  }

  await prisma.refreshToken.deleteMany({
    where: {
      userId: {
        in: userIds,
      },
    },
  });

  await prisma.user.deleteMany({
    where: {
      id: {
        in: userIds,
      },
    },
  });

  for (const userId of userIds) {
    createdTestUserIds.delete(userId);
  }
}

async function inject(options: {
  method: 'GET' | 'POST';
  url: string;
  token?: string;
  payload?: unknown;
  remoteAddress?: string;
}) {
  if (!app) {
    throw new Error('Test application is not initialized');
  }

  return app.inject({
    method: options.method,
    url: options.url,
    ...(options.token && {
      headers: {
        authorization: `Bearer ${options.token}`,
      },
    }),
    ...(options.payload !== undefined && {
      payload: options.payload,
    }),
    ...(options.remoteAddress && {
      remoteAddress: options.remoteAddress,
    }),
  });
}

async function loginRequest() {
  return inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: {
      email: 'rate-limit-test@example.invalid',
      password: 'incorrect-password-123',
    },
  });
}

async function findRateLimitKeys(): Promise<string[]> {
  const { redis } = await import('@reservio/redis');

  const keys: string[] = [];
  let cursor = '0';

  do {
    const [next, batch] = await redis.scan(
      cursor,
      'MATCH',
      `${RATE_LIMIT_NAMESPACE}*`,
      'COUNT',
      100,
    );

    keys.push(...batch);
    cursor = next;
  } while (cursor !== '0');

  return keys;
}

async function cleanupRateLimitKeys(): Promise<void> {
  const { redis } = await import('@reservio/redis');

  let cursor = '0';

  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      `${RATE_LIMIT_NAMESPACE}*`,
      'COUNT',
      100,
    );

    if (keys.length > 0) {
      await redis.del(...keys);
    }

    cursor = next;
  } while (cursor !== '0');
}

async function cleanupRegisteredUser(email: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });

  if (!user) {
    return;
  }

  await prisma.refreshToken.deleteMany({
    where: { userId: user.id },
  });

  await prisma.user.delete({
    where: { id: user.id },
  });
}

describe('API — Rate Limiting', () => {
  beforeAll(async () => {
    await prisma.$connect();

    const { redis } = await import('@reservio/redis');
    await redis.ping();

    app = await createTestApp();
  }, 30_000);

  afterEach(async () => {
    try {
      await cleanupTestUsers();
    } finally {
      await cleanupRateLimitKeys();
    }
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;

      try {
        await cleanupTestUsers();
      } finally {
        await cleanupRateLimitKeys();
      }
    }
  }, 15_000);

  // ---------------------------------------------------------
  // LOGIN
  // ---------------------------------------------------------

  it(
    'blocks the 11th login request and resets after Redis expiry',
    async () => {
      for (let attempt = 1; attempt <= 10; attempt++) {
        const response = await loginRequest();

        expect(response.statusCode).toBe(401);
      }

      const blocked = await loginRequest();

      expect(blocked.statusCode).toBe(429);

      const body = blocked.json();

      expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(body.error.message).toContain('Too many requests');

      expect(typeof body.error.retryAfter).toBe('number');
      expect(Number.isInteger(body.error.retryAfter)).toBe(true);
      expect(body.error.retryAfter).toBeGreaterThan(0);

      const retryAfterHeader = blocked.headers['retry-after'];

      expect(retryAfterHeader).toMatch(/^\d+$/);
      expect(Number(retryAfterHeader)).toBeGreaterThan(0);

      const { redis } = await import('@reservio/redis');
      const keys = await findRateLimitKeys();

      expect(keys.length).toBeGreaterThan(0);

      for (const key of keys) {
        await redis.pexpire(key, 1);
      }

      await app?.close();
      app = undefined;

      await new Promise((resolve) => setTimeout(resolve, 50));

      app = await createTestApp();

      const recovered = await loginRequest();

      expect(recovered.statusCode).toBe(401);
      expect(recovered.json().error.code).toBe('INVALID_CREDENTIALS');
    },
    30_000,
  );

  // ---------------------------------------------------------
  // REGISTRATION
  // ---------------------------------------------------------

  it('blocks the 6th registration request', async () => {
    const email = `rate-limit-${randomUUID()}@example.invalid`;

    try {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const response = await inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email,
            password: 'Valid-password-123',
            fullName: 'Rate Limit Test',
          },
        });

        expect(response.statusCode).toBe(
          attempt === 1 ? 201 : 409,
        );
      }

      const blocked = await inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email,
          password: 'Valid-password-123',
          fullName: 'Rate Limit Test',
        },
      });

      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error.code).toBe('RATE_LIMIT_EXCEEDED');
    } finally {
      await cleanupRegisteredUser(email);
    }
  });

  // ---------------------------------------------------------
  // REFRESH TOKEN
  // ---------------------------------------------------------

  it('blocks the 31st refresh request', async () => {
    for (let attempt = 1; attempt <= 30; attempt++) {
      const response = await inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: {},
      });

      expect(response.statusCode).toBe(401);
    }

    const blocked = await inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: {},
    });

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it(
    'fails closed when Redis is disconnected and recovers after reconnection',
    async () => {
      const { redis } = await import('@reservio/redis');

      expect(redis.status).toBe('ready');

      const disconnected = new Promise<void>((resolve) => {
        redis.once('end', resolve);
      });

      try {
        redis.disconnect();

        await disconnected;

        expect(redis.status).toBe('end');

        const unavailable = await loginRequest();

        expect(unavailable.statusCode).toBe(503);
        expect(unavailable.json().error.code).toBe(
          'RATE_LIMIT_STORE_UNAVAILABLE',
        );
      } finally {
        if (redis.status === 'end') {
          await redis.connect();
        }

        await redis.ping();
      }

      const recovered = await loginRequest();

      expect(recovered.statusCode).toBe(401);
      expect(recovered.json().error.code).toBe('INVALID_CREDENTIALS');
    },
    30_000,
  );

  // ---------------------------------------------------------
  // PUBLIC AVAILABILITY: IP-BASED LIMITING
  // ---------------------------------------------------------

  it(
    'limits public availability requests per IP and isolates different IPs',
    async () => {
      const url =
        `/businesses/${UNKNOWN_ID}` +
        `/locations/${UNKNOWN_ID}` +
        `/resources/${UNKNOWN_ID}` +
        `/services/${UNKNOWN_ID}/availability?date=2030-01-01`;

      // IP A can make 120 requests.
      for (let attempt = 1; attempt <= 120; attempt++) {
        const response = await inject({
          method: 'GET',
          url,
          remoteAddress: IP_A,
        });

        expect(response.statusCode).toBe(404);
      }

      // The 121st request from IP A must be blocked.
      const blockedFromIpA = await inject({
        method: 'GET',
        url,
        remoteAddress: IP_A,
      });

      expect(blockedFromIpA.statusCode).toBe(429);
      expect(blockedFromIpA.json().error.code).toBe(
        'RATE_LIMIT_EXCEEDED',
      );

      // IP B must have an independent bucket.
      const requestFromIpB = await inject({
        method: 'GET',
        url,
        remoteAddress: IP_B,
      });

      expect(requestFromIpB.statusCode).toBe(404);
    },
    30_000,
  );

  // ---------------------------------------------------------
  // AUTHENTICATED USERS: USER-BASED LIMITING
  // ---------------------------------------------------------

  it(
    'uses independent buckets for different users and keeps the same user bucket across IPs',
    async () => {
      const userA = await createActiveTestUser('customer');
      const userB = await createActiveTestUser('customer');

      const userAToken = createToken('customer', userA.id);
      const userBToken = createToken('customer', userB.id);

      // User A consumes their own quota from IP A.
      for (let attempt = 1; attempt <= 60; attempt++) {
        const response = await inject({
          method: 'GET',
          url: '/bookings/mine',
          token: userAToken,
          remoteAddress: IP_A,
        });

        expect(response.statusCode).toBe(200);
      }

      // User B uses the same IP but has an independent quota.
      const userBResponse = await inject({
        method: 'GET',
        url: '/bookings/mine',
        token: userBToken,
        remoteAddress: IP_A,
      });

      expect(userBResponse.statusCode).toBe(200);

      // User A must remain blocked even when changing IP.
      const userAFromAnotherIp = await inject({
        method: 'GET',
        url: '/bookings/mine',
        token: userAToken,
        remoteAddress: IP_B,
      });

      expect(userAFromAnotherIp.statusCode).toBe(429);
      expect(userAFromAnotherIp.json().error.code).toBe(
        'RATE_LIMIT_EXCEEDED',
      );
    },
    30_000,
  );

  // ---------------------------------------------------------
  // BOOKING TRANSITIONS: ENDPOINT-BASED LIMITING
  // ---------------------------------------------------------

  it(
    'applies independent booking transition limits per endpoint for the same admin',
    async () => {
      const bookingId = randomUUID();
      const adminUser = await createActiveTestUser('admin');

      const adminToken = createToken('admin', adminUser.id);

      const routes = [
        {
          url: `/bookings/${bookingId}/confirm`,
        },
        {
          url: `/bookings/${bookingId}/cancel`,
          payload: {},
        },
        {
          url: `/bookings/${bookingId}/complete`,
        },
        {
          url: `/bookings/${bookingId}/no-show`,
        },
      ];

      // All endpoints use the same authenticated admin.
      // Redis keys are intentionally NOT cleared between endpoints.
      for (const route of routes) {
        for (let attempt = 1; attempt <= 20; attempt++) {
          const response = await inject({
            method: 'POST',
            url: route.url,
            token: adminToken,
            ...(route.payload !== undefined && {
              payload: route.payload,
            }),
          });

          // The booking does not exist, but the request must
          // pass authentication and rate limiting first.
          expect(response.statusCode).toBe(404);
        }

        const blocked = await inject({
          method: 'POST',
          url: route.url,
          token: adminToken,
          ...(route.payload !== undefined && {
            payload: route.payload,
          }),
        });

        expect(blocked.statusCode).toBe(429);
        expect(blocked.json().error.code).toBe(
          'RATE_LIMIT_EXCEEDED',
        );
      }
    },
    30_000,
  );
});

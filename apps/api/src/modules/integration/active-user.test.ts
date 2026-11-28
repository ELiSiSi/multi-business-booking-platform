
import { randomUUID } from 'node:crypto';

import Fastify, { type FastifyInstance } from 'fastify';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { prisma } from '@reservio/database';

import registerAuth from '../../plugins/auth.js';
import registerErrorHandler from '../../plugins/error-handler.js';

const TEST_PREFIX = 'test-active-user-';

const UNAUTHENTICATED = 'UNAUTHENTICATED';
const FORBIDDEN = 'FORBIDDEN';
const INTERNAL_ERROR = 'INTERNAL_ERROR';

type UserRole = 'admin' | 'customer';

describe('Active user authentication and current role (integration)', () => {
  let app: FastifyInstance;
  let userId: string;

  async function cleanUsers(): Promise<void> {
    await prisma.refreshToken.deleteMany({
      where: {
        user: {
          email: {
            startsWith: TEST_PREFIX,
          },
        },
      },
    });

    await prisma.user.deleteMany({
      where: {
        email: {
          startsWith: TEST_PREFIX,
        },
      },
    });
  }

  function createToken(
    role: UserRole,
    subject = userId,
    expiresIn?: number,
  ): string {
    const payload = {
      sub: subject,
      role,
    };

    return expiresIn === undefined
      ? app.jwt.sign(payload)
      : app.jwt.sign(payload, { expiresIn });
  }

  function authorization(
    role: UserRole,
    subject = userId,
  ): {
    authorization: string;
  } {
    return {
      authorization: `Bearer ${createToken(role, subject)}`,
    };
  }

  async function getProfile(
    headers?: Record<string, string>,
  ) {
    return app.inject({
      method: 'GET',
      url: '/profile',
      ...(headers && { headers }),
    });
  }

  async function getAdmin(
    headers?: Record<string, string>,
  ) {
    return app.inject({
      method: 'GET',
      url: '/admin',
      ...(headers && { headers }),
    });
  }

  function expectUnauthenticated(response: {
    statusCode: number;
    json: () => {
      error: {
        code: string;
      };
    };
  }): void {
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe(UNAUTHENTICATED);
  }

  function expectForbidden(response: {
    statusCode: number;
    json: () => {
      error: {
        code: string;
      };
    };
  }): void {
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe(FORBIDDEN);
  }

  beforeAll(async () => {
    await prisma.$connect();

    app = Fastify({
      logger: false,
    });

    await app.register(registerAuth);
    await app.register(registerErrorHandler);

    await app.register(async (routes) => {
      routes.get(
        '/profile',
        {
          preHandler: routes.authenticate,
        },
        async (request) => ({
          userId: request.actor.userId,
          role: request.actor.role,
        }),
      );

      routes.get(
        '/admin',
        {
          preHandler: routes.requireRole('admin'),
        },
        async () => ({
          success: true,
        }),
      );
    });

    await app.ready();
  });

  beforeEach(async () => {
    await cleanUsers();

    const user = await prisma.user.create({
      data: {
        email: `${TEST_PREFIX}${randomUUID()}@example.com`,
        passwordHash: 'integration-test-hash',
        fullName: 'Active User Test',
        role: 'customer',
        status: 'ACTIVE',
      },
    });

    userId = user.id;
  });

  afterAll(async () => {
    try {
      if (app) {
        await app.close();
      }
    } finally {
      try {
        await cleanUsers();
      } finally {
        await prisma.$disconnect();
      }
    }
  });

  // ---------------------------------------------------------
  // 1. ACTIVE USER AUTHENTICATION
  // ---------------------------------------------------------

  it('authenticates an active user and returns the current database role', async () => {
    const response = await getProfile(
      authorization('customer'),
    );

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      userId,
      role: 'customer',
    });
  });

  it('uses the current database role instead of the JWT role', async () => {
    // The token claims that the user is an admin.
    const headers = authorization('admin');

    // The actual database role is customer.
    const response = await getProfile(headers);

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      userId,
      role: 'customer',
    });
  });

  // ---------------------------------------------------------
  // 2. ACCOUNT STATUS
  // ---------------------------------------------------------

  it('rejects a suspended account even when its JWT is valid', async () => {
    await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'SUSPENDED',
      },
    });

    const response = await getProfile(
      authorization('customer'),
    );

    expectUnauthenticated(response);
  });

  it('rejects an account that is suspended after token issuance', async () => {
    // Issue a valid token while the account is active.
    const headers = authorization('customer');

    // Suspend the account after issuing the token.
    await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'SUSPENDED',
      },
    });

    // The old token must no longer authenticate.
    const response = await getProfile(headers);

    expectUnauthenticated(response);
  });

  it('rejects a suspended admin before checking admin permissions', async () => {
    await prisma.user.update({
      where: { id: userId },
      data: {
        role: 'admin',
        status: 'SUSPENDED',
      },
    });

    const response = await getAdmin(
      authorization('admin'),
    );

    expectUnauthenticated(response);
  });

  it('allows the same token again after an account is reactivated', async () => {
    const headers = authorization('customer');

    await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'SUSPENDED',
      },
    });

    const suspendedResponse = await getProfile(headers);

    expectUnauthenticated(suspendedResponse);

    await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'ACTIVE',
      },
    });

    const reactivatedResponse = await getProfile(headers);

    expect(reactivatedResponse.statusCode).toBe(200);

    expect(reactivatedResponse.json()).toEqual({
      userId,
      role: 'customer',
    });
  });

  it('rejects a user that no longer exists', async () => {
    const headers = authorization('customer');

    await prisma.user.delete({
      where: { id: userId },
    });

    const response = await getProfile(headers);

    expectUnauthenticated(response);
  });

  it('rejects a valid token containing an unknown user ID', async () => {
    const unknownUserId = randomUUID();

    const response = await getProfile(
      authorization('customer', unknownUserId),
    );

    expectUnauthenticated(response);
  });

  // ---------------------------------------------------------
  // 3. CURRENT DATABASE ROLE AND AUTHORIZATION
  // ---------------------------------------------------------

  it('removes admin access after the database role is downgraded', async () => {
    await prisma.user.update({
      where: { id: userId },
      data: {
        role: 'admin',
      },
    });

    // The token contains the old admin role.
    const headers = authorization('admin');

    // The database role is changed after the token is issued.
    await prisma.user.update({
      where: { id: userId },
      data: {
        role: 'customer',
      },
    });

    const response = await getAdmin(headers);

    expectForbidden(response);
  });

  it('grants admin access after the database role is upgraded', async () => {
    // Issue a token while the account is still a customer.
    const headers = authorization('customer');

    await prisma.user.update({
      where: { id: userId },
      data: {
        role: 'admin',
      },
    });

    // The same old token now uses the current database role.
    const response = await getAdmin(headers);

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      success: true,
    });
  });

  it('does not grant admin access to a customer using an admin JWT claim', async () => {
    const response = await getAdmin(
      authorization('admin'),
    );

    expectForbidden(response);
  });

  it('continues to allow an admin whose current database role is admin', async () => {
    await prisma.user.update({
      where: { id: userId },
      data: {
        role: 'admin',
      },
    });

    const response = await getAdmin(
      authorization('customer'),
    );

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      success: true,
    });
  });

  // ---------------------------------------------------------
  // 4. MISSING OR INVALID AUTHORIZATION HEADER
  // ---------------------------------------------------------

  it('rejects a request without an Authorization header', async () => {
    const response = await getProfile();

    expectUnauthenticated(response);
  });

  it('rejects an unsupported Authorization scheme', async () => {
    const response = await getProfile({
      authorization: `Basic ${randomUUID()}`,
    });

    expectUnauthenticated(response);
  });

  it('rejects a Bearer header without a token', async () => {
    const response = await getProfile({
      authorization: 'Bearer',
    });

    expectUnauthenticated(response);
  });

  it('rejects a malformed JWT', async () => {
    const response = await getProfile({
      authorization: 'Bearer this-is-not-a-valid-jwt',
    });

    expectUnauthenticated(response);
  });

  it('rejects a JWT with an invalid signature', async () => {
    const token = createToken('customer');

    const [header, payload, signature] = token.split('.');

    const tamperedToken = `${header}.${payload}.${signature}invalid`;

    const response = await getProfile({
      authorization: `Bearer ${tamperedToken}`,
    });

    expectUnauthenticated(response);
  });

  it('rejects an expired JWT', async () => {
    const expiredToken = createToken(
      'customer',
      userId,
      1,
    );

    // Wait until the one-second token expires.
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const response = await getProfile({
      authorization: `Bearer ${expiredToken}`,
    });

    expectUnauthenticated(response);
  });

  // ---------------------------------------------------------
  // 5. DATABASE FAILURE HANDLING AND MOCK RESTORATION
  // ---------------------------------------------------------

  it('does not convert database failures into authentication or authorization errors', async () => {
    const originalFindUnique = prisma.user.findUnique;

    const userDelegate = prisma.user as unknown as {
      findUnique: typeof originalFindUnique;
    };

    userDelegate.findUnique = vi
      .fn()
      .mockRejectedValue(
        new Error('database unavailable'),
      ) as unknown as typeof originalFindUnique;

    try {
      const profileResponse = await getProfile(
        authorization('customer'),
      );

      expect(profileResponse.statusCode).toBe(500);

      expect(profileResponse.json().error.code).toBe(
        INTERNAL_ERROR,
      );

      const adminResponse = await getAdmin(
        authorization('admin'),
      );

      expect(adminResponse.statusCode).toBe(500);

      expect(adminResponse.json().error.code).toBe(
        INTERNAL_ERROR,
      );
    } finally {
      // Restore the original Prisma delegate method.
      userDelegate.findUnique = originalFindUnique;
    }

    // The actual Prisma delegate must still work after restoration.
    expect(typeof prisma.user.findUnique).toBe('function');

    const restoredUser = await prisma.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        id: true,
      },
    });

    expect(restoredUser).not.toBeNull();
    expect(restoredUser?.id).toBe(userId);
  });
});

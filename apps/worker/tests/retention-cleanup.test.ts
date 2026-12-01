import { randomUUID } from 'node:crypto';

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from 'vitest';

import { prisma } from '@reservio/database';

import {
  IDEMPOTENCY_RETENTION_MS,
  REFRESH_TOKEN_RETENTION_GRACE_MS,
} from '@reservio/shared';

import { runIdempotencyCleanup } from '../src/jobs/idempotency-cleanup.job.js';
import { runRefreshTokenCleanup } from '../src/jobs/refresh-token-cleanup.job.js';

const DAY = 24 * 60 * 60 * 1000;

const actorId = randomUUID();
const familyIds: string[] = [];

let userId: string | undefined;

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * DAY);
}

function daysFromNow(days: number): Date {
  return new Date(Date.now() + days * DAY);
}

interface RefreshTokenFixture {
  expiresAt: Date;
  revokedAt: Date | null;
}

async function createRefreshFamily(
  tokens: RefreshTokenFixture[],
): Promise<string> {
  if (!userId) {
    throw new Error('Cleanup test user is not initialized');
  }

  const familyId = randomUUID();
  familyIds.push(familyId);

  await prisma.refreshToken.createMany({
    data: tokens.map((token, index) => ({
      userId,
      familyId,
      tokenHash: `worker-cleanup-${familyId}-${index}`,
      expiresAt: token.expiresAt,
      revokedAt: token.revokedAt,
      userAgent: 'worker-retention-cleanup-test',
    })),
  });

  return familyId;
}

async function familyCount(familyId: string): Promise<number> {
  return prisma.refreshToken.count({
    where: { familyId },
  });
}

beforeAll(async () => {
  const user = await prisma.user.create({
    data: {
      email: `worker-retention-${randomUUID()}@test.local`,
      passwordHash: 'unused-test-hash',
      fullName: 'Worker Retention Test',
      role: 'customer',
    },
    select: { id: true },
  });

  userId = user.id;
});

afterAll(async () => {
  await prisma.idempotencyKey.deleteMany({
    where: { actorId },
  });

  if (familyIds.length > 0) {
    await prisma.refreshToken.deleteMany({
      where: {
        familyId: { in: familyIds },
      },
    });
  }

  if (userId) {
    await prisma.user.deleteMany({
      where: { id: userId },
    });
  }
});

describe('Idempotency retention cleanup', () => {
  it('deletes expired records and preserves records within retention', async () => {
    const now = new Date();

    const expiredKey = `expired-${randomUUID()}`;
    const recentKey = `recent-${randomUUID()}`;

    await prisma.idempotencyKey.createMany({
      data: [
        {
          actorId,
          key: expiredKey,
          endpoint: 'POST /bookings',
          requestHash: 'a'.repeat(64),
          responseBody: { bookingId: randomUUID() },
          statusCode: 201,
          createdAt: new Date(
            now.getTime() - IDEMPOTENCY_RETENTION_MS - DAY,
          ),
        },
        {
          actorId,
          key: recentKey,
          endpoint: 'POST /bookings',
          requestHash: 'b'.repeat(64),
          responseBody: { bookingId: randomUUID() },
          statusCode: 201,
          createdAt: new Date(
            now.getTime() - IDEMPOTENCY_RETENTION_MS + DAY,
          ),
        },
      ],
    });

    const result = await runIdempotencyCleanup({
      now,
      actorId,
    });

    expect(result.deleted).toBe(1);

    const expired = await prisma.idempotencyKey.findUnique({
      where: {
        actorId_key: { actorId, key: expiredKey },
      },
    });

    const recent = await prisma.idempotencyKey.findUnique({
      where: {
        actorId_key: { actorId, key: recentKey },
      },
    });

    expect(expired).toBeNull();
    expect(recent).not.toBeNull();

    // Re-running cleanup must be safe.
    const secondRun = await runIdempotencyCleanup({
      now,
      actorId,
    });

    expect(secondRun.deleted).toBe(0);
  });
});

describe('Refresh token family retention cleanup', () => {
  it('deletes fully expired families and preserves active or recently revoked families', async () => {
    const now = new Date();

    const cutoff = new Date(
      now.getTime() - REFRESH_TOKEN_RETENTION_GRACE_MS,
    );

    // Both tokens are beyond the grace period.
    const expiredFamily = await createRefreshFamily([
      {
        expiresAt: daysAgo(90),
        revokedAt: daysAgo(85),
      },
      {
        expiresAt: new Date(cutoff.getTime() - DAY),
        revokedAt: null,
      },
    ]);

    // An expired, never-revoked token is also eligible.
    const expiredUnrevokedFamily = await createRefreshFamily([
      {
        expiresAt: new Date(cutoff.getTime() - 2 * DAY),
        revokedAt: null,
      },
    ]);

    // An active replacement protects the entire family.
    const activeFamily = await createRefreshFamily([
      {
        expiresAt: daysAgo(90),
        revokedAt: daysAgo(85),
      },
      {
        expiresAt: daysFromNow(5),
        revokedAt: null,
      },
    ]);

    // A recent revocation protects the entire family.
    const recentlyRevokedFamily = await createRefreshFamily([
      {
        expiresAt: daysAgo(90),
        revokedAt: daysAgo(5),
      },
    ]);

    // Expiration is inside the 30-day grace period.
    const withinGraceFamily = await createRefreshFamily([
      {
        expiresAt: daysAgo(20),
        revokedAt: null,
      },
    ]);

    const result = await runRefreshTokenCleanup({
      now,
      familyIds,
    });

    expect(result.deletedFamilies).toBe(2);
    expect(result.deletedTokens).toBe(3);

    expect(await familyCount(expiredFamily)).toBe(0);
    expect(await familyCount(expiredUnrevokedFamily)).toBe(0);

    expect(await familyCount(activeFamily)).toBe(2);
    expect(await familyCount(recentlyRevokedFamily)).toBe(1);
    expect(await familyCount(withinGraceFamily)).toBe(1);

    const secondRun = await runRefreshTokenCleanup({
      now,
      familyIds,
    });

    expect(secondRun.deletedFamilies).toBe(0);
    expect(secondRun.deletedTokens).toBe(0);
  });
});

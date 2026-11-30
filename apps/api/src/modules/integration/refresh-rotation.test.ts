
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@reservio/database';

import {
  Argon2PasswordHasher,
  generateRefreshToken,
} from '../identity/use-cases/_support.js';
import { InvalidRefreshTokenError } from '../identity/use-cases/identity.errors.js';
import { RefreshTokenUseCase } from '../identity/use-cases/refresh-token.use-case.js';
import { UserRepository } from '../identity/repositories/user.repository.js';
import { RefreshTokenRepository } from '../identity/repositories/refresh-token.repository.js';

const TEST_PREFIX = 'test-rotate-';

describe('RefreshTokenUseCase — concurrent rotation (integration)', () => {
  const users = new UserRepository();
  const tokens = new RefreshTokenRepository();
  const hasher = new Argon2PasswordHasher();
  const useCase = new RefreshTokenUseCase(users, tokens);

  let userId: string;
  let tokenId: string;
  let rawToken: string;
  let familyId: string;

  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await prisma.refreshToken.deleteMany({
      where: { user: { email: { startsWith: TEST_PREFIX } } },
    });

    await prisma.user.deleteMany({
      where: { email: { startsWith: TEST_PREFIX } },
    });

    const user = await prisma.user.create({
      data: {
        email: `${TEST_PREFIX}${Date.now()}-${randomUUID()}@example.com`,
        passwordHash: await hasher.hash('pw'),
        fullName: 'Rotate Test',
        role: 'customer',
        status: 'ACTIVE',
      },
    });

    userId = user.id;
    familyId = randomUUID();

    const fresh = generateRefreshToken();
    rawToken = fresh.raw;

    const row = await prisma.refreshToken.create({
      data: {
        userId,
        familyId,
        tokenHash: fresh.hash,
        expiresAt: fresh.expiresAt,
      },
    });

    tokenId = row.id;
  });

  afterAll(async () => {
    await prisma.refreshToken.deleteMany({
      where: { user: { email: { startsWith: TEST_PREFIX } } },
    });

    await prisma.user.deleteMany({
      where: { email: { startsWith: TEST_PREFIX } },
    });

    await prisma.$disconnect();
  });

  it('two concurrent refreshes of the same token → only one succeeds', async () => {
    const results = await Promise.allSettled([
      useCase.execute({ rawRefreshToken: rawToken }),
      useCase.execute({ rawRefreshToken: rawToken }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const rejection = rejected[0] as PromiseRejectedResult;
    expect(rejection.reason).toBeInstanceOf(InvalidRefreshTokenError);
  });

  it('after concurrent reuse: the entire family is revoked', async () => {
    await Promise.allSettled([
      useCase.execute({ rawRefreshToken: rawToken }),
      useCase.execute({ rawRefreshToken: rawToken }),
    ]);

    const all = await prisma.refreshToken.findMany({
      where: { familyId },
    });

    expect(all).toHaveLength(2);
    expect(all.every((token) => token.revokedAt !== null)).toBe(true);

    const old = all.find((token) => token.id === tokenId);

    expect(old).toBeDefined();
    expect(old!.replacedById).not.toBeNull();
  });

  it('sequential reuse of the old token revokes its active replacement', async () => {
    const { newRefreshToken } = await useCase.execute({
      rawRefreshToken: rawToken,
    });

    const beforeReuse = await prisma.refreshToken.findMany({
      where: { familyId },
    });

    expect(beforeReuse).toHaveLength(2);
    expect(
      beforeReuse.some((token) => token.revokedAt === null),
    ).toBe(true);

    await expect(
      useCase.execute({ rawRefreshToken: rawToken }),
    ).rejects.toBeInstanceOf(InvalidRefreshTokenError);

    await expect(
      useCase.execute({ rawRefreshToken: newRefreshToken }),
    ).rejects.toBeInstanceOf(InvalidRefreshTokenError);

    const afterReuse = await prisma.refreshToken.findMany({
      where: { familyId },
    });

    expect(afterReuse).toHaveLength(2);
    expect(afterReuse.every((token) => token.revokedAt !== null)).toBe(true);
  });

  it('the returned replacement token can be used for the next refresh', async () => {
    const { newRefreshToken } = await useCase.execute({
      rawRefreshToken: rawToken,
    });

    const second = await useCase.execute({
      rawRefreshToken: newRefreshToken,
    });

    expect(second.user.id).toBe(userId);
    expect(second.newRefreshToken).toBeTruthy();

    const all = await prisma.refreshToken.findMany({
      where: { familyId },
    });

    expect(all).toHaveLength(3);
    expect(all.every((token) => token.familyId === familyId)).toBe(true);
  });

  it('10 concurrent refreshes → exactly 1 succeeds, 9 fail', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        useCase.execute({ rawRefreshToken: rawToken }),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(9);

    expect(
      rejected.every(
        (r) =>
          (r as PromiseRejectedResult).reason instanceof
          InvalidRefreshTokenError,
      ),
    ).toBe(true);

    const all = await prisma.refreshToken.findMany({
      where: { familyId },
    });

    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(all.every((token) => token.revokedAt !== null)).toBe(true);
  });
});

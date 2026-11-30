
import { createHash, randomUUID } from 'node:crypto';

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import type { FastifyInstance } from 'fastify';

import { prisma, type User } from '@reservio/database';
import { redis } from '@reservio/redis';

import { buildApp } from '../src/app.js';

import { LoginAttemptRepository } from '../src/modules/identity/repositories/login-attempt.repository.js';

import { LoginUseCase } from '../src/modules/identity/use-cases/login.use-case.js';

import { InvalidCredentialsError } from '../src/modules/identity/use-cases/identity.errors.js';

import type { LoginAttemptStore } from '../src/modules/identity/use-cases/login-attempt-store.port.js';

import type { PasswordHasher } from '../src/modules/identity/use-cases/_support.js';

import type { UserRepository } from '../src/modules/identity/repositories/user.repository.js';

const password = 'Valid-password-123';

const trackedEmails = new Set<string>();

function createEmail(prefix: string): string {
  const value = `${prefix}-${randomUUID()}@example.invalid`;

  trackedEmails.add(value.trim().toLowerCase());

  return value;
}

const email = createEmail('login-lockout');

const rateLimitNamespace =
  `reservio:api:login-lockout:test:${randomUUID()}:`;

const appOptions = {
  enableRateLimitInTests: true,
  rateLimitNamespace,
};

const repository = new LoginAttemptRepository();

let app: FastifyInstance | undefined;
let userId: string | undefined;

let ipSequence = 20;

function nextTestIp(): string {
  const value = ipSequence++;

  return `198.51.100.${value}`;
}

function getRedisKeys(inputEmail: string): {
  attempts: string;
  lock: string;
  hash: string;
} {
  const normalizedEmail = inputEmail.trim().toLowerCase();

  const hash = createHash('sha256')
    .update(normalizedEmail)
    .digest('hex');

  const baseKey =
    `reservio:identity:login-attempts:v1:{${hash}}`;

  return {
    attempts: `${baseKey}:attempts`,
    lock: `${baseKey}:lock`,
    hash,
  };
}

async function getLockCounter(targetEmail: string): Promise<number> {
  const { attempts } = getRedisKeys(targetEmail);

  return Number((await redis.get(attempts)) ?? 0);
}

async function login(
  loginEmail: string,
  loginPassword: string,
  remoteAddress = nextTestIp(),
) {
  if (!app) {
    throw new Error('Test application is not initialized.');
  }

  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress,
    payload: {
      email: loginEmail,
      password: loginPassword,
    },
  });
}

async function waitForKeyToDisappear(
  key: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const exists = await redis.exists(key);

    if (exists === 0) {
      return;
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }

  throw new Error(`Redis key did not expire: ${key}`);
}

async function expireLockEarly(
  targetEmail: string,
): Promise<void> {
  const { lock } = getRedisKeys(targetEmail);

  const changed = await redis.pexpire(lock, 25);

  expect(changed).toBe(1);

  await waitForKeyToDisappear(lock);
}

describe('API — Account Login Lockout', () => {
  beforeAll(async () => {
    await redis.ping();

    app = await buildApp(appOptions);
    await app.ready();

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email,
        password,
        fullName: 'Login Lockout Test',
      },
    });

    expect(response.statusCode).toBe(201);

    userId = response.json().user.id;
  }, 30_000);

  afterAll(async () => {
    try {
      await Promise.all(
        [...trackedEmails].map((trackedEmail) =>
          repository.reset(trackedEmail),
        ),
      );
    } finally {
      if (app) {
        await app.close();
        app = undefined;
      }

      if (userId) {
        await prisma.refreshToken.deleteMany({
          where: { userId },
        });

        await prisma.user.deleteMany({
          where: { id: userId },
        });
      }
    }
  }, 30_000);

  // -------------------------------------------------------
  // 1. Threshold boundary and successful login reset
  // -------------------------------------------------------

  it('does not lock before the fifth failure and clears attempts after valid login', async () => {
    await repository.reset(email);

    const ip = nextTestIp();

    for (let attempt = 1; attempt <= 4; attempt++) {
      const response = await login(
        email,
        'Wrong-password-123',
        ip,
      );

      expect(response.statusCode).toBe(401);

      expect(response.json().error.code).toBe(
        'INVALID_CREDENTIALS',
      );
    }

    expect(await repository.getLockSeconds(email)).toBe(0);

    const { attempts, lock } = getRedisKeys(email);

    expect(await redis.get(attempts)).toBe('4');
    expect(await redis.exists(lock)).toBe(0);

    const successfulLogin = await login(email, password, ip);

    expect(successfulLogin.statusCode).toBe(200);
    expect(successfulLogin.json().accessToken).toBeTruthy();

    expect(await redis.exists(attempts)).toBe(0);
    expect(await redis.exists(lock)).toBe(0);
  });

  // -------------------------------------------------------
  // 2. Fifth failure activates the lock
  // -------------------------------------------------------

  it('locks the account after exactly five failed attempts', async () => {
    await repository.reset(email);

    const ip = nextTestIp();

    let firstFailure:
      | Awaited<ReturnType<typeof login>>
      | undefined;

    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await login(
        email,
        'Wrong-password-123',
        ip,
      );

      expect(response.statusCode).toBe(401);

      expect(response.json().error.code).toBe(
        'INVALID_CREDENTIALS',
      );

      firstFailure ??= response;
    }

    const blockedCorrectLogin = await login(email, password, ip);

    expect(blockedCorrectLogin.statusCode).toBe(401);

    expect(blockedCorrectLogin.json().error).toEqual(
      firstFailure?.json().error,
    );

    expect(await repository.getLockSeconds(email))
      .toBeGreaterThan(0);

    const { attempts, lock } = getRedisKeys(email);

    expect(await redis.get(attempts)).toBe('5');
    expect(await redis.pttl(lock)).toBeGreaterThan(0);
  });

  // -------------------------------------------------------
  // 3. Natural TTL expiration
  // -------------------------------------------------------

  it('unlocks automatically after lock TTL expires without deleting the attempt counter', async () => {
    await repository.reset(email);

    const ip = nextTestIp();

    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await login(
        email,
        'Wrong-password-123',
        ip,
      );

      expect(response.statusCode).toBe(401);
    }

    const { attempts, lock } = getRedisKeys(email);

    expect(await redis.get(attempts)).toBe('5');
    expect(await redis.pttl(lock)).toBeGreaterThan(0);

    const attemptTtl = await redis.ttl(attempts);

    expect(attemptTtl).toBeGreaterThan(86_000);
    expect(attemptTtl).toBeLessThanOrEqual(86_400);

    await expireLockEarly(email);

    expect(await redis.exists(lock)).toBe(0);
    expect(await redis.get(attempts)).toBe('5');

    expect(await repository.getLockSeconds(email)).toBe(0);

    const successfulLogin = await login(email, password, ip);

    expect(successfulLogin.statusCode).toBe(200);
    expect(successfulLogin.json().accessToken).toBeTruthy();

    expect(await redis.exists(attempts)).toBe(0);
    expect(await redis.exists(lock)).toBe(0);
  });

  // -------------------------------------------------------
  // 4. Progressive lockout: 60 / 300 / 900 seconds
  // -------------------------------------------------------

  it('enforces progressive lockout at 5, 10, 15, 20 and 25 failures', async () => {
    const progressiveEmail = createEmail('progressive-lockout');

    const tiers = [
      { attempts: 5, seconds: 60 },
      { attempts: 10, seconds: 300 },
      { attempts: 15, seconds: 900 },
      { attempts: 20, seconds: 900 },
      { attempts: 25, seconds: 900 },
    ];

    const { attempts, lock } = getRedisKeys(progressiveEmail);

    for (const tier of tiers) {
      for (
        let attempt = tier.attempts - 4;
        attempt <= tier.attempts;
        attempt++
      ) {
        const state = await repository.recordFailure(
          progressiveEmail,
        );

        expect(state.attempts).toBe(attempt);

        if (attempt < tier.attempts) {
          expect(state.lockSeconds).toBe(0);
          expect(state.newlyLocked).toBe(false);
        } else {
          expect(state.lockSeconds).toBe(tier.seconds);
          expect(state.newlyLocked).toBe(true);

          const ttlMs = await redis.pttl(lock);

          expect(ttlMs).toBeGreaterThan(
            tier.seconds * 1000 - 5_000,
          );

          expect(ttlMs).toBeLessThanOrEqual(
            tier.seconds * 1000,
          );

          expect(await redis.get(attempts)).toBe(
            String(tier.attempts),
          );

          const blockedAttempt =
            await repository.recordFailure(progressiveEmail);

          expect(blockedAttempt.attempts).toBe(tier.attempts);

          expect(blockedAttempt.lockSeconds).toBeGreaterThan(0);

          expect(blockedAttempt.newlyLocked).toBe(false);

          expect(await redis.get(attempts)).toBe(
            String(tier.attempts),
          );

          if (tier.attempts < 25) {
            await expireLockEarly(progressiveEmail);

            expect(await redis.exists(lock)).toBe(0);

            expect(await redis.get(attempts)).toBe(
              String(tier.attempts),
            );

            expect(
              await repository.getLockSeconds(progressiveEmail),
            ).toBe(0);
          }
        }
      }
    }

    expect(await redis.get(attempts)).toBe('25');

    expect(await repository.getLockSeconds(progressiveEmail))
      .toBeGreaterThan(0);
  });

  // -------------------------------------------------------
  // 5. Cross-IP / distributed attack protection
  // -------------------------------------------------------

  it('locks the same account after failures from five different IP addresses', async () => {
    await repository.reset(email);

    const attackerIps = Array.from(
      { length: 5 },
      () => nextTestIp(),
    );

    for (const attackerIp of attackerIps) {
      const response = await login(
        email,
        'Wrong-password-123',
        attackerIp,
      );

      expect(response.statusCode).toBe(401);

      expect(response.json().error.code).toBe(
        'INVALID_CREDENTIALS',
      );
    }

    expect(await repository.getLockSeconds(email))
      .toBeGreaterThan(0);

    const sixthIp = nextTestIp();

    const correctLoginFromDifferentIp = await login(
      email,
      password,
      sixthIp,
    );

    expect(correctLoginFromDifferentIp.statusCode).toBe(401);

    expect(correctLoginFromDifferentIp.json().error.code).toBe(
      'INVALID_CREDENTIALS',
    );

    expect(await getLockCounter(email)).toBe(5);
  });

  // -------------------------------------------------------
  // 6. No account enumeration
  // -------------------------------------------------------

  it('returns identical authentication errors for existing and unknown emails', async () => {
    await repository.reset(email);

    const unknownEmail = createEmail('unknown-account');

    const knownResponse = await login(
      email,
      'Wrong-password-123',
      nextTestIp(),
    );

    const unknownResponse = await login(
      unknownEmail,
      'Wrong-password-123',
      nextTestIp(),
    );

    expect(knownResponse.statusCode).toBe(401);
    expect(unknownResponse.statusCode).toBe(401);

    expect(knownResponse.json().error.code).toBe(
      'INVALID_CREDENTIALS',
    );

    expect(unknownResponse.json().error.code).toBe(
      'INVALID_CREDENTIALS',
    );

    expect(knownResponse.json().error.message).toBe(
      unknownResponse.json().error.message,
    );
  });

  // -------------------------------------------------------
  // 7. Email normalization and hashed Redis keys
  // -------------------------------------------------------

  it('normalizes emails and never stores plaintext email in Redis keys', async () => {
    const rawEmail =
      `  MiXeD-${randomUUID()}@Example.Invalid `;

    const normalizedEmail = rawEmail.trim().toLowerCase();

    trackedEmails.add(normalizedEmail);

    for (let attempt = 1; attempt <= 5; attempt++) {
      await repository.recordFailure(rawEmail);
    }

    const keys = getRedisKeys(normalizedEmail);

    expect(await redis.get(keys.attempts)).toBe('5');

    expect(await repository.getLockSeconds(normalizedEmail))
      .toBeGreaterThan(0);

    expect(keys.attempts).toContain(`{${keys.hash}}`);
    expect(keys.lock).toContain(`{${keys.hash}}`);

    expect(keys.attempts).not.toContain(normalizedEmail);
    expect(keys.lock).not.toContain(normalizedEmail);

    expect(keys.attempts).toContain(':attempts');
    expect(keys.lock).toContain(':lock');
  });

  // -------------------------------------------------------
  // 8. Account isolation
  // -------------------------------------------------------

  it('keeps lockout counters isolated between different accounts', async () => {
    const firstEmail = createEmail('isolated-account-a');
    const secondEmail = createEmail('isolated-account-b');

    for (let attempt = 1; attempt <= 5; attempt++) {
      await repository.recordFailure(firstEmail);
    }

    expect(await repository.getLockSeconds(firstEmail))
      .toBeGreaterThan(0);

    expect(await repository.getLockSeconds(secondEmail)).toBe(0);

    const secondAccountFailure =
      await repository.recordFailure(secondEmail);

    expect(secondAccountFailure.attempts).toBe(1);
    expect(secondAccountFailure.lockSeconds).toBe(0);

    expect(await repository.getLockSeconds(firstEmail))
      .toBeGreaterThan(0);
  });

  // -------------------------------------------------------
  // 9. High-concurrency atomicity
  // -------------------------------------------------------

  it('atomically limits 250 concurrent failures to one lock threshold', async () => {
    const concurrentEmail = createEmail('concurrent-lockout');

    const results = await Promise.all(
      Array.from({ length: 250 }, () =>
        repository.recordFailure(concurrentEmail),
      ),
    );

    expect(results).toHaveLength(250);

    const newlyLocked = results.filter(
      (result) => result.newlyLocked,
    );

    expect(newlyLocked).toHaveLength(1);

    expect(
      results.every((result) => result.attempts <= 5),
    ).toBe(true);

    expect(
      results.filter((result) => result.attempts < 5),
    ).toHaveLength(4);

    expect(
      results.filter((result) => result.lockSeconds > 0),
    ).toHaveLength(246);

    expect(await getLockCounter(concurrentEmail)).toBe(5);

    expect(await repository.getLockSeconds(concurrentEmail))
      .toBeGreaterThan(0);
  });

  // -------------------------------------------------------
  // 10. Attempt window TTL
  // -------------------------------------------------------

  it('keeps the failure counter inside a 24-hour expiration window', async () => {
    const ttlEmail = createEmail('attempt-window');

    await repository.recordFailure(ttlEmail);

    const { attempts } = getRedisKeys(ttlEmail);

    const initialTtl = await redis.ttl(attempts);

    expect(initialTtl).toBeGreaterThan(86_000);
    expect(initialTtl).toBeLessThanOrEqual(86_400);

    await repository.recordFailure(ttlEmail);

    const nextTtl = await redis.ttl(attempts);

    expect(nextTtl).toBeGreaterThan(0);
    expect(nextTtl).toBeLessThanOrEqual(initialTtl);
  });

  // -------------------------------------------------------
  // 11. Cleanup of lock key without an expiration
  // -------------------------------------------------------

  it('removes stale lock keys that have no TTL', async () => {
    const staleEmail = createEmail('stale-lock');

    const { lock } = getRedisKeys(staleEmail);

    await redis.set(lock, '5');

    expect(await redis.pttl(lock)).toBe(-1);

    const lockSeconds =
      await repository.getLockSeconds(staleEmail);

    expect(lockSeconds).toBe(0);

    expect(await redis.exists(lock)).toBe(0);
  });

  // -------------------------------------------------------
  // 12. Lua script recovers stale lock keys
  // -------------------------------------------------------

  it('recovers an orphaned lock key while recording a new failure', async () => {
    const staleEmail = createEmail('lua-stale-lock');

    const { attempts, lock } = getRedisKeys(staleEmail);

    await redis.set(lock, '5');

    const state = await repository.recordFailure(staleEmail);

    expect(state.attempts).toBe(1);
    expect(state.lockSeconds).toBe(0);
    expect(state.newlyLocked).toBe(false);

    expect(await redis.exists(lock)).toBe(0);
    expect(await redis.get(attempts)).toBe('1');
  });

  // -------------------------------------------------------
  // 13. Shared state across repository instances
  // -------------------------------------------------------

  it('preserves lockout state across repository instance recreation', async () => {
    const persistentEmail = createEmail('persistent-lock');

    for (let attempt = 1; attempt <= 5; attempt++) {
      await repository.recordFailure(persistentEmail);
    }

    const anotherRepository = new LoginAttemptRepository();

    expect(
      await anotherRepository.getLockSeconds(persistentEmail),
    ).toBeGreaterThan(0);

    expect(await getLockCounter(persistentEmail)).toBe(5);
  });

  // -------------------------------------------------------
  // 14. Skip database and Argon2 while locked
  // -------------------------------------------------------

  it('does not query the database but performs dummy Argon2 verification when the account is locked', async () => {
    const users = {
      findByEmail: vi.fn(),
    } as unknown as UserRepository;

    const hasher = {
      verify: vi.fn(),
    } as unknown as PasswordHasher;

    const attempts: LoginAttemptStore = {
      getLockSeconds: vi.fn().mockResolvedValue(60),
      recordFailure: vi.fn(),
      reset: vi.fn(),
    };

    const loginUseCase = new LoginUseCase(
      users,
      hasher,
      'dummy-hash',
      attempts,
    );

    await expect(
      loginUseCase.execute({
        email: createEmail('locked-use-case'),
        password,
      }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);

    expect(users.findByEmail).not.toHaveBeenCalled();
    expect(hasher.verify).toHaveBeenCalledTimes(1);
    expect(hasher.verify).toHaveBeenCalledWith(
      'Valid-password-123',
      'dummy-hash',
    );

    expect(attempts.recordFailure).not.toHaveBeenCalled();
    expect(attempts.reset).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------
  // 15. Fail open when Redis is unavailable
  // -------------------------------------------------------

  it('fails open when Redis lockout storage is unavailable', async () => {
    const users = {
      findByEmail: vi.fn().mockResolvedValue(null),
    } as unknown as UserRepository;

    const hasher = {
      verify: vi.fn().mockResolvedValue(false),
    } as unknown as PasswordHasher;

    const attempts: LoginAttemptStore = {
      getLockSeconds: vi
        .fn()
        .mockRejectedValue(new Error('Redis unavailable')),

      recordFailure: vi
        .fn()
        .mockRejectedValue(new Error('Redis unavailable')),

      reset: vi.fn().mockResolvedValue(undefined),
    };

    const logger = {
      warn: vi.fn(),
    };

    const loginUseCase = new LoginUseCase(
      users,
      hasher,
      'dummy-hash',
      attempts,
      logger,
    );

    await expect(
      loginUseCase.execute({
        email: createEmail('redis-failure'),
        password: 'Wrong-password',
      }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);

    expect(users.findByEmail).toHaveBeenCalledTimes(1);
    expect(hasher.verify).toHaveBeenCalledTimes(1);

    expect(attempts.recordFailure).toHaveBeenCalledTimes(1);

    expect(logger.warn).toHaveBeenCalledTimes(2);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'get_lock_status',
      }),
      expect.any(String),
    );

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'record_failure',
      }),
      expect.any(String),
    );
  });

  // -------------------------------------------------------
  // 16. Successful login survives Redis reset failure
  // -------------------------------------------------------

  it('does not reject a valid login when resetting Redis counters fails', async () => {
    const user = {
      id: randomUUID(),
      email: createEmail('reset-failure'),
      status: 'ACTIVE',
      passwordHash: 'valid-argon-hash',
    } as unknown as User;

    const users = {
      findByEmail: vi.fn().mockResolvedValue(user),
    } as unknown as UserRepository;

    const hasher = {
      verify: vi.fn().mockResolvedValue(true),
    } as unknown as PasswordHasher;

    const attempts: LoginAttemptStore = {
      getLockSeconds: vi.fn().mockResolvedValue(0),
      recordFailure: vi.fn(),

      reset: vi
        .fn()
        .mockRejectedValue(new Error('Redis unavailable')),
    };

    const logger = {
      warn: vi.fn(),
    };

    const loginUseCase = new LoginUseCase(
      users,
      hasher,
      'dummy-hash',
      attempts,
      logger,
    );

    const result = await loginUseCase.execute({
      email: user.email,
      password,
    });

    expect(result).toBe(user);

    expect(users.findByEmail).toHaveBeenCalledTimes(1);
    expect(hasher.verify).toHaveBeenCalledTimes(1);

    expect(attempts.reset).toHaveBeenCalledTimes(1);

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------
  // 17. Lockout event logging
  // -------------------------------------------------------

  it('logs a warning exactly when a new account lock is created', async () => {
    const users = {
      findByEmail: vi.fn().mockResolvedValue(null),
    } as unknown as UserRepository;

    const hasher = {
      verify: vi.fn().mockResolvedValue(false),
    } as unknown as PasswordHasher;

    const attempts: LoginAttemptStore = {
      getLockSeconds: vi.fn().mockResolvedValue(0),

      recordFailure: vi.fn().mockResolvedValue({
        attempts: 5,
        lockSeconds: 60,
        newlyLocked: true,
      }),

      reset: vi.fn(),
    };

    const logger = {
      warn: vi.fn(),
    };

    const loginUseCase = new LoginUseCase(
      users,
      hasher,
      'dummy-hash',
      attempts,
      logger,
    );

    await expect(
      loginUseCase.execute({
        email: createEmail('lockout-logging'),
        password: 'Wrong-password',
      }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);

    expect(logger.warn).toHaveBeenCalledTimes(1);

    expect(logger.warn).toHaveBeenCalledWith(
      {
        attempts: 5,
        lockSeconds: 60,
      },
      'Login temporarily throttled after repeated failures.',
    );
  });

  // -------------------------------------------------------
  // 18. Rate Limit + Account Lockout interaction
  // -------------------------------------------------------

  it('applies account lockout before the per-IP login rate limit is exhausted', async () => {
    await repository.reset(email);

    const ip = nextTestIp();

    // Requests 1-5: failed credentials create the account lock.
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await login(
        email,
        'Wrong-password-123',
        ip,
      );

      expect(response.statusCode).toBe(401);

      expect(response.json().error.code).toBe(
        'INVALID_CREDENTIALS',
      );
    }

    expect(await repository.getLockSeconds(email))
      .toBeGreaterThan(0);

    // Requests 6-10: request-level rate limit is not exhausted.
    // Account lockout rejects these immediately.
    for (let attempt = 6; attempt <= 10; attempt++) {
      const response = await login(email, password, ip);

      expect(response.statusCode).toBe(401);

      expect(response.json().error.code).toBe(
        'INVALID_CREDENTIALS',
      );
    }

    // Request 11: the per-IP rate limit now rejects the request.
    const rateLimitedResponse = await login(
      email,
      password,
      ip,
    );

    expect(rateLimitedResponse.statusCode).toBe(429);

    expect(rateLimitedResponse.json().error.code).toBe(
      'RATE_LIMIT_EXCEEDED',
    );

    // The account-level lock remains active independently.
    expect(await repository.getLockSeconds(email))
      .toBeGreaterThan(0);

    expect(await getLockCounter(email)).toBe(5);
  });
});

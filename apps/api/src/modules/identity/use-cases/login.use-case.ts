
import { type User } from '@reservio/database';

import type { PasswordHasher } from './_support.js';

import { InvalidCredentialsError } from './identity.errors.js';

import type { UserRepository } from '../repositories/user.repository.js';

import type { LoginAttemptStore } from './login-attempt-store.port.js';

export interface LoginInput {
  email: string;
  password: string;
}

export interface LoginSecurityLogger {
  warn(bindings: Record<string, unknown>, message: string): void;
}

// Silent logging is permitted only for direct unit tests.
const testOnlySilentLogger: LoginSecurityLogger = {
  warn: () => undefined,
};

const testOnlyAttemptStore: LoginAttemptStore = {
  getLockSeconds: async () => 0,

  recordFailure: async () => ({
    attempts: 0,
    lockSeconds: 0,
    newlyLocked: false,
  }),

  reset: async () => undefined,
};

function resolveAttemptStore(
  store: LoginAttemptStore | undefined,
): LoginAttemptStore {
  if (store) {
    return store;
  }

  if (process.env.VITEST === 'true') {
    return testOnlyAttemptStore;
  }

  throw new Error(
    'LoginAttemptStore must be provided outside the test environment.',
  );
}

function resolveLogger(
  logger: LoginSecurityLogger | undefined,
): LoginSecurityLogger {
  if (logger) {
    return logger;
  }

  if (process.env.VITEST === 'true') {
    return testOnlySilentLogger;
  }

  throw new Error(
    'LoginSecurityLogger must be provided outside the test environment.',
  );
}

export class LoginUseCase {
  private readonly attempts: LoginAttemptStore;
  private readonly logger: LoginSecurityLogger;

  constructor(
    private readonly users: UserRepository,
    private readonly hasher: PasswordHasher,
    private readonly dummyHash: string,
    attempts?: LoginAttemptStore,
    logger?: LoginSecurityLogger,
  ) {
    this.attempts = resolveAttemptStore(attempts);
    this.logger = resolveLogger(logger);
  }

  async execute(input: LoginInput): Promise<User> {
    const email = input.email.trim().toLowerCase();

    let lockSeconds = 0;

    try {
      lockSeconds = await this.attempts.getLockSeconds(email);
    } catch (error) {
      this.logger.warn(
        {
          operation: 'get_lock_status',
          error:
            error instanceof Error ? error.message : 'Unknown Redis error',
        },
        'Login lockout storage unavailable; continuing authentication.',
      );
    }

    if (lockSeconds > 0) {
      await this.hasher.verify(input.password, this.dummyHash);
      throw new InvalidCredentialsError();
    }

    const user = await this.users.findByEmail(email);

    const ok = user
      ? await this.hasher.verify(input.password, user.passwordHash)
      : await this.hasher.verify(input.password, this.dummyHash);

    if (!user || !ok || user.status !== 'ACTIVE') {
      try {
        const state = await this.attempts.recordFailure(email);

        if (state.newlyLocked) {
          this.logger.warn(
            {
              attempts: state.attempts,
              lockSeconds: state.lockSeconds,
            },
            'Login temporarily throttled after repeated failures.',
          );
        }
      } catch (error) {
        this.logger.warn(
          {
            operation: 'record_failure',
            error:
              error instanceof Error ? error.message : 'Unknown Redis error',
          },
          'Could not record failed login attempt.',
        );
      }

      throw new InvalidCredentialsError();
    }

    try {
      await this.attempts.reset(email);
    } catch (error) {
      this.logger.warn(
        {
          operation: 'reset_attempts',
          error:
            error instanceof Error ? error.message : 'Unknown Redis error',
        },
        'Could not reset login attempts after successful authentication.',
      );
    }

    return user;
  }
}


import { describe, expect, it, vi } from 'vitest';

import { LoginUseCase } from '../src/modules/identity/use-cases/login.use-case.js';

import type { LoginAttemptStore } from '../src/modules/identity/use-cases/login-attempt-store.port.js';

import type { PasswordHasher } from '../src/modules/identity/use-cases/_support.js';

import type { UserRepository } from '../src/modules/identity/repositories/user.repository.js';

describe('LoginUseCase — Logger configuration', () => {
  it('requires an explicit security logger outside Vitest', () => {
    const users = {} as UserRepository;
    const hasher = {} as PasswordHasher;

    const attempts = {
      getLockSeconds: vi.fn(),
      recordFailure: vi.fn(),
      reset: vi.fn(),
    } as unknown as LoginAttemptStore;

    vi.stubEnv('VITEST', 'false');

    try {
      expect(
        () =>
          new LoginUseCase(
            users,
            hasher,
            'dummy-hash',
            attempts,
          ),
      ).toThrow(
        'LoginSecurityLogger must be provided outside the test environment.',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';

import { LoginUseCase } from '../src/modules/identity/use-cases/login.use-case.js';

import type { LoginAttemptStore } from '../src/modules/identity/use-cases/login-attempt-store.port.js';

import type { PasswordHasher } from '../src/modules/identity/use-cases/_support.js';

import type { UserRepository } from '../src/modules/identity/repositories/user.repository.js';

describe('LoginUseCase — Logger configuration', () => {
  it('requires an explicit security logger outside Vitest', () => {
    const users = {} as UserRepository;
    const hasher = {} as PasswordHasher;

    const attempts = {
      getLockSeconds: vi.fn(),
      recordFailure: vi.fn(),
      reset: vi.fn(),
    } as unknown as LoginAttemptStore;

    vi.stubEnv('VITEST', 'false');

    try {
      expect(
        () =>
          new LoginUseCase(
            users,
            hasher,
            'dummy-hash',
            attempts,
          ),
      ).toThrow(
        'LoginSecurityLogger must be provided outside the test environment.',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

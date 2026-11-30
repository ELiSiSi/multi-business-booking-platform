
import { createHash } from 'node:crypto';

import { redis } from '@reservio/redis';

import type {
  LoginAttemptState,
  LoginAttemptStore,
} from '../use-cases/login-attempt-store.port.js';

const KEY_PREFIX = 'reservio:identity:login-attempts:v1:';
const ATTEMPT_WINDOW_SECONDS = 24 * 60 * 60;

const GET_LOCK_SECONDS_SCRIPT = `
local ttlMs = redis.call('PTTL', KEYS[1])

if ttlMs == -1 then
  redis.call('DEL', KEYS[1])
  return 0
end

if ttlMs <= 0 then
  return 0
end

return math.ceil(ttlMs / 1000)
`;

const RECORD_FAILURE_SCRIPT = `
local lockTtl = redis.call('PTTL', KEYS[2])

if lockTtl > 0 then
  local attempts = tonumber(redis.call('GET', KEYS[1]) or '0')
  return { attempts, math.ceil(lockTtl / 1000), 0 }
end

if lockTtl == -1 then
  redis.call('DEL', KEYS[2])
end

local attempts = redis.call('INCR', KEYS[1])

if attempts == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end

local lockSeconds = 0

if attempts == 5 then
  lockSeconds = 60
elseif attempts == 10 then
  lockSeconds = 300
elseif attempts >= 15 and attempts % 5 == 0 then
  lockSeconds = 900
end

if lockSeconds > 0 then
  redis.call('SET', KEYS[2], tostring(attempts), 'EX', lockSeconds)
end

local newlyLocked = 0

if lockSeconds > 0 then
  newlyLocked = 1
end

return { attempts, lockSeconds, newlyLocked }
`;

export class LoginAttemptRepository implements LoginAttemptStore {
  private getKeys(email: string): { attempts: string; lock: string } {
    const normalizedEmail = email.trim().toLowerCase();

    const emailHash = createHash('sha256')
      .update(normalizedEmail)
      .digest('hex');

    // Both keys share the same Redis Cluster hash slot.
    const baseKey = `${KEY_PREFIX}{${emailHash}}`;

    return {
      attempts: `${baseKey}:attempts`,
      lock: `${baseKey}:lock`,
    };
  }

  async getLockSeconds(email: string): Promise<number> {
    const keys = this.getKeys(email);

    // Reading the TTL and removing an invalid persistent key
    // must be atomic relative to recordFailure.
    const result = await redis.eval(
      GET_LOCK_SECONDS_SCRIPT,
      1,
      keys.lock,
    );

    const lockSeconds = Number(result);

    if (!Number.isFinite(lockSeconds) || lockSeconds < 0) {
      throw new Error('Unexpected Redis lock TTL response.');
    }

    return lockSeconds;
  }

  async recordFailure(email: string): Promise<LoginAttemptState> {
    const keys = this.getKeys(email);

    const result = (await redis.eval(
      RECORD_FAILURE_SCRIPT,
      2,
      keys.attempts,
      keys.lock,
      ATTEMPT_WINDOW_SECONDS,
    )) as Array<number | string>;

    if (!Array.isArray(result) || result.length !== 3) {
      throw new Error('Unexpected Redis login-attempt response.');
    }

    return {
      attempts: Number(result[0]),
      lockSeconds: Number(result[1]),
      newlyLocked: Number(result[2]) === 1,
    };
  }

  async reset(email: string): Promise<void> {
    const keys = this.getKeys(email);
    await redis.del(keys.attempts, keys.lock);
  }
}

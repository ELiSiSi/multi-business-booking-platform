import { Queue } from 'bullmq';

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  connection,
  JOB_NAMES,
} from '@reservio/queue';

import { startScheduler } from '../src/scheduler.js';

const TEST_QUEUE_NAME = 'booking-jobs-scheduler-test';

const scheduledJobNames = new Set<string>([
  JOB_NAMES.PENDING_EXPIRATION,
  JOB_NAMES.BOOKING_REMINDER,
  JOB_NAMES.IDEMPOTENCY_CLEANUP,
  JOB_NAMES.REFRESH_TOKEN_CLEANUP,
]);

const logger = {
  info: vi.fn(),
  error: vi.fn(),
};

let schedulerQueue: Queue | undefined;

describe('startScheduler', () => {
  beforeAll(async () => {
    schedulerQueue = new Queue(TEST_QUEUE_NAME, {
      connection,
    });

    await schedulerQueue.waitUntilReady();
  });

  afterAll(async () => {
    const queue = schedulerQueue;

    if (!queue) return;

    try {
      const currentJobs = await queue.getRepeatableJobs();

      const testJobs = currentJobs.filter(
        (job) => scheduledJobNames.has(job.name),
      );

      await Promise.all(
        testJobs.map((job) =>
          queue.removeRepeatableByKey(job.key),
        ),
      );
    } finally {
      await queue.close();
      schedulerQueue = undefined;
    }
  });

  it('does not duplicate repeatable jobs when started twice', async () => {
    const queue = schedulerQueue;

    if (!queue) {
      throw new Error('Scheduler test queue is not initialized');
    }

    await startScheduler(logger, queue);

    const firstStart = await queue.getRepeatableJobs();

    await startScheduler(logger, queue);

    const secondStart = await queue.getRepeatableJobs();

    for (const jobName of scheduledJobNames) {
      const firstMatches = firstStart.filter(
        (job) => job.name === jobName,
      );

      const secondMatches = secondStart.filter(
        (job) => job.name === jobName,
      );

      expect(firstMatches).toHaveLength(1);
      expect(secondMatches).toHaveLength(1);

      expect(secondMatches[0].key).toBe(
        firstMatches[0].key,
      );
    }

    expect(logger.info).toHaveBeenCalledTimes(8);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
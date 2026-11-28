import {
  Queue,
  UnrecoverableError,
  Worker,
  type Processor,
  type Job,
} from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  bookingQueue,
  connection,
  JOB_NAMES,
  type BookingReminderPayload,
  type PendingExpirationPayload,
} from '../src/index.js';

// ─────────────────────────────────────────────────────────────
// Test configuration
// ─────────────────────────────────────────────────────────────

const TEST_JOB_ID_PREFIX = 'test-job-';

function makeJobId(suffix: string): string {
  return `${TEST_JOB_ID_PREFIX}${suffix}`;
}

async function cleanTestJobs(): Promise<void> {
  // Remove any leftover test jobs from previous runs.
  const jobs = await bookingQueue.getJobs([
    'waiting',
    'delayed',
    'active',
    'completed',
    'failed',
  ]);

  await Promise.all(
    jobs
      .filter((job) => job.id?.startsWith(TEST_JOB_ID_PREFIX))
      .map((job) => job.remove()),
  );
}



// ─────────────────────────────────────────────────────────────
// Isolated BullMQ retry-test harness
// ─────────────────────────────────────────────────────────────

let retryQueueSequence = 0;

/**
 * Runs a real BullMQ Worker against a dedicated queue.
 *
 * A separate queue name is important: the application worker may be
 * running against "booking-jobs" while tests are executing. Retry tests
 * must never enqueue synthetic jobs into the production queue.
 *
 * The test queue copies the application's configured default job options,
 * so the default retry/backoff test exercises the same policy as production.
 */
async function waitForJobState(
  queue: Queue,
  jobId: string,
  expectedState: 'delayed' | 'completed' | 'failed',
  timeoutMs: number,
): Promise<Job> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    // Read the current state first.
    const state = await queue.getJobState(jobId);

    if (state === expectedState) {
      // Fetch the job data only after the expected state is confirmed.
      const job = await queue.getJob(jobId);

      if (job) {
        return job;
      }
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }

  const currentState = await queue.getJobState(jobId);

  throw new Error(
    `Timed out waiting for job ${jobId} to reach ${expectedState}; current state: ${currentState}`,
  );
}
async function withRetryHarness(
  processor: Processor,
  run: (queue: Queue) => Promise<void>,
): Promise<void> {
  const queueName =
    `test-booking-retry-${process.pid}-${Date.now()}-${++retryQueueSequence}`;

  const queue = new Queue(queueName, {
    connection,
    defaultJobOptions: {
      ...(bookingQueue.opts.defaultJobOptions ?? {}),
    },
  });

  const worker = new Worker(queueName, processor, {
    connection,
    concurrency: 1,
  });

  try {
    await Promise.all([
      queue.waitUntilReady(),
      worker.waitUntilReady(),
    ]);

    await run(queue);
  } finally {
    // Close the consumer before deleting the isolated queue.
    await worker.close();

    try {
      await queue.obliterate({ force: true });
    } finally {
      await queue.close();
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Suite
// ─────────────────────────────────────────────────────────────

describe('bookingQueue', () => {
  beforeAll(async () => {
    // Make sure the queue can reach Redis.
    await bookingQueue.waitUntilReady();
  });

  beforeEach(async () => {
    await cleanTestJobs();
  });

  afterAll(async () => {
    await cleanTestJobs();
    await bookingQueue.close();
  });

  // ─────────────────────────────────────────────────────────
  // 1. Connection and configuration
  // ─────────────────────────────────────────────────────────

  describe('connection and configuration', () => {
    it('is connected to Redis and ready', async () => {
      const client = await bookingQueue.client;
      const pong = await client.ping();
      expect(pong).toBe('PONG');
    });

    it('uses the queue name "booking-jobs"', () => {
      expect(bookingQueue.name).toBe('booking-jobs');
    });

    it('exposes the exact set of expected job names', () => {
      expect(JOB_NAMES.PENDING_EXPIRATION).toBe('pending-expiration');
      expect(JOB_NAMES.BOOKING_REMINDER).toBe('booking-reminder');
      expect(JOB_NAMES.IDEMPOTENCY_CLEANUP).toBe('idempotency-cleanup');
    });
  });

  // ─────────────────────────────────────────────────────────
  // 2. Adding jobs
  // ─────────────────────────────────────────────────────────

  describe('adding jobs', () => {
    it('adds a pending-expiration job', async () => {
      const payload: PendingExpirationPayload = {
        bookingId: 'booking-001',
      };

      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        payload,
        { jobId: makeJobId('pending-1') },
      );

      expect(job).toBeDefined();
      expect(job.id).toBe(makeJobId('pending-1'));
      expect(job.name).toBe('pending-expiration');
      expect(job.data).toEqual(payload);
    });

    it('adds a booking-reminder job', async () => {
      const payload: BookingReminderPayload = {
        bookingId: 'booking-002',
      };

      const job = await bookingQueue.add(
        JOB_NAMES.BOOKING_REMINDER,
        payload,
        { jobId: makeJobId('reminder-1') },
      );

      expect(job.id).toBe(makeJobId('reminder-1'));
      expect(job.name).toBe('booking-reminder');
      expect(job.data).toEqual(payload);
    });

    it('adds an idempotency-cleanup job with empty payload', async () => {
      const job = await bookingQueue.add(
        JOB_NAMES.IDEMPOTENCY_CLEANUP,
        {},
        { jobId: makeJobId('cleanup-1') },
      );

      expect(job.id).toBe(makeJobId('cleanup-1'));
      expect(job.name).toBe('idempotency-cleanup');
      expect(job.data).toEqual({});
    });

    it('adds a job with a delay', async () => {
      const delayMs = 60_000;
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-delayed' },
        {
          jobId: makeJobId('delayed-1'),
          delay: delayMs,
        },
      );

      expect(job.opts.delay).toBe(delayMs);
      // A delayed job is not in "waiting" yet.
      expect(await job.isDelayed()).toBe(true);
      expect(await job.isWaiting()).toBe(false);
    });

    it('allows overriding default job options per job', async () => {
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-override' },
        {
          jobId: makeJobId('override-1'),
          attempts: 5,
          backoff: { type: 'fixed', delay: 1_000 },
        },
      );

      expect(job.opts.attempts).toBe(5);
      expect(job.opts.backoff).toEqual({ type: 'fixed', delay: 1_000 });
    });
  });

  // ─────────────────────────────────────────────────────────
  // 3. Default job options
  // ─────────────────────────────────────────────────────────

  describe('default job options', () => {
    it('applies attempts = 3 by default', async () => {
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-defaults' },
        { jobId: makeJobId('defaults-1') },
      );

      expect(job.opts.attempts).toBe(3);
    });

    it('applies exponential backoff with base delay 5000ms', async () => {
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-backoff' },
        { jobId: makeJobId('backoff-1') },
      );

      expect(job.opts.backoff).toEqual({
        type: 'exponential',
        delay: 5_000,
      });
    });

    it('applies removeOnComplete retention by default', async () => {
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-retention' },
        { jobId: makeJobId('retention-1') },
      );

      expect(job.opts.removeOnComplete).toEqual({
        age: 3_600,
        count: 1_000,
      });
    });

    it('applies removeOnFail retention by default', async () => {
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-retention-fail' },
        { jobId: makeJobId('retention-fail-1') },
      );

      expect(job.opts.removeOnFail).toEqual({
        age: 86_400,
        count: 5_000,
      });
    });
  });

  // ─────────────────────────────────────────────────────────
  // 4. Job retrieval
  // ─────────────────────────────────────────────────────────

  describe('job retrieval', () => {
    it('retrieves a job by ID', async () => {
      const jobId = makeJobId('retrieve-1');
      await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-retrieve' },
        { jobId },
      );

      const fetched = await bookingQueue.getJob(jobId);

      expect(fetched).toBeDefined();
      expect(fetched?.id).toBe(jobId);
      expect(fetched?.data).toEqual({ bookingId: 'booking-retrieve' });
    });

    it('returns undefined for a non-existent job ID', async () => {
      const fetched = await bookingQueue.getJob('non-existent-job-id');
      expect(fetched).toBeUndefined();
    });
  });

  // ─────────────────────────────────────────────────────────
  // 5. Job removal
  // ─────────────────────────────────────────────────────────

  describe('job removal', () => {
    it('removes a job by ID', async () => {
      const jobId = makeJobId('remove-1');
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-remove' },
        { jobId },
      );

      await job.remove();

      const fetched = await bookingQueue.getJob(jobId);
      expect(fetched).toBeUndefined();
    });
  });

  // ─────────────────────────────────────────────────────────
  // 6. Job counts
  // ─────────────────────────────────────────────────────────

  describe('job counts', () => {
    it('counts waiting jobs correctly', async () => {
      const before = await bookingQueue.getWaitingCount();

      await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'count-1' },
        { jobId: makeJobId('count-1') },
      );
      await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'count-2' },
        { jobId: makeJobId('count-2') },
      );

      const after = await bookingQueue.getWaitingCount();
      expect(after).toBe(before + 2);
    });

    it('counts delayed jobs correctly', async () => {
      const before = await bookingQueue.getDelayedCount();

      await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'delayed-count' },
        {
          jobId: makeJobId('delayed-count-1'),
          delay: 60_000,
        },
      );

      const after = await bookingQueue.getDelayedCount();
      expect(after).toBe(before + 1);
    });
  });

  // ─────────────────────────────────────────────────────────
  // 7. Deduplication via jobId
  // ─────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────
  // 7. Deduplication
  // ─────────────────────────────────────────────────────────

  describe('deduplication', () => {
    it('does not create a second job with the same jobId', async () => {
      const jobId = makeJobId('dedup-jobid-1');

      await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'dedup-a' },
        { jobId },
      );

      await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'dedup-b' },
        { jobId },
      );

      // BullMQ deduplicates by jobId: only one persisted job exists.
      // The exact payload of the returned Job instance is version-
      // dependent, so we only assert the count.
      const all = await bookingQueue.getJobs(['waiting', 'delayed']);
      const matching = all.filter((j) => j.id === jobId);

      expect(matching).toHaveLength(1);
    });

    it('deduplication.id prevents duplicate jobs while the original exists', async () => {
      const dedupId = makeJobId('dedup-option-1');

      const first = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'dedup-option-a' },
        {
          deduplication: { id: dedupId },
        },
      );

      const second = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'dedup-option-b' },
        {
          deduplication: { id: dedupId },
        },
      );

      // BullMQ returns the existing job when deduplication.id matches.
      expect(second.id).toBe(first.id);
    });
  });
  // ─────────────────────────────────────────────────────────
  // 8. Payload integrity
  // ─────────────────────────────────────────────────────────

  describe('payload integrity', () => {
    it('preserves a complex payload without modification', async () => {
      const payload = {
        bookingId: 'booking-complex',
        reason: 'EXPIRATION_TIMEOUT',
        requestedBy: 'system',
      };

      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        payload,
        { jobId: makeJobId('complex-1') },
      );

      expect(job.data).toEqual(payload);
    });

    it('preserves the job timestamp', async () => {
      const before = Date.now();

      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-ts' },
        { jobId: makeJobId('ts-1') },
      );

      const after = Date.now();

      expect(job.timestamp).toBeGreaterThanOrEqual(before);
      expect(job.timestamp).toBeLessThanOrEqual(after);
    });

    it('records the attempt counter starting at zero', async () => {
      const job = await bookingQueue.add(
        JOB_NAMES.PENDING_EXPIRATION,
        { bookingId: 'booking-attempts' },
        { jobId: makeJobId('attempts-1') },
      );

      expect(job.attemptsMade).toBe(0);
    });
  });


  // ─────────────────────────────────────────────────────────
  // 9. Retry lifecycle (real BullMQ + Redis)
  // ─────────────────────────────────────────────────────────

  describe('retry lifecycle', () => {
    it(
      'retries a transient failure and completes on the second attempt using production defaults',
      async () => {
        const jobId = makeJobId('retry-default-success');

        let processorCalls = 0;
        let firstAttemptAt = 0;
        let secondAttemptAt = 0;
        const observedBookingIds: string[] = [];

        await withRetryHarness(
          async (job) => {
            processorCalls += 1;
            observedBookingIds.push(job.data.bookingId);

            if (processorCalls === 1) {
              firstAttemptAt = Date.now();
              throw new Error('Injected transient failure');
            }

            secondAttemptAt = Date.now();

            return {
              successfulAttempt: processorCalls,
            };
          },
          async (queue) => {
            await queue.add(
              JOB_NAMES.PENDING_EXPIRATION,
              { bookingId: 'retry-default-booking' },
              { jobId },
            );

            // Poll Redis state instead of relying on a transient event.
            // This also confirms that the first failed attempt was scheduled
            // for retry using the application's default backoff.
            const retryingJob = await waitForJobState(
              queue,
              jobId,
              'delayed',
              5_000,
            );

            expect(retryingJob.attemptsMade).toBe(1);

            const completedJobState = await waitForJobState(
              queue,
              jobId,
              'completed',
              15_000,
            );

            const result = completedJobState.returnvalue;

            expect(result).toEqual({
              successfulAttempt: 2,
            });

            const completedJob = await queue.getJob(jobId);

            expect(processorCalls).toBe(2);
            expect(observedBookingIds).toEqual([
              'retry-default-booking',
              'retry-default-booking',
            ]);
            expect(secondAttemptAt).toBeGreaterThan(firstAttemptAt);

            // The configured production backoff starts at 5 seconds.
            expect(
              secondAttemptAt - firstAttemptAt,
            ).toBeGreaterThanOrEqual(4_500);

            expect(completedJob).not.toBeNull();
            expect(completedJob!.attemptsMade).toBe(2);
            expect(await completedJob!.getState()).toBe('completed');
            expect(completedJob!.returnvalue).toEqual({
              successfulAttempt: 2,
            });
          },
        );
      },
      30_000,
    );

    it(
      'stops after the configured maximum attempts and retains the failed job',
      async () => {
        const jobId = makeJobId('retry-exhausted');

        let processorCalls = 0;
        await withRetryHarness(
          async () => {
            processorCalls += 1;
            throw new Error('Injected persistent failure');
          },
          async (queue) => {
            await queue.add(
              JOB_NAMES.PENDING_EXPIRATION,
              { bookingId: 'retry-exhausted-booking' },
              {
                jobId,
                attempts: 3,
                backoff: {
                  type: 'fixed',
                  delay: 25,
                },
              },
            );

            const failedJob = await waitForJobState(
              queue,
              jobId,
              'failed',
              5_000,
            );

            expect(processorCalls).toBe(3);
            expect(failedJob).not.toBeNull();
            expect(failedJob!.attemptsMade).toBe(3);
            expect(failedJob!.failedReason).toContain(
              'Injected persistent failure',
            );
            expect(await failedJob!.getState()).toBe('failed');
          },
        );
      },
      15_000,
    );

    it(
      'does not retry an UnrecoverableError',
      async () => {
        const jobId = makeJobId('retry-unrecoverable');

        let processorCalls = 0;
        await withRetryHarness(
          async () => {
            processorCalls += 1;
            throw new UnrecoverableError('Permanent job failure');
          },
          async (queue) => {
            await queue.add(
              JOB_NAMES.PENDING_EXPIRATION,
              { bookingId: 'retry-unrecoverable-booking' },
              { jobId },
            );

            const failedJob = await waitForJobState(
              queue,
              jobId,
              'failed',
              5_000,
            );

            expect(processorCalls).toBe(1);
            expect(failedJob).not.toBeNull();
            expect(failedJob!.failedReason).toContain(
              'Permanent job failure',
            );
            expect(await failedJob!.getState()).toBe('failed');
          },
        );
      },
      10_000,
    );

    it(
      'honors per-job attempts and fixed-backoff overrides',
      async () => {
        const jobId = makeJobId('retry-overrides');

        let processorCalls = 0;
        let firstAttemptAt = 0;
        let secondAttemptAt = 0;

        await withRetryHarness(
          async () => {
            processorCalls += 1;

            if (processorCalls === 1) {
              firstAttemptAt = Date.now();
              throw new Error('First attempt should retry');
            }

            secondAttemptAt = Date.now();
            return { successfulAttempt: processorCalls };
          },
          async (queue) => {
            await queue.add(
              JOB_NAMES.PENDING_EXPIRATION,
              { bookingId: 'retry-overrides-booking' },
              {
                jobId,
                attempts: 2,
                backoff: {
                  type: 'fixed',
                  delay: 100,
                },
              },
            );

            const completedJobState = await waitForJobState(
              queue,
              jobId,
              'completed',
              5_000,
            );
            const completedJob = await queue.getJob(jobId);

            expect(completedJobState.returnvalue).toEqual({
              successfulAttempt: 2,
            });
            expect(processorCalls).toBe(2);
            expect(secondAttemptAt - firstAttemptAt).toBeGreaterThanOrEqual(
              80,
            );
            expect(completedJob).not.toBeNull();
            expect(completedJob!.attemptsMade).toBe(2);
            expect(await completedJob!.getState()).toBe('completed');
          },
        );
      },
      10_000,
    );

    it(
      'does not retry a normal error when a job is configured for one attempt',
      async () => {
        const jobId = makeJobId('retry-single-attempt');

        let processorCalls = 0;

        await withRetryHarness(
          async () => {
            processorCalls += 1;
            throw new Error('Single-attempt job failure');
          },
          async (queue) => {
            await queue.add(
              JOB_NAMES.PENDING_EXPIRATION,
              { bookingId: 'retry-single-attempt-booking' },
              {
                jobId,
                attempts: 1,
              },
            );

            const failedJob = await waitForJobState(
              queue,
              jobId,
              'failed',
              5_000,
            );

            expect(processorCalls).toBe(1);
            expect(failedJob.attemptsMade).toBe(1);
            expect(failedJob.failedReason).toContain(
              'Single-attempt job failure',
            );
          },
        );
      },
      10_000,
    );

    it(
      'uses increasing delays for exponential backoff across multiple retries',
      async () => {
        const jobId = makeJobId('retry-exponential-progression');

        const attemptTimes: number[] = [];
        let processorCalls = 0;

        await withRetryHarness(
          async () => {
            processorCalls += 1;
            attemptTimes.push(Date.now());

            if (processorCalls < 3) {
              throw new Error(`Transient failure ${processorCalls}`);
            }

            return { successfulAttempt: processorCalls };
          },
          async (queue) => {
            await queue.add(
              JOB_NAMES.PENDING_EXPIRATION,
              { bookingId: 'retry-exponential-booking' },
              {
                jobId,
                attempts: 3,
                backoff: {
                  type: 'exponential',
                  delay: 100,
                },
              },
            );

            const completedJobState = await waitForJobState(
              queue,
              jobId,
              'completed',
              10_000,
            );
            const completedJob = await queue.getJob(jobId);

            const firstDelay =
              attemptTimes[1]! - attemptTimes[0]!;
            const secondDelay =
              attemptTimes[2]! - attemptTimes[1]!;

            expect(completedJobState.returnvalue).toEqual({
              successfulAttempt: 3,
            });
            expect(processorCalls).toBe(3);
            expect(attemptTimes).toHaveLength(3);

            expect(firstDelay).toBeGreaterThanOrEqual(80);
            expect(secondDelay).toBeGreaterThanOrEqual(180);
            expect(secondDelay).toBeGreaterThan(firstDelay);

            expect(completedJob).not.toBeNull();
            expect(completedJob!.attemptsMade).toBe(3);
            expect(await completedJob!.getState()).toBe('completed');
          },
        );
      },
      15_000,
    );
  });

});
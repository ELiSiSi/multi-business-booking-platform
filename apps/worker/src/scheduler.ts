import type { Job, Queue } from 'bullmq';

import { bookingQueue, JOB_NAMES } from '@reservio/queue';

const PENDING_EXPIRATION_INTERVAL_MS = 60_000;
const BOOKING_REMINDER_INTERVAL_MS = 60_000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface SchedulerLogger {
  info: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
}

export async function startScheduler(
  logger: SchedulerLogger,
  queue: Queue = bookingQueue,
): Promise<void> {
  try {
    await registerRepeatable(
      queue,
      JOB_NAMES.PENDING_EXPIRATION,
      'repeat:pending-expiration',
      PENDING_EXPIRATION_INTERVAL_MS,
    );

    logger.info(
      {
        jobName: JOB_NAMES.PENDING_EXPIRATION,
        everyMs: PENDING_EXPIRATION_INTERVAL_MS,
      },
      'Registered repeatable job',
    );

    await registerRepeatable(
      queue,
      JOB_NAMES.BOOKING_REMINDER,
      'repeat:booking-reminder',
      BOOKING_REMINDER_INTERVAL_MS,
    );

    logger.info(
      {
        jobName: JOB_NAMES.BOOKING_REMINDER,
        everyMs: BOOKING_REMINDER_INTERVAL_MS,
      },
      'Registered repeatable job',
    );

    await registerRepeatable(
      queue,
      JOB_NAMES.IDEMPOTENCY_CLEANUP,
      'repeat:idempotency-cleanup',
      CLEANUP_INTERVAL_MS,
    );

    logger.info(
      {
        jobName: JOB_NAMES.IDEMPOTENCY_CLEANUP,
        everyMs: CLEANUP_INTERVAL_MS,
      },
      'Registered repeatable job',
    );

    await registerRepeatable(
      queue,
      JOB_NAMES.REFRESH_TOKEN_CLEANUP,
      'repeat:refresh-token-cleanup',
      CLEANUP_INTERVAL_MS,
    );

    logger.info(
      {
        jobName: JOB_NAMES.REFRESH_TOKEN_CLEANUP,
        everyMs: CLEANUP_INTERVAL_MS,
      },
      'Registered repeatable job',
    );
  } catch (err) {
    logger.error({ err }, 'Failed to register repeatable jobs');
    throw err;
  }
}

async function registerRepeatable(
  queue: Queue,
  jobName: string,
  jobId: string,
  everyMs: number,
): Promise<Job> {
  return queue.add(
    jobName,
    {},
    {
      jobId,
      repeat: { every: everyMs },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
    },
  );
}
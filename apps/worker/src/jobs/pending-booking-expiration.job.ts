
import {
  BookingNotFoundError,
  BookingNotYetExpiredError,
  ForbiddenRoleError,
  InvalidStateTransitionError,
  SYSTEM_ACTOR_ID,
  TransitionBookingUseCase,
} from '@reservio/booking-core';

import { PrismaUnitOfWork, prisma } from '@reservio/database';
import { redis } from '@reservio/redis';

const uow = new PrismaUnitOfWork(prisma);
const transitionBooking = new TransitionBookingUseCase(uow);

export interface PendingExpirationResult {
  scanned: number;
  cancelled: number;
}

/**
 * Only these errors are expected when another operation
 * changes a booking while the expiration worker is running.
 *
 * All other errors must propagate to BullMQ.
 */
function isExpectedExpirationBusinessError(
  error: unknown,
): boolean {
  return (
    error instanceof BookingNotFoundError ||
    error instanceof InvalidStateTransitionError ||
    error instanceof BookingNotYetExpiredError ||
    error instanceof ForbiddenRoleError
  );
}

async function invalidateAvailabilityForResource(
  resourceId: string,
): Promise<void> {
  let cursor = '0';
  const pattern = `slots:*:${resourceId}:*`;

  try {
    do {
      const [next, batch] = await redis.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        100,
      );

      if (batch.length > 0) {
        await redis.del(...batch);
      }

      cursor = next;
    } while (cursor !== '0');
  } catch (err) {
    // Cache invalidation is best-effort.
    // The cache has a 90-second TTL as a fallback.
    console.warn(
      '[worker] availability cache invalidation failed; TTL fallback will handle stale entries',
      {
        resourceId,
        err,
      },
    );
  }
}

export async function runPendingBookingExpiration(
  _job?: unknown,
): Promise<PendingExpirationResult> {
  const now = new Date();

  // pendingExpiresAt is snapshotted when the booking is created.
  // Changes to Business.pendingTimeoutMinutes must not affect
  // existing bookings.
  const candidates = await prisma.booking.findMany({
    where: {
      status: 'pending',
      pendingExpiresAt: {
        lte: now,
        not: null,
      },
    },
    orderBy: [{ pendingExpiresAt: 'asc' }],
    take: 500,
  });

  let cancelled = 0;

  for (const booking of candidates) {
    const current = await prisma.booking.findUnique({
      where: { id: booking.id },
      select: {
        status: true,
        cancellationReason: true,
      },
    });

    if (!current) continue;

    const alreadyExpiredByUs =
      current.status === 'cancelled' &&
      current.cancellationReason === 'EXPIRATION_TIMEOUT';

    if (!alreadyExpiredByUs) {
      // Another operation may have already confirmed or cancelled
      // the booking.
      if (current.status !== 'pending') continue;

      try {
        await transitionBooking.execute({
          bookingId: booking.id,
          actor: {
            userId: SYSTEM_ACTOR_ID,
            role: 'system',
          },
          to: 'cancelled',
          cancellationReason: 'EXPIRATION_TIMEOUT',
        });

        cancelled += 1;
      } catch (err) {
        if (isExpectedExpirationBusinessError(err)) {
          console.warn(
            '[worker] pending expiration skipped because the booking changed or is no longer eligible',
            {
              bookingId: booking.id,
              error: err,
            },
          );

          continue;
        }

        // PostgreSQL, Prisma, connection and unknown errors
        // must reach BullMQ so the job can be retried.
        throw err;
      }
    }

    // Reached after either:
    // 1. Successful database transition.
    // 2. A previous successful transition whose cache
    //    invalidation may have failed.
    //
    // Redis failure must never undo or fail a committed transition.
    await invalidateAvailabilityForResource(booking.resourceId);
  }

  return {
    scanned: candidates.length,
    cancelled,
  };
}

export const pendingBookingExpirationJob =
  runPendingBookingExpiration;

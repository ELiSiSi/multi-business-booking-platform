import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  BookingNotFoundError,
  BookingNotYetExpiredError,
  ForbiddenRoleError,
  InvalidStateTransitionError,
  TransitionBookingUseCase,
} from '@reservio/booking-core';

import type {
  TransitionBookingInput,
  TransitionBookingOutput,
} from '@reservio/booking-core';

import { prisma } from '@reservio/database';
import { redis } from '@reservio/redis';

import { runPendingBookingExpiration } from '../src/jobs/pending-booking-expiration.job.js';

// --------------------------------------------------
// Test State
// --------------------------------------------------

let adminId: string;
let businessId: string;
let locationId: string;
let serviceId: string;
let resourceId: string;
let customerId: string;

const additionalCustomerIds: string[] = [];

let bookingIndex = 0;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface CreatePendingBookingOptions {
  createdAtOffsetMs: number;
  customerId?: string;
}

interface BulkBookingResult {
  customerIds: string[];
  bookingIds: string[];
}

// --------------------------------------------------
// Helpers
// --------------------------------------------------

async function createPendingBooking(
  opts: CreatePendingBookingOptions,
): Promise<string> {
  // Every booking receives a distinct time slot.
  // This prevents PostgreSQL EXCLUDE constraint conflicts.
  const slotOffsetMs = bookingIndex * HOUR;
  bookingIndex += 1;

  const startAt = new Date(
    Date.now() + 30 * DAY + slotOffsetMs,
  );

  const endAt = new Date(
    startAt.getTime() + 30 * MINUTE,
  );

  const createdAt = new Date(
    Date.now() + opts.createdAtOffsetMs,
  );

  const business = await prisma.business.findUniqueOrThrow({
    where: { id: businessId },
    select: { pendingTimeoutMinutes: true },
  });

  // Snapshot expiration deadline at booking creation.
  const pendingExpiresAt = new Date(
    createdAt.getTime() +
      business.pendingTimeoutMinutes * MINUTE,
  );

  const booking = await prisma.booking.create({
    data: {
      businessId,
      locationId,
      resourceId,
      serviceId,
      customerId: opts.customerId ?? customerId,
      startAt,
      endAt,
      durationMinutes: 30,
      bufferMinutes: 0,
      priceCents: 5000,
      currency: 'USD',
      status: 'pending',
      createdAt,
      pendingExpiresAt,
    },
  });

  return booking.id;
}

// Creates independent customers and bookings
// using bulk database operations.
async function createBulkExpiredBookings(
  customerCount: number,
): Promise<BulkBookingResult> {
  const stamp = `${Date.now()}-${bookingIndex}`;

  const emails = Array.from(
    { length: customerCount },
    (_, index) =>
      `worker-load-${stamp}-${index}@test.local`,
  );

  await prisma.user.createMany({
    data: emails.map((email, index) => ({
      email,
      passwordHash: 'x',
      fullName: `Load Customer ${index + 1}`,
      role: 'customer' as const,
    })),
  });

  const customers = await prisma.user.findMany({
    where: {
      email: { in: emails },
    },
    select: { id: true },
  });

  if (customers.length !== customerCount) {
    throw new Error(
      `Expected ${customerCount} customers, created ${customers.length}`,
    );
  }

  const ids = customers.map((customer) => customer.id);

  additionalCustomerIds.push(...ids);

  const business = await prisma.business.findUniqueOrThrow({
    where: { id: businessId },
    select: { pendingTimeoutMinutes: true },
  });

  const createdAt = new Date(
    Date.now() - 10 * MINUTE,
  );

  const pendingExpiresAt = new Date(
    createdAt.getTime() +
      business.pendingTimeoutMinutes * MINUTE,
  );

  const bookingData = customers.map((customer) => {
    const slotOffsetMs = bookingIndex * HOUR;
    bookingIndex += 1;

    const startAt = new Date(
      Date.now() + 30 * DAY + slotOffsetMs,
    );

    return {
      businessId,
      locationId,
      resourceId,
      serviceId,
      customerId: customer.id,
      startAt,
      endAt: new Date(
        startAt.getTime() + 30 * MINUTE,
      ),
      durationMinutes: 30,
      bufferMinutes: 0,
      priceCents: 5000,
      currency: 'USD',
      status: 'pending' as const,
      createdAt,
      pendingExpiresAt,
    };
  });

  await prisma.booking.createMany({
    data: bookingData,
  });

  const bookings = await prisma.booking.findMany({
    where: {
      businessId,
      customerId: { in: ids },
    },
    select: { id: true },
  });

  if (bookings.length !== customerCount) {
    throw new Error(
      `Expected ${customerCount} bookings, created ${bookings.length}`,
    );
  }

  return {
    customerIds: ids,
    bookingIds: bookings.map((booking) => booking.id),
  };
}

async function getBooking(bookingId: string) {
  return prisma.booking.findUnique({
    where: { id: bookingId },
  });
}

async function getAuditEvents(bookingId: string) {
  return prisma.auditEvent.findMany({
    where: { bookingId },
  });
}

async function getExpiredBookingCount(
  bookingIds: string[],
): Promise<number> {
  return prisma.booking.count({
    where: {
      id: { in: bookingIds },
      status: 'cancelled',
      cancellationReason: 'EXPIRATION_TIMEOUT',
    },
  });
}

async function cleanupResourceCache(): Promise<void> {
  let cursor = '0';
  const pattern = `slots:*:${resourceId}:*`;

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
}

// --------------------------------------------------
// Transition Failure Injection Helper
// --------------------------------------------------

function mockTransitionFailureForBooking(
  bookingId: string,
  error: Error,
) {
  const originalExecute =
    TransitionBookingUseCase.prototype.execute;

  return vi
    .spyOn(
      TransitionBookingUseCase.prototype,
      'execute',
    )
    .mockImplementation(function (
      this: TransitionBookingUseCase,
      input: TransitionBookingInput,
    ): Promise<TransitionBookingOutput> {
      if (input.bookingId === bookingId) {
        return Promise.reject(error);
      }

      // Preserve real behavior for unrelated bookings.
      return originalExecute.call(this, input);
    });
}

// --------------------------------------------------
// Setup
// --------------------------------------------------

beforeAll(async () => {
  const stamp = Date.now();

  const customer = await prisma.user.create({
    data: {
      email: `worker-cust-${stamp}@test.local`,
      passwordHash: 'x',
      fullName: 'Worker Customer',
      role: 'customer',
    },
  });

  customerId = customer.id;

  const admin = await prisma.user.create({
    data: {
      email: `worker-admin-${stamp}@test.local`,
      passwordHash: 'x',
      fullName: 'Worker Admin',
      role: 'admin',
    },
  });

  adminId = admin.id;

  const business = await prisma.business.create({
    data: {
      ownerId: adminId,
      name: `Worker Biz ${stamp}`,
      timezone: 'UTC',
      pendingTimeoutMinutes: 1,
    },
  });

  businessId = business.id;

  const location = await prisma.location.create({
    data: {
      businessId,
      name: 'Main',
    },
  });

  locationId = location.id;

  const service = await prisma.service.create({
    data: {
      locationId,
      name: 'Svc',
      durationMinutes: 30,
      priceCents: 5000,
      currency: 'USD',
    },
  });

  serviceId = service.id;

  const resource = await prisma.resource.create({
    data: {
      locationId,
      name: 'Res',
      bufferMinutes: 0,
    },
  });

  resourceId = resource.id;
});

// --------------------------------------------------
// Cleanup
// --------------------------------------------------

afterAll(async () => {
  try {
    await cleanupResourceCache();
  } catch (err) {
    console.warn(
      '[worker tests] cache cleanup failed:',
      err,
    );
  }

  await prisma.auditEvent.deleteMany({
    where: {
      booking: { businessId },
    },
  });

  await prisma.booking.deleteMany({
    where: { businessId },
  });

  await prisma.service.deleteMany({
    where: { locationId },
  });

  await prisma.resource.deleteMany({
    where: { locationId },
  });

  await prisma.location.deleteMany({
    where: { businessId },
  });

  await prisma.business.delete({
    where: { id: businessId },
  });

  await prisma.user.deleteMany({
    where: {
      id: {
        in: [
          adminId,
          customerId,
          ...additionalCustomerIds,
        ],
      },
    },
  });

  await prisma.$disconnect();
});

// --------------------------------------------------
// Basic Expiration Behavior
// --------------------------------------------------

describe('runPendingBookingExpiration — basic behavior', () => {
  it('cancels an expired pending booking', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    const result = await runPendingBookingExpiration();

    expect(result.scanned).toBeGreaterThanOrEqual(1);
    expect(result.cancelled).toBeGreaterThanOrEqual(1);

    const booking = await getBooking(bookingId);

    expect(booking?.status).toBe('cancelled');

    expect(booking?.cancellationReason).toBe(
      'EXPIRATION_TIMEOUT',
    );
  });

  it('does not cancel a booking that has not expired', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: 10 * MINUTE,
    });

    await runPendingBookingExpiration();

    const booking = await getBooking(bookingId);

    expect(booking?.status).toBe('pending');
    expect(booking?.cancellationReason).toBeNull();
  });

  it('writes exactly one audit event for an expired booking', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -10 * MINUTE,
    });

    await runPendingBookingExpiration();

    const events = await getAuditEvents(bookingId);

    expect(events).toHaveLength(1);

    const event = events[0]!;

    expect(event.action).toBe('booking.cancelled');

    const metadata = event.metadata as {
      from?: string;
      to?: string;
      reason?: string;
    };

    expect(metadata.from).toBe('pending');
    expect(metadata.to).toBe('cancelled');

    expect(metadata.reason).toBe(
      'EXPIRATION_TIMEOUT',
    );
  });
});

// --------------------------------------------------
// Snapshot and Idempotency
// --------------------------------------------------

describe('runPendingBookingExpiration — consistency', () => {
  it('is idempotent when executed repeatedly', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    const first = await runPendingBookingExpiration();
    const second = await runPendingBookingExpiration();

    expect(first.cancelled).toBeGreaterThanOrEqual(1);
    expect(second.cancelled).toBe(0);

    const booking = await getBooking(bookingId);

    expect(booking?.status).toBe('cancelled');

    const events = await getAuditEvents(bookingId);

    expect(events).toHaveLength(1);
  });

  it('uses the snapshotted pendingExpiresAt instead of the current business timeout', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    await prisma.business.update({
      where: { id: businessId },
      data: { pendingTimeoutMinutes: 60 },
    });

    try {
      const result = await runPendingBookingExpiration();

      expect(result.cancelled).toBeGreaterThanOrEqual(1);

      const booking = await getBooking(bookingId);

      expect(booking?.status).toBe('cancelled');

      expect(booking?.cancellationReason).toBe(
        'EXPIRATION_TIMEOUT',
      );
    } finally {
      await prisma.business.update({
        where: { id: businessId },
        data: { pendingTimeoutMinutes: 1 },
      });
    }
  });
});

// --------------------------------------------------
// Concurrent Worker Execution
// --------------------------------------------------

describe('runPendingBookingExpiration — concurrency', () => {
  it('does not create duplicate cancellation events when two workers process the same booking', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    const [first, second] = await Promise.all([
      runPendingBookingExpiration(),
      runPendingBookingExpiration(),
    ]);

    const booking = await getBooking(bookingId);

    expect(booking?.status).toBe('cancelled');

    expect(booking?.cancellationReason).toBe(
      'EXPIRATION_TIMEOUT',
    );

    expect(
      first.cancelled + second.cancelled,
    ).toBeGreaterThanOrEqual(1);

    const events = await getAuditEvents(bookingId);

    expect(events).toHaveLength(1);
  });
});

// --------------------------------------------------
// Backlog Pagination — More Than 500 Bookings
// --------------------------------------------------
// IMPORTANT:
// This test creates bookings in the shared PostgreSQL database.
// The running worker container uses the same database and its
// scheduled expiration job may process these bookings concurrently,
// causing flaky sweep counts.
//
// Before running the full test suite locally:
//   docker compose stop worker
//   pnpm test:quiet
//   docker compose start worker
describe('runPendingBookingExpiration — backlog pagination', () => {
  it(
    'drains 501 expired bookings across two sweeps',
    async () => {
      const { customerIds, bookingIds } =
        await createBulkExpiredBookings(501);

      expect(customerIds).toHaveLength(501);
      expect(bookingIds).toHaveLength(501);

      // First sweep: process the maximum batch size.
      const firstSweep = await runPendingBookingExpiration();

      expect(firstSweep.scanned).toBe(500);
      expect(firstSweep.cancelled).toBe(500);

      expect(
        await getExpiredBookingCount(bookingIds),
      ).toBe(500);

      // Second sweep: process the remaining booking.
      const secondSweep = await runPendingBookingExpiration();

      expect(secondSweep.scanned).toBe(1);
      expect(secondSweep.cancelled).toBe(1);

      expect(
        await getExpiredBookingCount(bookingIds),
      ).toBe(501);

      const events = await prisma.auditEvent.findMany({
        where: {
          bookingId: { in: bookingIds },
          action: 'booking.cancelled',
        },
        select: {
          bookingId: true,
        },
      });

      expect(events).toHaveLength(501);

      const uniqueBookingIds = new Set(
        events.map((event) => event.bookingId),
      );

      expect(uniqueBookingIds.size).toBe(501);
    },
    300_000,
  );
});

// --------------------------------------------------
// Redis SCAN Failure Injection
// --------------------------------------------------

describe('runPendingBookingExpiration — Redis SCAN failure', () => {
  it('does not fail the job when Redis SCAN fails after the database transition', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    const cacheKey =
      `slots:worker-failure:${resourceId}:scan`;

    await redis.set(cacheKey, 'stale-cache', 'EX', 90);

    const scanSpy = vi
      .spyOn(redis, 'scan')
      .mockRejectedValue(
        new Error('Injected Redis SCAN failure'),
      );

    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});

    try {
      const result = await runPendingBookingExpiration();

      expect(result.cancelled).toBeGreaterThanOrEqual(1);

      expect(scanSpy).toHaveBeenCalled();

      const booking = await getBooking(bookingId);

      expect(booking?.status).toBe('cancelled');

      expect(booking?.cancellationReason).toBe(
        'EXPIRATION_TIMEOUT',
      );

      // Failed invalidation leaves the old value until its TTL.
      expect(await redis.get(cacheKey)).toBe('stale-cache');

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'availability cache invalidation failed',
        ),
        expect.objectContaining({
          resourceId,
          err: expect.any(Error),
        }),
      );
    } finally {
      scanSpy.mockRestore();
      warnSpy.mockRestore();

      await redis.del(cacheKey);
    }
  });
});

// --------------------------------------------------
// Redis DEL Failure Injection
// --------------------------------------------------

describe('runPendingBookingExpiration — Redis DEL failure', () => {
  it('does not fail the job when Redis DEL fails after the database transition', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    const cacheKey =
      `slots:worker-failure:${resourceId}:del`;

    await redis.set(cacheKey, 'stale-cache', 'EX', 90);

    const delSpy = vi
      .spyOn(redis, 'del')
      .mockRejectedValue(
        new Error('Injected Redis DEL failure'),
      );

    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});

    try {
      const result = await runPendingBookingExpiration();

      expect(result.cancelled).toBeGreaterThanOrEqual(1);

      const booking = await getBooking(bookingId);

      expect(booking?.status).toBe('cancelled');

      expect(booking?.cancellationReason).toBe(
        'EXPIRATION_TIMEOUT',
      );

      const delAttemptedForTestKey =
        delSpy.mock.calls.some((args) =>
          args.includes(cacheKey),
        );

      expect(delAttemptedForTestKey).toBe(true);

      expect(await redis.exists(cacheKey)).toBe(1);

      expect(await redis.ttl(cacheKey)).toBeGreaterThan(0);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'availability cache invalidation failed',
        ),
        expect.objectContaining({
          resourceId,
          err: expect.any(Error),
        }),
      );
    } finally {
      delSpy.mockRestore();
      warnSpy.mockRestore();

      await redis.del(cacheKey);
    }
  });
});

// --------------------------------------------------
// Cache Invalidation Pagination and Isolation
// --------------------------------------------------

describe('runPendingBookingExpiration — cache invalidation', () => {
  it('invalidates more than 100 cache keys across SCAN batches', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    const cacheKeys = Array.from(
      { length: 125 },
      (_, index) =>
        `slots:worker-pagination:${resourceId}:${index}`,
    );

    const otherResourceKey =
      `slots:worker-pagination:other-resource-${Date.now()}:keep`;

    const entries = cacheKeys.flatMap((key) => [
      key,
      'stale-cache',
    ]);

    await redis.mset(...entries);

    await redis.set(otherResourceKey, 'keep-this');

    try {
      const result = await runPendingBookingExpiration();

      expect(result.cancelled).toBeGreaterThanOrEqual(1);

      const booking = await getBooking(bookingId);

      expect(booking?.status).toBe('cancelled');

      const remainingValues = await redis.mget(...cacheKeys);

      expect(remainingValues).toHaveLength(125);

      expect(
        remainingValues.every((value) => value === null),
      ).toBe(true);

      // Invalidating one resource must not delete another resource's cache.
      expect(await redis.get(otherResourceKey)).toBe(
        'keep-this',
      );
    } finally {
      await redis.del(...cacheKeys, otherResourceKey);
    }
  });
});

// --------------------------------------------------
// Transition Error Classification
// --------------------------------------------------

const expectedBusinessErrors = [
  {
    name: 'BookingNotFoundError',
    create: (id: string) =>
      new BookingNotFoundError(id),
  },
  {
    name: 'InvalidStateTransitionError',
    create: (_id: string) =>
      new InvalidStateTransitionError(
        'pending',
        'cancelled',
      ),
  },
  {
    name: 'BookingNotYetExpiredError',
    create: (_id: string) =>
      new BookingNotYetExpiredError(),
  },
  {
    name: 'ForbiddenRoleError',
    create: (_id: string) =>
      new ForbiddenRoleError(),
  },
] as const;

describe('runPendingBookingExpiration — transition error classification', () => {
  it.each(expectedBusinessErrors)(
    'does not fail the job for $name',
    async ({ create }) => {
      const bookingId = await createPendingBooking({
        createdAtOffsetMs: -5 * MINUTE,
      });

      const expectedError = create(bookingId);

      const transitionSpy =
        mockTransitionFailureForBooking(
          bookingId,
          expectedError,
        );

      const warnSpy = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {});

      try {
        const result = await runPendingBookingExpiration();

        expect(result.scanned).toBeGreaterThanOrEqual(1);

        expect(transitionSpy).toHaveBeenCalled();

        // Injected error must not modify the database record.
        expect(
          (await getBooking(bookingId))?.status,
        ).toBe('pending');

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'pending expiration skipped',
          ),
          expect.objectContaining({
            bookingId,
            error: expectedError,
          }),
        );
      } finally {
        transitionSpy.mockRestore();
        warnSpy.mockRestore();

        await prisma.booking.deleteMany({
          where: { id: bookingId },
        });
      }
    },
  );

  it('rethrows unexpected PostgreSQL/infrastructure errors', async () => {
    const bookingId = await createPendingBooking({
      createdAtOffsetMs: -5 * MINUTE,
    });

    const infrastructureError = new Error(
      'Injected PostgreSQL connection failure',
    );

    const transitionSpy =
      mockTransitionFailureForBooking(
        bookingId,
        infrastructureError,
      );

    try {
      await expect(
        runPendingBookingExpiration(),
      ).rejects.toBe(infrastructureError);

      expect(transitionSpy).toHaveBeenCalled();

      // The worker must not report an unsuccessful transition as success.
      expect(
        (await getBooking(bookingId))?.status,
      ).toBe('pending');
    } finally {
      transitionSpy.mockRestore();

      await prisma.booking.deleteMany({
        where: { id: bookingId },
      });
    }
  });
});
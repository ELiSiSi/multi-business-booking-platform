import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import type { FastifyInstance } from 'fastify';

import { prisma } from '@reservio/database';
import { redis } from '@reservio/redis';

import { buildApp } from '../src/app.js';

interface TestUser {
  id: string;
  email: string;
  accessToken: string;
}

type BookingResponse = Awaited<ReturnType<typeof bookWithKey>>;

const TEST_PASSWORD = 'TestPassword!123';

let app: FastifyInstance;
let admin: TestUser;
let customer: TestUser;

let businessId: string;
let locationId: string;
let serviceId: string;
let resourceId: string;

function bookingIdFrom(response: BookingResponse): string {
  const body = response.json() as {
    data: { id: string };
  };

  return body.data.id;
}

async function registerAndLogin(
  email: string,
  role: 'admin' | 'customer',
): Promise<TestUser> {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email,
      password: TEST_PASSWORD,
      fullName: 'User',
    },
  });

  expect(reg.statusCode).toBe(201);

  const userId = (
    reg.json() as { user: { id: string } }
  ).user.id;

  if (role === 'admin') {
    await prisma.user.update({
      where: { id: userId },
      data: { role: 'admin' },
    });
  }

  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: {
      email,
      password: TEST_PASSWORD,
    },
  });

  expect(login.statusCode).toBe(200);

  const accessToken = (
    login.json() as { accessToken: string }
  ).accessToken;

  return {
    id: userId,
    email,
    accessToken,
  };
}

function authHeader(
  user: TestUser,
): Record<string, string> {
  return {
    authorization: `Bearer ${user.accessToken}`,
  };
}

async function bookWithKey(
  user: TestUser,
  startAt: string,
  idempotencyKey: string,
) {
  return app.inject({
    method: 'POST',
    url: '/bookings',
    headers: {
      ...authHeader(user),
      'idempotency-key': idempotencyKey,
    },
    payload: {
      businessId,
      locationId,
      resourceId,
      serviceId,
      startAt,
    },
  });
}

async function seedAllWeek(resId: string): Promise<void> {
  for (const weekday of [1, 2, 3, 4, 5, 6, 7]) {
    await prisma.availabilityRule.create({
      data: {
        resourceId: resId,
        weekday,
        type: 'OPEN',
        startTime: '00:00',
        endTime: '23:59',
      },
    });
  }
}

async function countBookingsAt(
  startAt: string,
): Promise<number> {
  return prisma.booking.count({
    where: {
      resourceId,
      startAt: new Date(startAt),
    },
  });
}

async function countIdempotencyRecords(
  userId: string,
  key: string,
): Promise<number> {
  return prisma.idempotencyKey.count({
    where: {
      actorId: userId,
      key,
    },
  });
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();

  const stamp = Date.now();

  admin = await registerAndLogin(
    `idem-admin-${stamp}@test.local`,
    'admin',
  );

  customer = await registerAndLogin(
    `idem-cust-${stamp}@test.local`,
    'customer',
  );

  const bizRes = await app.inject({
    method: 'POST',
    url: '/businesses',
    headers: authHeader(admin),
    payload: {
      name: `Idem Biz ${stamp}`,
      timezone: 'UTC',
    },
  });

  expect(bizRes.statusCode).toBe(201);

  businessId = (
    bizRes.json() as { data: { id: string } }
  ).data.id;

  const locRes = await app.inject({
    method: 'POST',
    url: `/businesses/${businessId}/locations`,
    headers: authHeader(admin),
    payload: {
      name: 'Main',
    },
  });

  expect(locRes.statusCode).toBe(201);

  locationId = (
    locRes.json() as { data: { id: string } }
  ).data.id;

  const svcRes = await app.inject({
    method: 'POST',
    url: `/businesses/${businessId}/locations/${locationId}/services`,
    headers: authHeader(admin),
    payload: {
      name: 'Svc',
      durationMinutes: 30,
      priceCents: 5000,
    },
  });

  expect(svcRes.statusCode).toBe(201);

  serviceId = (
    svcRes.json() as { data: { id: string } }
  ).data.id;

  const resRes = await app.inject({
    method: 'POST',
    url: `/businesses/${businessId}/locations/${locationId}/resources`,
    headers: authHeader(admin),
    payload: {
      name: 'Res',
      bufferMinutes: 0,
    },
  });

  expect(resRes.statusCode).toBe(201);

  resourceId = (
    resRes.json() as { data: { id: string } }
  ).data.id;

  const linkRes = await app.inject({
    method: 'POST',
    url: `/businesses/${businessId}/locations/${locationId}/services/${serviceId}/resources/${resourceId}`,
    headers: authHeader(admin),
  });

  expect(linkRes.statusCode).toBe(201);

  await seedAllWeek(resourceId);
});

afterAll(async () => {
  await prisma.auditEvent.deleteMany({
    where: {
      booking: { businessId },
    },
  });

  await prisma.booking.deleteMany({
    where: { businessId },
  });

  await prisma.idempotencyKey.deleteMany({
    where: {
      actorId: {
        in: [admin.id, customer.id],
      },
    },
  });

  await prisma.availabilityRule.deleteMany({
    where: { resourceId },
  });

  await prisma.serviceResource.deleteMany({
    where: {
      service: {
        location: { businessId },
      },
    },
  });

  await prisma.service.deleteMany({
    where: {
      location: { businessId },
    },
  });

  await prisma.resource.deleteMany({
    where: {
      location: { businessId },
    },
  });

  await prisma.location.deleteMany({
    where: { businessId },
  });

  await prisma.business.delete({
    where: { id: businessId },
  });

  const ids = [admin.id, customer.id];

  await prisma.refreshToken.deleteMany({
    where: {
      userId: { in: ids },
    },
  });

  await prisma.user.deleteMany({
    where: {
      id: { in: ids },
    },
  });

  await app.close();
  await prisma.$disconnect();
});

// ============================================================
// 1. Same key + same payload: concurrent requests
// ============================================================

describe('Booking idempotency — concurrent requests', () => {
  it('20 parallel requests with the same key create exactly one booking', async () => {
    const START = '2030-01-05T10:00:00.000Z';
    const KEY = `idem-concurrency-${Date.now()}`;

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        bookWithKey(customer, START, KEY),
      ),
    );

    expect(
      results.every((response) => response.statusCode === 201),
    ).toBe(true);

    const bookingIds = new Set(
      results.map(bookingIdFrom),
    );

    expect(bookingIds.size).toBe(1);

    expect(await countBookingsAt(START)).toBe(1);

    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);
  });

  it('parallel requests with different keys on the same slot allow only one booking', async () => {
    const START = '2030-02-05T10:00:00.000Z';

    const keys = Array.from(
      { length: 20 },
      (_, index) => `idem-distinct-${Date.now()}-${index}`,
    );

    const results = await Promise.all(
      keys.map((key) =>
        bookWithKey(customer, START, key),
      ),
    );

    const statuses = results.map(
      (response) => response.statusCode,
    );

    expect(
      statuses.filter((status) => status === 201),
    ).toHaveLength(1);

    expect(
      statuses.filter((status) => status === 409),
    ).toHaveLength(19);

    expect(await countBookingsAt(START)).toBe(1);

    // Only the successful transaction should retain its key.
    const savedRecords = await prisma.idempotencyKey.count({
      where: {
        actorId: customer.id,
        key: { in: keys },
      },
    });

    expect(savedRecords).toBe(1);
  });
});

// ============================================================
// 2. Same key + different payload
// ============================================================

describe('Booking idempotency — payload conflicts', () => {
  it('same key with different payload returns 409 without creating another booking', async () => {
    const KEY = `idem-payload-conflict-${Date.now()}`;

    const FIRST_START = '2030-03-05T10:00:00.000Z';
    const DIFFERENT_START = '2030-03-05T10:15:00.000Z';

    const first = await bookWithKey(
      customer,
      FIRST_START,
      KEY,
    );

    expect(first.statusCode).toBe(201);

    const firstBookingId = bookingIdFrom(first);

    const conflicting = await bookWithKey(
      customer,
      DIFFERENT_START,
      KEY,
    );

    expect(conflicting.statusCode).toBe(409);

    const replay = await bookWithKey(
      customer,
      FIRST_START,
      KEY,
    );

    expect(replay.statusCode).toBe(201);
    expect(bookingIdFrom(replay)).toBe(firstBookingId);

    expect(await countBookingsAt(FIRST_START)).toBe(1);
    expect(await countBookingsAt(DIFFERENT_START)).toBe(0);

    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);
  });

  it('20 concurrent requests with the same key and two different payloads produce one winning payload', async () => {
    const KEY = `idem-concurrent-conflict-${Date.now()}`;

    const START_A = '2030-04-05T10:00:00.000Z';
    const START_B = '2030-04-05T10:15:00.000Z';

    const requests = Array.from(
      { length: 20 },
      (_, index) =>
        bookWithKey(
          customer,
          index % 2 === 0 ? START_A : START_B,
          KEY,
        ),
    );

    const results = await Promise.all(requests);

    const successCount = results.filter(
      (response) => response.statusCode === 201,
    ).length;

    const conflictCount = results.filter(
      (response) => response.statusCode === 409,
    ).length;

    // Ten requests use each payload.
    // The payload that acquires the key first gets 201 for all its replays.
    expect(successCount).toBe(10);
    expect(conflictCount).toBe(10);

    const successfulIds = new Set(
      results
        .filter((response) => response.statusCode === 201)
        .map(bookingIdFrom),
    );

    expect(successfulIds.size).toBe(1);

    const totalBookings =
      (await countBookingsAt(START_A)) +
      (await countBookingsAt(START_B));

    expect(totalBookings).toBe(1);

    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);
  });
});

// ============================================================
// 3. Sequential replay
// ============================================================

describe('Booking idempotency — sequential replay', () => {
  it('returns the original response when the client retries the same request', async () => {
    const START = '2030-05-05T10:00:00.000Z';
    const KEY = `idem-sequential-${Date.now()}`;

    const first = await bookWithKey(
      customer,
      START,
      KEY,
    );

    expect(first.statusCode).toBe(201);

    const firstBody = first.json() as {
      data: { id: string };
    };

    const replay = await bookWithKey(
      customer,
      START,
      KEY,
    );

    expect(replay.statusCode).toBe(201);

    const replayBody = replay.json() as {
      data: { id: string };
    };

    expect(replayBody).toEqual(firstBody);

    expect(await countBookingsAt(START)).toBe(1);

    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);
  });
});

// ============================================================
// 4. User isolation
// ============================================================

describe('Booking idempotency — actor isolation', () => {
  it('does not leak idempotency records between different users', async () => {
    const KEY = `idem-shared-${Date.now()}`;

    const START_CUSTOMER = '2030-06-05T10:00:00.000Z';
    const START_ADMIN = '2030-06-05T14:00:00.000Z';

    const customerResponse = await bookWithKey(
      customer,
      START_CUSTOMER,
      KEY,
    );

    expect(customerResponse.statusCode).toBe(201);

    const adminResponse = await bookWithKey(
      admin,
      START_ADMIN,
      KEY,
    );

    expect(adminResponse.statusCode).toBe(201);

    const customerBookingId = bookingIdFrom(customerResponse);
    const adminBookingId = bookingIdFrom(adminResponse);

    expect(customerBookingId).not.toBe(adminBookingId);

    expect(
      await prisma.idempotencyKey.count({
        where: { key: KEY },
      }),
    ).toBe(2);

    expect(
      await countBookingsAt(START_CUSTOMER),
    ).toBe(1);

    expect(
      await countBookingsAt(START_ADMIN),
    ).toBe(1);
  });
});

// ============================================================
// 5. B03 — Redis failure after PostgreSQL commit
// ============================================================

describe('B03 — Idempotency when Redis invalidation fails', () => {
  it('returns 201 and preserves the committed booking when Redis SCAN fails', async () => {
    const START = '2030-07-05T10:00:00.000Z';
    const KEY = `idem-redis-commit-${Date.now()}`;

    const scanSpy = vi
      .spyOn(redis, 'scan')
      .mockRejectedValueOnce(
        new Error('Injected Redis SCAN failure after commit'),
      );

    let firstResponse: BookingResponse;

    try {
      firstResponse = await bookWithKey(
        customer,
        START,
        KEY,
      );

      expect(scanSpy).toHaveBeenCalledTimes(1);
    } finally {
      scanSpy.mockRestore();
    }

    expect(firstResponse!.statusCode).toBe(201);

    const firstBookingId = bookingIdFrom(firstResponse!);

    // Verify PostgreSQL committed the booking.
    const savedBooking = await prisma.booking.findUnique({
      where: { id: firstBookingId },
    });

    expect(savedBooking).not.toBeNull();
    expect(savedBooking?.resourceId).toBe(resourceId);

    // Verify the idempotency record was committed too.
    const savedIdempotency = await prisma.idempotencyKey.findUnique({
      where: {
        actorId_key: {
          actorId: customer.id,
          key: KEY,
        },
      },
    });

    expect(savedIdempotency).not.toBeNull();
    expect(savedIdempotency?.statusCode).toBe(201);

    expect(await countBookingsAt(START)).toBe(1);
    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);
  });

  it('replays the same booking while Redis continues failing, then works after Redis recovers', async () => {
    const START = '2030-08-05T10:00:00.000Z';
    const KEY = `idem-redis-replay-${Date.now()}`;

    const scanSpy = vi
      .spyOn(redis, 'scan')
      .mockRejectedValue(
        new Error('Injected persistent Redis SCAN failure'),
      );

    let firstResponse: BookingResponse;
    let secondResponse: BookingResponse;
    let conflictingResponse: BookingResponse;

    try {
      // First request: PostgreSQL commits, Redis invalidation fails.
      firstResponse = await bookWithKey(
        customer,
        START,
        KEY,
      );

      expect(firstResponse.statusCode).toBe(201);

      const firstBookingId = bookingIdFrom(firstResponse);

      // Retry while Redis is still failing.
      secondResponse = await bookWithKey(
        customer,
        START,
        KEY,
      );

      expect(secondResponse.statusCode).toBe(201);
      expect(bookingIdFrom(secondResponse)).toBe(firstBookingId);

      // Same key with a different payload must still conflict.
      // It must not create another booking.
      conflictingResponse = await bookWithKey(
        customer,
        '2030-08-05T10:15:00.000Z',
        KEY,
      );

      expect(conflictingResponse.statusCode).toBe(409);

      // The conflict is rejected by PostgreSQL Idempotency
      // before the route attempts cache invalidation.
      expect(scanSpy).toHaveBeenCalledTimes(2);
    } finally {
      scanSpy.mockRestore();
    }

    const firstBookingId = bookingIdFrom(firstResponse!);

    // Redis has recovered. Another replay must still return
    // exactly the original booking.
    const recoveredReplay = await bookWithKey(
      customer,
      START,
      KEY,
    );

    expect(recoveredReplay.statusCode).toBe(201);

    expect(
      bookingIdFrom(recoveredReplay),
    ).toBe(firstBookingId);

    expect(await countBookingsAt(START)).toBe(1);

    expect(
      await countBookingsAt('2030-08-05T10:15:00.000Z'),
    ).toBe(0);

    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);
  });

  it('handles concurrent replays when Redis invalidation is unavailable', async () => {
    const START = '2030-09-05T10:00:00.000Z';
    const KEY = `idem-redis-concurrent-${Date.now()}`;

    const scanSpy = vi
      .spyOn(redis, 'scan')
      .mockRejectedValue(
        new Error('Injected Redis outage during concurrent requests'),
      );

    let results: BookingResponse[];

    try {
      results = await Promise.all(
        Array.from({ length: 12 }, () =>
          bookWithKey(customer, START, KEY),
        ),
      );

      expect(scanSpy).toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
    }

    expect(
      results.every((response) => response.statusCode === 201),
    ).toBe(true);

    const bookingIds = new Set(
      results.map(bookingIdFrom),
    );

    expect(bookingIds.size).toBe(1);

    expect(await countBookingsAt(START)).toBe(1);

    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);
  });
});

describe('Booking idempotency — expiration', () => {
  it('treats an expired idempotency key as a new request', async () => {
    const KEY = `idem-expired-${Date.now()}`;

    const FIRST_START = '2030-10-05T10:00:00.000Z';
    const SECOND_START = '2030-10-05T11:00:00.000Z';

    const first = await bookWithKey(
      customer,
      FIRST_START,
      KEY,
    );

    expect(first.statusCode).toBe(201);

    const firstBookingId = bookingIdFrom(first);

    const record = await prisma.idempotencyKey.findUniqueOrThrow({
      where: {
        actorId_key: {
          actorId: customer.id,
          key: KEY,
        },
      },
    });

    await prisma.idempotencyKey.update({
      where: { id: record.id },
      data: {
        createdAt: new Date(
          Date.now() - 8 * 24 * 60 * 60 * 1000,
        ),
      },
    });

    const second = await bookWithKey(
      customer,
      SECOND_START,
      KEY,
    );

    expect(second.statusCode).toBe(201);

    const secondBookingId = bookingIdFrom(second);

    expect(secondBookingId).not.toBe(firstBookingId);

    expect(await countBookingsAt(FIRST_START)).toBe(1);
    expect(await countBookingsAt(SECOND_START)).toBe(1);

    expect(
      await countIdempotencyRecords(customer.id, KEY),
    ).toBe(1);

    const refreshedRecord =
      await prisma.idempotencyKey.findUniqueOrThrow({
        where: {
          actorId_key: {
            actorId: customer.id,
            key: KEY,
          },
        },
      });

    expect(
      refreshedRecord.createdAt.getTime(),
    ).toBeGreaterThan(
      Date.now() - 60_000,
    );
  });
});
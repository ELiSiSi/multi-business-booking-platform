import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';import type { FastifyInstance } from 'fastify';

import { prisma } from '@reservio/database';
import { redis } from '@reservio/redis';
import { buildApp } from '../src/app.js';
import { AvailabilityCache } from '../src/modules/availability/repositories/availability-cache.js';

interface TestUser {
  id: string;
  email: string;
  accessToken: string;
}

interface TestBusiness {
  id: string;
}

interface TestLocation {
  id: string;
}

interface TestService {
  id: string;
}

interface TestResource {
  id: string;
}

interface BookingResponse {
  data: {
    id: string;
    status: string;
  };
}

type TestBookingStatus =
  | 'pending'
  | 'confirmed'
  | 'cancelled'
  | 'completed'
  | 'no_show';

const TEST_PASSWORD = 'TestPassword!123';

const MONDAY = '2027-11-01';
const SUNDAY = '2027-10-31';

const BOOKING_START = `${MONDAY}T10:00:00.000Z`;
const BOOKING_END = `${MONDAY}T10:30:00.000Z`;

let app: FastifyInstance;

let admin: TestUser;
let customer: TestUser;

let business: TestBusiness;
let location: TestLocation;
let service: TestService;
let resource: TestResource;

const availabilityCache = new AvailabilityCache();

async function clearResourceCache(): Promise<void> {
  await availabilityCache.invalidateForResource(resource.id);
}

async function registerAndLogin(
  email: string,
  role: 'admin' | 'customer',
): Promise<TestUser> {
  const registerRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email,
      password: TEST_PASSWORD,
      fullName: role === 'admin' ? 'Admin User' : 'Customer User',
    },
  });

  expect(registerRes.statusCode).toBe(201);

  const userId = (
    registerRes.json() as { user: { id: string } }
  ).user.id;

  if (role === 'admin') {
    await prisma.user.update({
      where: { id: userId },
      data: { role: 'admin' },
    });
  }

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: TEST_PASSWORD },
  });

  expect(loginRes.statusCode).toBe(200);

  const accessToken = (
    loginRes.json() as { accessToken: string }
  ).accessToken;

  return { id: userId, email, accessToken };
}

function authHeader(user: TestUser): Record<string, string> {
  return { authorization: `Bearer ${user.accessToken}` };
}

// Supports checking availability for any local date.
async function fetchAvailability(
  date: string = MONDAY,
): Promise<{
  statusCode: number;
  body: {
    data: {
      slots: { startAt: string }[];
      cached: boolean;
    };
  };
}> {
  const res = await app.inject({
    method: 'GET',
    url: `/businesses/${business.id}/locations/${location.id}/resources/${resource.id}/services/${service.id}/availability?date=${date}`,
    headers: authHeader(admin),
  });

  return {
    statusCode: res.statusCode,
    body: res.json() as {
      data: {
        slots: { startAt: string }[];
        cached: boolean;
      };
    },
  };
}

async function createBooking(
  startAt: string,
): Promise<{
  statusCode: number;
  body: BookingResponse;
}> {
  const res = await app.inject({
    method: 'POST',
    url: '/bookings',
    headers: authHeader(customer),
    payload: {
      businessId: business.id,
      locationId: location.id,
      resourceId: resource.id,
      serviceId: service.id,
      startAt,
    },
  });

  return {
    statusCode: res.statusCode,
    body: res.json() as BookingResponse,
  };
}

// Allows direct PostgreSQL fixtures with different dates,
// durations and historical buffer snapshots.
async function createDirectBooking(
  status: TestBookingStatus,
  bufferMinutes = 15,
  pendingExpiresAt: Date | null = null,
  startAt: string = BOOKING_START,
  endAt: string = BOOKING_END,
  durationMinutes = 30,
) {
  return prisma.booking.create({
    data: {
      businessId: business.id,
      locationId: location.id,
      resourceId: resource.id,
      serviceId: service.id,
      customerId: customer.id,
      startAt: new Date(startAt),
      endAt: new Date(endAt),
      durationMinutes,
      bufferMinutes,
      priceCents: 10000,
      currency: 'USD',
      status,
      pendingExpiresAt,
    },
  });
}

function getSlotStarts(
  result: Awaited<ReturnType<typeof fetchAvailability>>,
): string[] {
  return result.body.data.slots.map((slot) => slot.startAt);
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();

  const stamp = Date.now();

  admin = await registerAndLogin(
    `cache-admin-${stamp}@test.local`,
    'admin',
  );

  customer = await registerAndLogin(
    `cache-customer-${stamp}@test.local`,
    'customer',
  );

  const bizRes = await app.inject({
    method: 'POST',
    url: '/businesses',
    headers: authHeader(admin),
    payload: {
      name: `Cache Biz ${stamp}`,
      timezone: 'UTC',
    },
  });

  expect(bizRes.statusCode).toBe(201);

  business = (bizRes.json() as { data: TestBusiness }).data;

  const locRes = await app.inject({
    method: 'POST',
    url: `/businesses/${business.id}/locations`,
    headers: authHeader(admin),
    payload: { name: 'Main' },
  });

  expect(locRes.statusCode).toBe(201);

  location = (locRes.json() as { data: TestLocation }).data;

  const svcRes = await app.inject({
    method: 'POST',
    url: `/businesses/${business.id}/locations/${location.id}/services`,
    headers: authHeader(admin),
    payload: {
      name: 'Svc',
      durationMinutes: 30,
      priceCents: 10000,
    },
  });

  expect(svcRes.statusCode).toBe(201);

  service = (svcRes.json() as { data: TestService }).data;

  const resRes = await app.inject({
    method: 'POST',
    url: `/businesses/${business.id}/locations/${location.id}/resources`,
    headers: authHeader(admin),
    payload: {
      name: 'Res',
      bufferMinutes: 0,
    },
  });

  expect(resRes.statusCode).toBe(201);

  resource = (resRes.json() as { data: TestResource }).data;

  // Required association for booking creation.
  await prisma.serviceResource.create({
    data: {
      serviceId: service.id,
      resourceId: resource.id,
    },
  });

  for (const weekday of [1, 2, 3, 4, 5]) {
    await prisma.availabilityRule.create({
      data: {
        resourceId: resource.id,
        weekday,
        type: 'OPEN',
        startTime: '09:00',
        endTime: '12:00',
      },
    });
  }

  await clearResourceCache();
});

afterAll(async () => {
  await clearResourceCache();

  await prisma.auditEvent.deleteMany({
    where: {
      booking: {
        businessId: business.id,
      },
    },
  });

  await prisma.booking.deleteMany({
    where: { businessId: business.id },
  });

  await prisma.availabilityRule.deleteMany({
    where: { resourceId: resource.id },
  });

  await prisma.serviceResource.deleteMany({
    where: { serviceId: service.id },
  });

  await prisma.service.deleteMany({
    where: { locationId: location.id },
  });

  await prisma.resource.deleteMany({
    where: { locationId: location.id },
  });

  await prisma.location.deleteMany({
    where: { businessId: business.id },
  });

  await prisma.business.delete({
    where: { id: business.id },
  });

  await prisma.refreshToken.deleteMany({
    where: {
      userId: {
        in: [admin.id, customer.id],
      },
    },
  });

  await prisma.user.deleteMany({
    where: {
      id: {
        in: [admin.id, customer.id],
      },
    },
  });

  await app.close();
  await prisma.$disconnect();
});

describe('Availability — cache behavior', () => {
  it('first call is uncached and second call is cached', async () => {
    await clearResourceCache();

    const first = await fetchAvailability();

    expect(first.statusCode).toBe(200);
    expect(first.body.data.cached).toBe(false);

    const second = await fetchAvailability();

    expect(second.statusCode).toBe(200);
    expect(second.body.data.cached).toBe(true);
  });

  it('cached response equals the computed response', async () => {
    await clearResourceCache();

    const first = await fetchAvailability();
    const second = await fetchAvailability();

    expect(first.body.data.slots).toEqual(
      second.body.data.slots,
    );
  });

  it('resource invalidation evicts a warmed cache', async () => {
    await clearResourceCache();

    const first = await fetchAvailability();

    expect(first.body.data.cached).toBe(false);

    const warm = await fetchAvailability();

    expect(warm.body.data.cached).toBe(true);

    await clearResourceCache();

    const after = await fetchAvailability();

    expect(after.statusCode).toBe(200);
    expect(after.body.data.cached).toBe(false);
  });
});

describe('Availability — booking lifecycle', () => {
  it('booking creation, confirmation and cancellation invalidate cache correctly', async () => {
    await clearResourceCache();

    // Warm the cache.
    const initial = await fetchAvailability();

    expect(initial.statusCode).toBe(200);
    expect(initial.body.data.cached).toBe(false);

    const initialWarm = await fetchAvailability();

    expect(initialWarm.body.data.cached).toBe(true);

    expect(getSlotStarts(initial)).toContain(BOOKING_START);

    // Create a real pending booking through the API.
    const created = await createBooking(BOOKING_START);

    expect(created.statusCode).toBe(201);
    expect(created.body.data.status).toBe('pending');

    const bookingId = created.body.data.id;

    try {
      // Creation must invalidate the previously cached availability.
      const afterCreate = await fetchAvailability();

      expect(afterCreate.statusCode).toBe(200);
      expect(afterCreate.body.data.cached).toBe(false);

      let starts = getSlotStarts(afterCreate);

      expect(starts).not.toContain(BOOKING_START);
      expect(starts).not.toContain(`${MONDAY}T10:15:00.000Z`);

      // Confirm the booking.
      const confirmRes = await app.inject({
        method: 'POST',
        url: `/bookings/${bookingId}/confirm`,
        headers: authHeader(admin),
      });

      expect(confirmRes.statusCode).toBe(200);
      expect(confirmRes.json().data.status).toBe('confirmed');

      const afterConfirm = await fetchAvailability();

      expect(afterConfirm.statusCode).toBe(200);
      expect(afterConfirm.body.data.cached).toBe(false);

      starts = getSlotStarts(afterConfirm);

      expect(starts).not.toContain(BOOKING_START);

      // Admin cancellation must release the slot.
      const cancelRes = await app.inject({
        method: 'POST',
        url: `/bookings/${bookingId}/cancel`,
        headers: authHeader(admin),
        payload: { reason: 'B01 test cancellation' },
      });

      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.json().data.status).toBe('cancelled');

      const afterCancel = await fetchAvailability();

      expect(afterCancel.statusCode).toBe(200);
      expect(afterCancel.body.data.cached).toBe(false);

      starts = getSlotStarts(afterCancel);

      expect(starts).toContain(BOOKING_START);
    } finally {
      await prisma.booking.deleteMany({
        where: { id: bookingId },
      });

      await clearResourceCache();
    }
  });
});

describe('Availability — active booking statuses', () => {
  it.each(['confirmed', 'no_show'] as const)(
    '%s booking blocks its protected interval',
    async (status) => {
      const booking = await createDirectBooking(
        status,
        15,
      );

      try {
        await clearResourceCache();

        const result = await fetchAvailability();

        expect(result.statusCode).toBe(200);

        const starts = getSlotStarts(result);

        // Booking interval is 10:00-10:30.
        expect(starts).not.toContain(`${MONDAY}T10:00:00.000Z`);
        expect(starts).not.toContain(`${MONDAY}T10:15:00.000Z`);

        // The 15-minute stored buffer extends protection to 10:45.
        expect(starts).not.toContain(`${MONDAY}T10:30:00.000Z`);

        // A slot ending exactly at booking start remains available.
        expect(starts).toContain(`${MONDAY}T09:30:00.000Z`);

        // A slot that overlaps the booking start is blocked.
        expect(starts).not.toContain(`${MONDAY}T09:45:00.000Z`);

        // The first slot starting at the protected end is available.
        expect(starts).toContain(`${MONDAY}T10:45:00.000Z`);
      } finally {
        await prisma.booking.delete({
          where: { id: booking.id },
        });

        await clearResourceCache();
      }
    },
  );

  it('expired pending booking remains blocking until Worker cancels it', async () => {
    const booking = await createDirectBooking(
      'pending',
      15,
      new Date(Date.now() - 60_000),
    );

    try {
      await clearResourceCache();

      const storedBooking = await prisma.booking.findUnique({
        where: { id: booking.id },
        select: {
          status: true,
          pendingExpiresAt: true,
        },
      });

      expect(storedBooking?.status).toBe('pending');
      expect(storedBooking?.pendingExpiresAt?.getTime()).toBeLessThan(
        Date.now(),
      );

      const result = await fetchAvailability();

      expect(result.statusCode).toBe(200);

      const starts = getSlotStarts(result);

      // Expired timestamp alone must not release a DB-excluded booking.
      expect(starts).not.toContain(`${MONDAY}T10:00:00.000Z`);
      expect(starts).not.toContain(`${MONDAY}T10:30:00.000Z`);
      expect(starts).toContain(`${MONDAY}T10:45:00.000Z`);
    } finally {
      await prisma.booking.delete({
        where: { id: booking.id },
      });

      await clearResourceCache();
    }
  });
});

describe('Availability — booking buffer snapshots', () => {
  it('uses the booking stored buffer instead of the current resource buffer', async () => {
    const booking = await createDirectBooking(
      'confirmed',
      15,
    );

    const originalResource = await prisma.resource.findUniqueOrThrow({
      where: { id: resource.id },
      select: { bufferMinutes: true },
    });

    try {
      // Change the current resource buffer after booking creation.
      await prisma.resource.update({
        where: { id: resource.id },
        data: { bufferMinutes: 60 },
      });

      await clearResourceCache();

      const storedBooking = await prisma.booking.findUniqueOrThrow({
        where: { id: booking.id },
        select: { bufferMinutes: true },
      });

      const updatedResource = await prisma.resource.findUniqueOrThrow({
        where: { id: resource.id },
        select: { bufferMinutes: true },
      });

      expect(storedBooking.bufferMinutes).toBe(15);
      expect(updatedResource.bufferMinutes).toBe(60);

      const result = await fetchAvailability();

      expect(result.statusCode).toBe(200);
      expect(result.body.data.cached).toBe(false);

      const starts = getSlotStarts(result);

      // Existing booking buffer ends at 10:45, not 11:30.
      expect(starts).not.toContain(`${MONDAY}T10:30:00.000Z`);
      expect(starts).toContain(`${MONDAY}T10:45:00.000Z`);
    } finally {
      try {
        await prisma.resource.update({
          where: { id: resource.id },
          data: {
            bufferMinutes: originalResource.bufferMinutes,
          },
        });
      } finally {
        await prisma.booking.deleteMany({
          where: { id: booking.id },
        });

        await clearResourceCache();
      }
    }
  });
});

describe('Availability — cross-midnight bookings', () => {
  it('blocks next-day slots for a booking that starts on the previous day', async () => {
    // Add a Monday 00:00-02:00 opening window.
    const midnightRule = await prisma.availabilityRule.create({
      data: {
        resourceId: resource.id,
        weekday: 1,
        type: 'OPEN',
        startTime: '00:00',
        endTime: '02:00',
      },
    });

    let bookingId: string | null = null;

    try {
      // Sunday 23:30 -> Monday 00:30.
      const booking = await createDirectBooking(
        'confirmed',
        0,
        null,
        `${SUNDAY}T23:30:00.000Z`,
        `${MONDAY}T00:30:00.000Z`,
        60,
      );

      bookingId = booking.id;

      await clearResourceCache();

      const result = await fetchAvailability(MONDAY);

      expect(result.statusCode).toBe(200);
      expect(result.body.data.cached).toBe(false);

      const starts = getSlotStarts(result);

      // These slots overlap the booking itself.
      expect(starts).not.toContain(`${MONDAY}T00:00:00.000Z`);
      expect(starts).not.toContain(`${MONDAY}T00:15:00.000Z`);

      // A slot beginning exactly when the booking ends is available.
      expect(starts).toContain(`${MONDAY}T00:30:00.000Z`);
    } finally {
      if (bookingId) {
        await prisma.booking.deleteMany({
          where: { id: bookingId },
        });
      }

      await prisma.availabilityRule.delete({
        where: { id: midnightRule.id },
      });

      await clearResourceCache();
    }
  });

  it('blocks next-day slots when a previous-day booking buffer crosses midnight', async () => {
    const midnightRule = await prisma.availabilityRule.create({
      data: {
        resourceId: resource.id,
        weekday: 1,
        type: 'OPEN',
        startTime: '00:00',
        endTime: '02:00',
      },
    });

    let bookingId: string | null = null;

    try {
      // Sunday 23:00 -> Sunday 23:30.
      // The stored 45-minute buffer extends until Monday 00:15.
      const booking = await createDirectBooking(
        'confirmed',
        45,
        null,
        `${SUNDAY}T23:00:00.000Z`,
        `${SUNDAY}T23:30:00.000Z`,
        30,
      );

      bookingId = booking.id;

      await clearResourceCache();

      const result = await fetchAvailability(MONDAY);

      expect(result.statusCode).toBe(200);
      expect(result.body.data.cached).toBe(false);

      const starts = getSlotStarts(result);

      // 00:00-00:30 overlaps the previous day's stored buffer.
      expect(starts).not.toContain(`${MONDAY}T00:00:00.000Z`);

      // Protection ends exactly at 00:15.
      expect(starts).toContain(`${MONDAY}T00:15:00.000Z`);
    } finally {
      if (bookingId) {
        await prisma.booking.deleteMany({
          where: { id: bookingId },
        });
      }

      await prisma.availabilityRule.delete({
        where: { id: midnightRule.id },
      });

      await clearResourceCache();
    }
  });
});

describe('Availability — inactive booking statuses', () => {
  it.each(['cancelled', 'completed'] as const)(
    '%s booking does not block availability',
    async (status) => {
      const booking = await createDirectBooking(
        status,
        15,
      );

      try {
        await clearResourceCache();

        const result = await fetchAvailability();

        expect(result.statusCode).toBe(200);

        const starts = getSlotStarts(result);

        expect(starts).toContain(BOOKING_START);
      } finally {
        await prisma.booking.delete({
          where: { id: booking.id },
        });

        await clearResourceCache();
      }
    },
  );
});

describe('Availability — non-UTC timezone integration', () => {
  it('blocks a booking at Cairo local midnight when its UTC instant is on the previous day', async () => {
    const originalBusiness = await prisma.business.findUniqueOrThrow({
      where: { id: business.id },
      select: { timezone: true },
    });

    const originalLocation = await prisma.location.findUniqueOrThrow({
      where: { id: location.id },
      select: { timezone: true },
    });

    const midnightRule = await prisma.availabilityRule.create({
      data: {
        resourceId: resource.id,
        weekday: 1,
        type: 'OPEN',
        startTime: '00:00',
        endTime: '02:00',
      },
    });

    let bookingId: string | null = null;

    try {
      // Force the location to inherit the business timezone.
      await prisma.business.update({
        where: { id: business.id },
        data: { timezone: 'Africa/Cairo' },
      });

      await prisma.location.update({
        where: { id: location.id },
        data: { timezone: null },
      });

      // Monday 00:00 in Cairo = Sunday 22:00 UTC.
      const booking = await createDirectBooking(
        'confirmed',
        0,
        null,
        `${SUNDAY}T22:00:00.000Z`,
        `${SUNDAY}T22:30:00.000Z`,
        30,
      );

      bookingId = booking.id;

      await clearResourceCache();

      const result = await fetchAvailability(MONDAY);

      expect(result.statusCode).toBe(200);
      expect(result.body.data.cached).toBe(false);

      const starts = getSlotStarts(result);

      // The booked local 00:00 slot must be hidden.
      expect(starts).not.toContain(`${SUNDAY}T22:00:00.000Z`);

      // The next slot at local 00:30 should be available.
      expect(starts).toContain(`${SUNDAY}T22:30:00.000Z`);
    } finally {
      if (bookingId) {
        await prisma.booking.deleteMany({
          where: { id: bookingId },
        });
      }

      await prisma.availabilityRule.delete({
        where: { id: midnightRule.id },
      });

      await prisma.location.update({
        where: { id: location.id },
        data: { timezone: originalLocation.timezone },
      });

      await prisma.business.update({
        where: { id: business.id },
        data: { timezone: originalBusiness.timezone },
      });

      await clearResourceCache();
    }
  });
});

describe('CreateBooking — non-UTC timezone integration', () => {
  it('creates and rejects duplicate bookings using Cairo local-day boundaries', async () => {
    const originalBusiness = await prisma.business.findUniqueOrThrow({
      where: { id: business.id },
      select: { timezone: true },
    });

    const originalLocation = await prisma.location.findUniqueOrThrow({
      where: { id: location.id },
      select: { timezone: true },
    });

    const midnightRule = await prisma.availabilityRule.create({
      data: {
        resourceId: resource.id,
        weekday: 1,
        type: 'OPEN',
        startTime: '00:00',
        endTime: '02:00',
      },
    });

    let bookingId: string | null = null;

    try {
      await prisma.business.update({
        where: { id: business.id },
        data: { timezone: 'Africa/Cairo' },
      });

      await prisma.location.update({
        where: { id: location.id },
        data: { timezone: null },
      });

      // Monday 00:00 Cairo = Sunday 22:00 UTC.
      const startAt = `${SUNDAY}T22:00:00.000Z`;

      const created = await createBooking(startAt);

      if (created.statusCode === 201) {
        bookingId = created.body.data.id;
      }

      expect(created.statusCode).toBe(201);

      const availability = await fetchAvailability(MONDAY);

      expect(availability.statusCode).toBe(200);
      expect(getSlotStarts(availability)).not.toContain(startAt);

      // The same local slot must be rejected as already booked.
      const duplicate = await createBooking(startAt);

      expect(duplicate.statusCode).toBe(409);
    } finally {
      if (bookingId) {
        await prisma.booking.deleteMany({
          where: { id: bookingId },
        });
      }

      await prisma.availabilityRule.delete({
        where: { id: midnightRule.id },
      });

      await prisma.location.update({
        where: { id: location.id },
        data: { timezone: originalLocation.timezone },
      });

      await prisma.business.update({
        where: { id: business.id },
        data: { timezone: originalBusiness.timezone },
      });

      await clearResourceCache();
    }
  });
});



// ==================================================
// B03 — Redis Failure Injection
// ==================================================

async function warmAvailabilityForFaultTests(): Promise<void> {
  await clearResourceCache();

  const cold = await fetchAvailability();

  expect(cold.statusCode).toBe(200);
  expect(cold.body.data.cached).toBe(false);

  const warm = await fetchAvailability();

  expect(warm.statusCode).toBe(200);
  expect(warm.body.data.cached).toBe(true);
}

async function removeBookingFixtures(
  bookingIds: string[],
): Promise<void> {
  if (bookingIds.length > 0) {
    await prisma.auditEvent.deleteMany({
      where: {
        bookingId: { in: bookingIds },
      },
    });

    await prisma.booking.deleteMany({
      where: {
        id: { in: bookingIds },
      },
    });
  }

  await clearResourceCache();
}

async function getBookingStatus(
  bookingId: string,
): Promise<string | null> {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { status: true },
  });

  return booking?.status ?? null;
}

async function countActiveBookingsAtStart(): Promise<number> {
  return prisma.booking.count({
    where: {
      resourceId: resource.id,
      startAt: new Date(BOOKING_START),
      status: {
        in: ['pending', 'confirmed', 'no_show'],
      },
    },
  });
}

// --------------------------------------------------
// 1. Redis GET failures — PostgreSQL fallback
// --------------------------------------------------

describe('B03 — Availability fallback when Redis GET fails', () => {
  it.each([
    'ECONNRESET',
    'ETIMEDOUT',
    'Command timed out',
  ])(
    'falls back to PostgreSQL when Redis GET fails: %s',
    async (errorMessage) => {
      let bookingId: string | undefined;

      try {
        // Prepare a valid, warmed cache BEFORE injecting failure.
        await clearResourceCache();

        const initial = await fetchAvailability();

        expect(initial.statusCode).toBe(200);
        expect(initial.body.data.cached).toBe(false);

        const warm = await fetchAvailability();

        expect(warm.statusCode).toBe(200);
        expect(warm.body.data.cached).toBe(true);

        // Change PostgreSQL directly without invalidating Redis.
        const booking = await createDirectBooking(
          'confirmed',
          0,
        );

        bookingId = booking.id;

        // Inject failure immediately before the target request.
        const getSpy = vi
          .spyOn(redis, 'get')
          .mockRejectedValueOnce(new Error(errorMessage));

        try {
          const result = await fetchAvailability();

          expect(result.statusCode).toBe(200);
          expect(result.body.data.cached).toBe(false);

          // PostgreSQL must override stale cached availability.
          expect(getSlotStarts(result)).not.toContain(
            BOOKING_START,
          );

          expect(getSpy).toHaveBeenCalledTimes(1);
        } finally {
          getSpy.mockRestore();
        }

        // The fallback computation should repair the cache.
        const recovered = await fetchAvailability();

        expect(recovered.statusCode).toBe(200);
        expect(recovered.body.data.cached).toBe(true);

        expect(getSlotStarts(recovered)).not.toContain(
          BOOKING_START,
        );
      } finally {
        if (bookingId) {
          await removeBookingFixtures([bookingId]);
        } else {
          await clearResourceCache();
        }
      }
    },
  );
});

// --------------------------------------------------
// 2. Corrupted cache payload
// --------------------------------------------------

describe('B03 — Corrupted Redis cache payload', () => {
  it('ignores invalid JSON and recomputes availability from PostgreSQL', async () => {
    let bookingId: string | undefined;

    const getSpy = vi
      .spyOn(redis, 'get')
      .mockResolvedValueOnce('{ invalid-json');

    try {
      const booking = await createDirectBooking(
        'confirmed',
        0,
      );

      bookingId = booking.id;

      const result = await fetchAvailability();

      expect(result.statusCode).toBe(200);
      expect(result.body.data.cached).toBe(false);

      expect(getSlotStarts(result)).not.toContain(
        BOOKING_START,
      );

      // Verify that the repaired cache is usable.
      getSpy.mockRestore();

      const recovered = await fetchAvailability();

      expect(recovered.statusCode).toBe(200);
      expect(recovered.body.data.cached).toBe(true);
    } finally {
      getSpy.mockRestore();

      if (bookingId) {
        await removeBookingFixtures([bookingId]);
      } else {
        await clearResourceCache();
      }
    }
  });
});

// --------------------------------------------------
// 3. Redis SET failures
// --------------------------------------------------

describe('B03 — Availability fallback when Redis SET fails', () => {
  it('returns computed availability even when Redis SET fails', async () => {
    let bookingId: string | undefined;

    const setSpy = vi
      .spyOn(redis, 'set')
      .mockRejectedValueOnce(
        new Error('Injected Redis SET failure'),
      );

    try {
      const booking = await createDirectBooking(
        'confirmed',
        0,
      );

      bookingId = booking.id;

      await clearResourceCache();

      const result = await fetchAvailability();

      expect(result.statusCode).toBe(200);
      expect(result.body.data.cached).toBe(false);

      expect(getSlotStarts(result)).not.toContain(
        BOOKING_START,
      );

      expect(setSpy).toHaveBeenCalled();
      setSpy.mockRestore();

      // First request after SET recovery fills the cache.
      const recovered = await fetchAvailability();

      expect(recovered.statusCode).toBe(200);
      expect(recovered.body.data.cached).toBe(false);

      const warm = await fetchAvailability();

      expect(warm.statusCode).toBe(200);
      expect(warm.body.data.cached).toBe(true);
    } finally {
      setSpy.mockRestore();

      if (bookingId) {
        await removeBookingFixtures([bookingId]);
      } else {
        await clearResourceCache();
      }
    }
  });
});

// --------------------------------------------------
// 4. Concurrent requests during Redis outage
// --------------------------------------------------

describe('B03 — Concurrent availability requests during Redis outage', () => {
  it('serves 12 concurrent availability requests from PostgreSQL', async () => {
    let bookingId: string | undefined;

    const getSpy = vi
      .spyOn(redis, 'get')
      .mockRejectedValue(
        new Error('Redis connection unavailable'),
      );

    const setSpy = vi
      .spyOn(redis, 'set')
      .mockRejectedValue(
        new Error('Redis connection unavailable'),
      );

    try {
      const booking = await createDirectBooking(
        'confirmed',
        0,
      );

      bookingId = booking.id;

      await clearResourceCache();

      const responses = await Promise.all(
        Array.from(
          { length: 12 },
          () => fetchAvailability(),
        ),
      );

      expect(responses).toHaveLength(12);

      for (const response of responses) {
        expect(response.statusCode).toBe(200);
        expect(response.body.data.cached).toBe(false);

        expect(getSlotStarts(response)).not.toContain(
          BOOKING_START,
        );
      }

      // Every concurrent request must see the same DB-backed result.
      for (const response of responses.slice(1)) {
        expect(response.body.data.slots).toEqual(
          responses[0]!.body.data.slots,
        );
      }

      getSpy.mockRestore();
      setSpy.mockRestore();

      // Redis recovers.
      const firstRecovery = await fetchAvailability();

      expect(firstRecovery.statusCode).toBe(200);
      expect(firstRecovery.body.data.cached).toBe(false);

      const secondRecovery = await fetchAvailability();

      expect(secondRecovery.statusCode).toBe(200);
      expect(secondRecovery.body.data.cached).toBe(true);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();

      if (bookingId) {
        await removeBookingFixtures([bookingId]);
      } else {
        await clearResourceCache();
      }
    }
  });
});

// --------------------------------------------------
// 5. Cache invalidation SCAN failure after booking commit
// --------------------------------------------------

describe('B03 — Booking creation when Redis SCAN fails', () => {
  it('keeps the committed booking and rejects a duplicate despite stale cached availability', async () => {
    let bookingId: string | undefined;

    try {
      // Warm cache normally first.
      await warmAvailabilityForFaultTests();

      // Inject SCAN failure only after cache preparation.
      const scanSpy = vi
        .spyOn(redis, 'scan')
        .mockRejectedValueOnce(
          new Error('Injected Redis SCAN failure'),
        );

      try {
        // PostgreSQL commit should succeed.
        // Cache invalidation should fail without affecting the response.
        const created = await createBooking(BOOKING_START);

        expect(created.statusCode).toBe(201);
        expect(created.body.data.status).toBe('pending');

        bookingId = created.body.data.id;

        expect(scanSpy).toHaveBeenCalledTimes(1);

        expect(await getBookingStatus(bookingId)).toBe(
          'pending',
        );

        expect(await countActiveBookingsAtStart()).toBe(1);
      } finally {
        scanSpy.mockRestore();
      }

      // The old cache entry should still exist.
      const stale = await fetchAvailability();

      expect(stale.statusCode).toBe(200);
      expect(stale.body.data.cached).toBe(true);

      expect(getSlotStarts(stale)).toContain(
        BOOKING_START,
      );

      // PostgreSQL must reject a duplicate even when Redis is stale.
      const duplicate = await createBooking(BOOKING_START);

      expect(duplicate.statusCode).toBe(409);

      // Exactly one active booking must remain.
      expect(await countActiveBookingsAtStart()).toBe(1);
    } finally {
      if (bookingId) {
        await removeBookingFixtures([bookingId]);
      } else {
        await clearResourceCache();
      }
    }
  });
});

// --------------------------------------------------
// 6. Cache invalidation DEL failure after booking commit
// --------------------------------------------------

describe('B03 — Booking creation when Redis DEL fails', () => {
  it('preserves a committed booking when cache deletion fails', async () => {
    let bookingId: string | undefined;

    const delSpy = vi
      .spyOn(redis, 'del')
      .mockRejectedValueOnce(
        new Error('Injected Redis DEL failure'),
      );

    try {
      await warmAvailabilityForFaultTests();

      const created = await createBooking(BOOKING_START);

      expect(created.statusCode).toBe(201);
      expect(created.body.data.status).toBe('pending');

      bookingId = created.body.data.id;

      expect(delSpy).toHaveBeenCalled();

      expect(await getBookingStatus(bookingId)).toBe(
        'pending',
      );

      expect(await countActiveBookingsAtStart()).toBe(1);

      delSpy.mockRestore();

      const stale = await fetchAvailability();

      expect(stale.statusCode).toBe(200);
      expect(stale.body.data.cached).toBe(true);

      expect(getSlotStarts(stale)).toContain(
        BOOKING_START,
      );

      // Stale cache must never authorize a duplicate booking.
      const duplicate = await createBooking(BOOKING_START);

      expect(duplicate.statusCode).toBe(409);

      expect(await countActiveBookingsAtStart()).toBe(1);
    } finally {
      delSpy.mockRestore();

      if (bookingId) {
        await removeBookingFixtures([bookingId]);
      } else {
        await clearResourceCache();
      }
    }
  });
});

// --------------------------------------------------
// 7. Confirmation when Redis invalidation fails
// --------------------------------------------------

describe('B03 — Confirmation when Redis invalidation fails', () => {
  it('returns success after the database confirmation even when SCAN fails', async () => {
    let bookingId: string | undefined;

    const scanSpy = vi
      .spyOn(redis, 'scan')
      .mockRejectedValueOnce(
        new Error('Redis unavailable during confirmation'),
      );

    try {
      const created = await createBooking(BOOKING_START);

      expect(created.statusCode).toBe(201);

      bookingId = created.body.data.id;

      await warmAvailabilityForFaultTests();

      const response = await app.inject({
        method: 'POST',
        url: `/bookings/${bookingId}/confirm`,
        headers: authHeader(admin),
      });

      expect(response.statusCode).toBe(200);

      expect(response.json().data.status).toBe(
        'confirmed',
      );

      expect(scanSpy).toHaveBeenCalled();

      expect(await getBookingStatus(bookingId)).toBe(
        'confirmed',
      );
    } finally {
      scanSpy.mockRestore();

      if (bookingId) {
        await removeBookingFixtures([bookingId]);
      } else {
        await clearResourceCache();
      }
    }
  });
});

// --------------------------------------------------
// 8. Cancellation when Redis invalidation fails
// --------------------------------------------------

describe('B03 — Cancellation when Redis invalidation fails', () => {
  it('commits cancellation and allows a new booking from PostgreSQL despite stale cache', async () => {
    const bookingIds: string[] = [];

    const delSpy = vi
      .spyOn(redis, 'del')
      .mockRejectedValueOnce(
        new Error('Redis DEL failure during cancellation'),
      );

    try {
      const created = await createBooking(BOOKING_START);

      expect(created.statusCode).toBe(201);

      const originalBookingId = created.body.data.id;

      bookingIds.push(originalBookingId);

      const confirm = await app.inject({
        method: 'POST',
        url: `/bookings/${originalBookingId}/confirm`,
        headers: authHeader(admin),
      });

      expect(confirm.statusCode).toBe(200);

      await warmAvailabilityForFaultTests();

      const cancel = await app.inject({
        method: 'POST',
        url: `/bookings/${originalBookingId}/cancel`,
        headers: authHeader(admin),
        payload: {
          reason: 'B03 Redis failure injection',
        },
      });

      expect(cancel.statusCode).toBe(200);

      expect(cancel.json().data.status).toBe(
        'cancelled',
      );

      expect(delSpy).toHaveBeenCalled();

      expect(await getBookingStatus(originalBookingId)).toBe(
        'cancelled',
      );

      delSpy.mockRestore();

      // Cache may still say the slot is unavailable.
      const stale = await fetchAvailability();

      expect(stale.statusCode).toBe(200);
      expect(stale.body.data.cached).toBe(true);

      expect(getSlotStarts(stale)).not.toContain(
        BOOKING_START,
      );

      // PostgreSQL says the original booking is cancelled.
      // The same slot must now be bookable.
      const replacement = await createBooking(BOOKING_START);

      expect(replacement.statusCode).toBe(201);

      const replacementBookingId =
        replacement.body.data.id;

      bookingIds.push(replacementBookingId);

      expect(replacementBookingId).not.toBe(
        originalBookingId,
      );

      expect(await getBookingStatus(replacementBookingId)).toBe(
        'pending',
      );
    } finally {
      delSpy.mockRestore();

      await removeBookingFixtures(bookingIds);
    }
  });
});

// --------------------------------------------------
// 9. Service-level cache invalidation failure
// --------------------------------------------------

describe('B03 — Service cache invalidation failures', () => {
  it('does not throw when service invalidation SCAN fails', async () => {
    const cacheKey =
      `slots:${business.id}:${resource.id}:${service.id}:${MONDAY}`;

    await redis.set(cacheKey, 'test-cache', 'EX', 90);

    const scanSpy = vi
      .spyOn(redis, 'scan')
      .mockRejectedValueOnce(
        new Error('Service invalidation SCAN failure'),
      );

    try {
      await expect(
        availabilityCache.invalidateForService(service.id),
      ).resolves.toBeUndefined();

      expect(scanSpy).toHaveBeenCalled();

      expect(await redis.exists(cacheKey)).toBe(1);
    } finally {
      scanSpy.mockRestore();

      await redis.del(cacheKey);
    }
  });

  it('does not throw when service invalidation DEL fails', async () => {
    const cacheKey =
      `slots:${business.id}:${resource.id}:${service.id}:${MONDAY}`;

    await redis.set(cacheKey, 'test-cache', 'EX', 90);

    const delSpy = vi
      .spyOn(redis, 'del')
      .mockRejectedValueOnce(
        new Error('Service invalidation DEL failure'),
      );

    try {
      await expect(
        availabilityCache.invalidateForService(service.id),
      ).resolves.toBeUndefined();

      expect(delSpy).toHaveBeenCalled();

      expect(await redis.exists(cacheKey)).toBe(1);
    } finally {
      delSpy.mockRestore();

      await redis.del(cacheKey);
    }
  });
});

// --------------------------------------------------
// 10. Cache TTL and recovery
// --------------------------------------------------

describe('B03 — Cache TTL and recovery', () => {
  it('stores availability with the expected 90-second TTL', async () => {
    await clearResourceCache();

    const result = await fetchAvailability();

    expect(result.statusCode).toBe(200);

    const cacheKey =
      `slots:${business.id}:${resource.id}:${service.id}:${MONDAY}`;

    const ttl = await redis.ttl(cacheKey);

    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(90);
  });

  it('recovers normal cache behavior after a temporary Redis failure', async () => {
    const getSpy = vi
      .spyOn(redis, 'get')
      .mockRejectedValueOnce(
        new Error('Temporary Redis outage'),
      );

    try {
      await clearResourceCache();

      const duringFailure = await fetchAvailability();

      expect(duringFailure.statusCode).toBe(200);
      expect(duringFailure.body.data.cached).toBe(false);

      getSpy.mockRestore();

      // The fallback path should have populated Redis.
      const recovered = await fetchAvailability();

      expect(recovered.statusCode).toBe(200);
      expect(recovered.body.data.cached).toBe(true);
    } finally {
      getSpy.mockRestore();

      await clearResourceCache();
    }
  });
});

describe('Availability cache invalidation after catalog changes', () => {
  const cacheKey = () =>
    `slots:${business.id}:${resource.id}:${service.id}:${MONDAY}`;

  it('invalidates business availability after updating slot settings', async () => {
    const original = await prisma.business.findUniqueOrThrow({
      where: { id: business.id },
      select: { slotGranularityMinutes: true },
    });

    await warmAvailabilityForFaultTests();

    try {
      const response = await app.inject({
        method: 'PATCH',
        url: `/businesses/${business.id}`,
        headers: authHeader(admin),
        payload: { slotGranularityMinutes: 30 },
      });

      expect(response.statusCode).toBe(200);
      expect(await redis.exists(cacheKey())).toBe(0);
    } finally {
      await prisma.business.update({
        where: { id: business.id },
        data: original,
      });
      await clearResourceCache();
    }
  });

  it('invalidates business availability after updating location timezone', async () => {
    const original = await prisma.location.findUniqueOrThrow({
      where: { id: location.id },
      select: { timezone: true },
    });

    await warmAvailabilityForFaultTests();

    try {
      const response = await app.inject({
        method: 'PATCH',
        url: `/businesses/${business.id}/locations/${location.id}`,
        headers: authHeader(admin),
        payload: { timezone: 'Africa/Cairo' },
      });

      expect(response.statusCode).toBe(200);
      expect(await redis.exists(cacheKey())).toBe(0);
    } finally {
      await prisma.location.update({
        where: { id: location.id },
        data: original,
      });
      await clearResourceCache();
    }
  });

  it('invalidates resource cache after unassigning and reassigning it', async () => {
    const url =
      `/businesses/${business.id}/locations/${location.id}` +
      `/services/${service.id}/resources/${resource.id}`;

    await warmAvailabilityForFaultTests();

    try {
      const unassigned = await app.inject({
        method: 'DELETE',
        url,
        headers: authHeader(admin),
      });

      expect(unassigned.statusCode).toBe(204);
      expect(await redis.exists(cacheKey())).toBe(0);

      await redis.set(cacheKey(), 'stale-cache', 'EX', 90);

      const assigned = await app.inject({
        method: 'POST',
        url,
        headers: authHeader(admin),
      });

      expect(assigned.statusCode).toBe(201);
      expect(await redis.exists(cacheKey())).toBe(0);
    } finally {
      const existing = await prisma.serviceResource.findFirst({
        where: {
          serviceId: service.id,
          resourceId: resource.id,
        },
      });

      if (!existing) {
        await prisma.serviceResource.create({
          data: {
            serviceId: service.id,
            resourceId: resource.id,
          },
        });
      }

      await clearResourceCache();
    }
  });
});

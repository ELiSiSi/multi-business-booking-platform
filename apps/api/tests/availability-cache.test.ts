import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { prisma } from '@reservio/database';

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
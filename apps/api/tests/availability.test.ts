
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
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

interface BookingPayload {
  businessId: string;
  locationId: string;
  resourceId: string;
  serviceId: string;
  startAt: string;
}

const TEST_PASSWORD = 'TestPassword!123';

const MONDAY = '2027-10-04';
const SATURDAY = '2027-10-09';
const BOOKING_START = `${MONDAY}T10:00:00.000Z`;

let app: FastifyInstance;

let adminA: TestUser;
let adminB: TestUser;
let customerA: TestUser;

let businessA: TestBusiness;
let businessB: TestBusiness;

let locationA: TestLocation;
let locationB: TestLocation;

let serviceA: TestService;
let serviceB: TestService;

let resourceA: TestResource;
let resourceB: TestResource;

const availabilityCache = new AvailabilityCache();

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

  const userId = (registerRes.json() as { user: { id: string } }).user.id;

  if (role === 'admin') {
    await prisma.user.update({
      where: { id: userId },
      data: { role: 'admin' },
    });
  }

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: {
      email,
      password: TEST_PASSWORD,
    },
  });

  expect(loginRes.statusCode).toBe(200);

  const accessToken = (loginRes.json() as { accessToken: string }).accessToken;

  return { id: userId, email, accessToken };
}

function authHeader(user: TestUser): Record<string, string> {
  return {
    authorization: `Bearer ${user.accessToken}`,
  };
}

async function createBusiness(
  owner: TestUser,
  name: string,
): Promise<TestBusiness> {
  const res = await app.inject({
    method: 'POST',
    url: '/businesses',
    headers: authHeader(owner),
    payload: {
      name,
      timezone: 'UTC',
    },
  });

  expect(res.statusCode).toBe(201);

  return (res.json() as { data: TestBusiness }).data;
}

async function createLocation(
  owner: TestUser,
  businessId: string,
  name: string,
): Promise<TestLocation> {
  const res = await app.inject({
    method: 'POST',
    url: `/businesses/${businessId}/locations`,
    headers: authHeader(owner),
    payload: { name },
  });

  expect(res.statusCode).toBe(201);

  return (res.json() as { data: TestLocation }).data;
}

async function createService(
  owner: TestUser,
  businessId: string,
  locationId: string,
  name: string,
  durationMinutes: number,
): Promise<TestService> {
  const res = await app.inject({
    method: 'POST',
    url: `/businesses/${businessId}/locations/${locationId}/services`,
    headers: authHeader(owner),
    payload: {
      name,
      durationMinutes,
      priceCents: 10000,
    },
  });

  expect(res.statusCode).toBe(201);

  return (res.json() as { data: TestService }).data;
}

async function createResource(
  owner: TestUser,
  businessId: string,
  locationId: string,
  name: string,
): Promise<TestResource> {
  const res = await app.inject({
    method: 'POST',
    url: `/businesses/${businessId}/locations/${locationId}/resources`,
    headers: authHeader(owner),
    payload: { name },
  });

  expect(res.statusCode).toBe(201);

  return (res.json() as { data: TestResource }).data;
}

async function seedMonToFri(
  resourceId: string,
  openStart = '09:00',
  openEnd = '17:00',
): Promise<void> {
  for (const weekday of [1, 2, 3, 4, 5]) {
    await prisma.availabilityRule.create({
      data: {
        resourceId,
        weekday,
        type: 'OPEN',
        startTime: openStart,
        endTime: openEnd,
      },
    });
  }
}

function fetchAvailability(
  businessId: string,
  locationId: string,
  resourceId: string,
  serviceId: string,
  date: string,
  user?: TestUser,
): Promise<{ statusCode: number; body: unknown }> {
  return app
    .inject({
      method: 'GET',
      url:
        `/businesses/${businessId}` +
        `/locations/${locationId}` +
        `/resources/${resourceId}` +
        `/services/${serviceId}/availability?date=${date}`,
      ...(user && { headers: authHeader(user) }),
    })
    .then((res) => ({
      statusCode: res.statusCode,
      body: res.json(),
    }));
}

async function createBooking(
  overrides: Partial<BookingPayload> = {},
  user: TestUser | null = customerA,
): Promise<{ statusCode: number; body: unknown }> {
  const payload: BookingPayload = {
    businessId: businessA.id,
    locationId: locationA.id,
    resourceId: resourceA.id,
    serviceId: serviceA.id,
    startAt: BOOKING_START,
    ...overrides,
  };

  const res = await app.inject({
    method: 'POST',
    url: '/bookings',
    ...(user && { headers: authHeader(user) }),
    payload,
  });

  return {
    statusCode: res.statusCode,
    body: res.json(),
  };
}

async function clearResourceCache(resourceId: string): Promise<void> {
  await availabilityCache.invalidateForResource(resourceId);
}

async function clearAvailabilityCaches(): Promise<void> {
  await Promise.all([
    clearResourceCache(resourceA.id),
    clearResourceCache(resourceB.id),
  ]);
}

async function warmAvailabilityCache(): Promise<void> {
  const first = await fetchAvailability(
    businessA.id,
    locationA.id,
    resourceA.id,
    serviceA.id,
    MONDAY,
    adminA,
  );

  expect(first.statusCode).toBe(200);

  const firstData = (
    first.body as {
      data: {
        cached: boolean;
        slots: unknown[];
      };
    }
  ).data;

  expect(firstData.cached).toBe(false);
  expect(firstData.slots.length).toBeGreaterThan(0);

  const second = await fetchAvailability(
    businessA.id,
    locationA.id,
    resourceA.id,
    serviceA.id,
    MONDAY,
    adminA,
  );

  expect(second.statusCode).toBe(200);

  const secondData = (
    second.body as {
      data: {
        cached: boolean;
        slots: unknown[];
      };
    }
  ).data;

  expect(secondData.cached).toBe(true);
}

function expectNoCatalogIdentifiers(body: unknown): void {
  const serialized = JSON.stringify(body) ?? '';

  const identifiers = [
    businessA.id,
    businessB.id,
    locationA.id,
    locationB.id,
    serviceA.id,
    serviceB.id,
    resourceA.id,
    resourceB.id,
  ];

  for (const identifier of identifiers) {
    expect(serialized).not.toContain(identifier);
  }
}

async function restoreBookableContext(): Promise<void> {
  await prisma.business.updateMany({
    where: {
      id: {
        in: [businessA.id, businessB.id],
      },
    },
    data: {
      status: 'ACTIVE',
    },
  });

  await prisma.location.updateMany({
    where: {
      id: {
        in: [locationA.id, locationB.id],
      },
    },
    data: {
      isActive: true,
    },
  });

  await prisma.resource.updateMany({
    where: {
      id: {
        in: [resourceA.id, resourceB.id],
      },
    },
    data: {
      isActive: true,
    },
  });

  await prisma.service.updateMany({
    where: {
      id: {
        in: [serviceA.id, serviceB.id],
      },
    },
    data: {
      isActive: true,
    },
  });

  await prisma.serviceResource.upsert({
    where: {
      serviceId_resourceId: {
        serviceId: serviceA.id,
        resourceId: resourceA.id,
      },
    },
    update: {},
    create: {
      serviceId: serviceA.id,
      resourceId: resourceA.id,
    },
  });

  await prisma.serviceResource.upsert({
    where: {
      serviceId_resourceId: {
        serviceId: serviceB.id,
        resourceId: resourceB.id,
      },
    },
    update: {},
    create: {
      serviceId: serviceB.id,
      resourceId: resourceB.id,
    },
  });

  await clearAvailabilityCaches();
}

async function clearBookingFixtures(): Promise<void> {
  const businessIds = [businessA.id, businessB.id];

  await prisma.auditEvent.deleteMany({
    where: {
      booking: {
        businessId: {
          in: businessIds,
        },
      },
    },
  });

  await prisma.booking.deleteMany({
    where: {
      businessId: {
        in: businessIds,
      },
    },
  });
}

async function expectInactiveContextRejected(
  deactivate: () => Promise<unknown>,
): Promise<void> {
  await warmAvailabilityCache();

  await deactivate();

  // The Redis entry still exists. The context check must run first.
  const availability = await fetchAvailability(
    businessA.id,
    locationA.id,
    resourceA.id,
    serviceA.id,
    MONDAY,
    adminA,
  );

  const booking = await createBooking();

  expect(availability.statusCode).toBe(404);
  expect(booking.statusCode).toBe(404);

  expectNoCatalogIdentifiers(availability.body);
  expectNoCatalogIdentifiers(booking.body);
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();

  const stamp = Date.now();

  adminA = await registerAndLogin(`av-a-${stamp}@test.local`, 'admin');
  adminB = await registerAndLogin(`av-b-${stamp}@test.local`, 'admin');

  customerA = await registerAndLogin(
    `av-customer-${stamp}@test.local`,
    'customer',
  );

  businessA = await createBusiness(adminA, `AV A ${stamp}`);
  businessB = await createBusiness(adminB, `AV B ${stamp}`);

  locationA = await createLocation(adminA, businessA.id, 'A-Main');
  locationB = await createLocation(adminB, businessB.id, 'B-Main');

  serviceA = await createService(
    adminA,
    businessA.id,
    locationA.id,
    'A-Svc',
    30,
  );

  serviceB = await createService(
    adminB,
    businessB.id,
    locationB.id,
    'B-Svc',
    30,
  );

  resourceA = await createResource(
    adminA,
    businessA.id,
    locationA.id,
    'A-Res',
  );

  resourceB = await createResource(
    adminB,
    businessB.id,
    locationB.id,
    'B-Res',
  );

  // Required assignments for the bookable context.
  await prisma.serviceResource.createMany({
    data: [
      {
        serviceId: serviceA.id,
        resourceId: resourceA.id,
      },
      {
        serviceId: serviceB.id,
        resourceId: resourceB.id,
      },
    ],
  });

  await seedMonToFri(resourceA.id);
  await seedMonToFri(resourceB.id);

  await clearAvailabilityCaches();
});

beforeEach(async () => {
  await clearBookingFixtures();
  await restoreBookableContext();
});

afterEach(async () => {
  await clearBookingFixtures();
  await restoreBookableContext();
});

afterAll(async () => {
  await clearAvailabilityCaches();
  await clearBookingFixtures();

  const businessIds = [businessA.id, businessB.id];
  const resourceIds = [resourceA.id, resourceB.id];

  await prisma.availabilityException.deleteMany({
    where: {
      resourceId: {
        in: resourceIds,
      },
    },
  });

  await prisma.availabilityRule.deleteMany({
    where: {
      resourceId: {
        in: resourceIds,
      },
    },
  });

  await prisma.serviceResource.deleteMany({
    where: {
      service: {
        location: {
          businessId: {
            in: businessIds,
          },
        },
      },
    },
  });

  await prisma.service.deleteMany({
    where: {
      location: {
        businessId: {
          in: businessIds,
        },
      },
    },
  });

  await prisma.resource.deleteMany({
    where: {
      location: {
        businessId: {
          in: businessIds,
        },
      },
    },
  });

  await prisma.location.deleteMany({
    where: {
      businessId: {
        in: businessIds,
      },
    },
  });

  await prisma.business.deleteMany({
    where: {
      id: {
        in: businessIds,
      },
    },
  });

  const userIds = [adminA.id, adminB.id, customerA.id];

  await prisma.refreshToken.deleteMany({
    where: {
      userId: {
        in: userIds,
      },
    },
  });

  await prisma.user.deleteMany({
    where: {
      id: {
        in: userIds,
      },
    },
  });

  await app.close();
  await prisma.$disconnect();
});

describe('Availability — GET', () => {
  it('returns slots for a Monday with 09:00–17:00 (30-min service, 15-min granularity)', async () => {
    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      MONDAY,
      adminA,
    );

    expect(res.statusCode).toBe(200);

    const data = (
      res.body as {
        data: {
          slots: { startAt: string }[];
          timezone: string;
        };
      }
    ).data;

    expect(data.timezone).toBe('UTC');
    expect(data.slots).toHaveLength(31);
    expect(data.slots[0]!.startAt).toBe('2027-10-04T09:00:00.000Z');
    expect(data.slots[data.slots.length - 1]!.startAt).toBe(
      '2027-10-04T16:30:00.000Z',
    );
  });

  it('returns zero slots on a day with no recurring rules', async () => {
    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      SATURDAY,
      adminA,
    );

    expect(res.statusCode).toBe(200);

    const data = (
      res.body as {
        data: {
          slots: unknown[];
        };
      }
    ).data;

    expect(data.slots).toEqual([]);
  });

  it('CLOSED exception returns zero slots', async () => {
    await prisma.availabilityException.create({
      data: {
        resourceId: resourceA.id,
        date: new Date('2027-10-05T00:00:00Z'),
        type: 'CLOSED',
        reason: 'Public holiday',
      },
    });

    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      '2027-10-05',
      adminA,
    );

    expect(res.statusCode).toBe(200);

    const data = (
      res.body as {
        data: {
          slots: unknown[];
        };
      }
    ).data;

    expect(data.slots).toEqual([]);

    await prisma.availabilityException.deleteMany({
      where: {
        resourceId: resourceA.id,
        date: new Date('2027-10-05T00:00:00Z'),
      },
    });
  });

  it('CUSTOM_HOURS replaces recurring windows', async () => {
    await prisma.availabilityException.create({
      data: {
        resourceId: resourceA.id,
        date: new Date('2027-10-06T00:00:00Z'),
        type: 'CUSTOM_HOURS',
        startTime: '14:00',
        endTime: '16:00',
      },
    });

    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      '2027-10-06',
      adminA,
    );

    expect(res.statusCode).toBe(200);

    const slots = (
      res.body as {
        data: {
          slots: { startAt: string }[];
        };
      }
    ).data.slots;

    expect(slots[0]!.startAt).toBe('2027-10-06T14:00:00.000Z');
    expect(slots[slots.length - 1]!.startAt).toBe(
      '2027-10-06T15:30:00.000Z',
    );

    await prisma.availabilityException.deleteMany({
      where: {
        resourceId: resourceA.id,
        date: new Date('2027-10-06T00:00:00Z'),
      },
    });
  });

  it('BREAK exception subtracts the interval', async () => {
    await prisma.availabilityException.create({
      data: {
        resourceId: resourceA.id,
        date: new Date('2027-10-07T00:00:00Z'),
        type: 'BREAK',
        startTime: '12:00',
        endTime: '13:00',
      },
    });

    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      '2027-10-07',
      adminA,
    );

    expect(res.statusCode).toBe(200);

    const starts = (
      res.body as {
        data: {
          slots: { startAt: string }[];
        };
      }
    ).data.slots.map((s) => s.startAt);

    expect(starts).not.toContain('2027-10-07T11:45:00.000Z');
    expect(starts).not.toContain('2027-10-07T12:00:00.000Z');
    expect(starts).not.toContain('2027-10-07T12:30:00.000Z');
    expect(starts).toContain('2027-10-07T13:00:00.000Z');

    await prisma.availabilityException.deleteMany({
      where: {
        resourceId: resourceA.id,
        date: new Date('2027-10-07T00:00:00Z'),
      },
    });
  });

  it('rejects an invalid date format (400)', async () => {
    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      'not-a-date',
      adminA,
    );

    expect(res.statusCode).toBe(400);
  });

  it('rejects an unknown resource (404)', async () => {
    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      '00000000-0000-0000-0000-000000000000',
      serviceA.id,
      MONDAY,
      adminA,
    );

    expect(res.statusCode).toBe(404);
  });

  it('rejects cross-business resource access (404)', async () => {
    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceB.id,
      serviceA.id,
      MONDAY,
      adminA,
    );

    expect(res.statusCode).toBe(404);
  });

  it('allows public access without authentication', async () => {
    const res = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      MONDAY,
    );

    expect(res.statusCode).toBe(200);
  });
});

describe('Availability — bookable context validity', () => {
  it('Business SUSPENDED returns 404 for GET and POST, even with warm cache', async () => {
    await expectInactiveContextRejected(async () => {
      return prisma.business.update({
        where: { id: businessA.id },
        data: { status: 'SUSPENDED' },
      });
    });
  });

  it('Location inactive returns 404 for GET and POST, even with warm cache', async () => {
    await expectInactiveContextRejected(async () => {
      return prisma.location.update({
        where: { id: locationA.id },
        data: { isActive: false },
      });
    });
  });

  it('Resource inactive returns 404 for GET and POST, even with warm cache', async () => {
    await expectInactiveContextRejected(async () => {
      return prisma.resource.update({
        where: { id: resourceA.id },
        data: { isActive: false },
      });
    });
  });

  it('Service inactive returns 404 for GET and POST, even with warm cache', async () => {
    await expectInactiveContextRejected(async () => {
      return prisma.service.update({
        where: { id: serviceA.id },
        data: { isActive: false },
      });
    });
  });

  it('Missing ServiceResource assignment returns 404 for GET and POST, even with warm cache', async () => {
    await expectInactiveContextRejected(async () => {
      return prisma.serviceResource.delete({
        where: {
          serviceId_resourceId: {
            serviceId: serviceA.id,
            resourceId: resourceA.id,
          },
        },
      });
    });
  });

  it('all ACTIVE entities with an assignment return availability and allow booking', async () => {
    const availability = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      MONDAY,
      adminA,
    );

    expect(availability.statusCode).toBe(200);

    const data = (
      availability.body as {
        data: {
          slots: { startAt: string }[];
        };
      }
    ).data;

    expect(data.slots.length).toBeGreaterThan(0);

    const booking = await createBooking();

    expect(booking.statusCode).toBe(201);
  });
});

describe('Availability — tenant isolation and security', () => {
  it('rejects a service belonging to another tenant for GET and POST', async () => {
    const availability = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceB.id,
      MONDAY,
      adminA,
    );

    const booking = await createBooking({
      serviceId: serviceB.id,
    });

    expect(availability.statusCode).toBe(404);
    expect(booking.statusCode).toBe(404);

    expectNoCatalogIdentifiers(availability.body);
    expectNoCatalogIdentifiers(booking.body);
  });

  it('rejects a location belonging to another tenant for GET and POST', async () => {
    const availability = await fetchAvailability(
      businessA.id,
      locationB.id,
      resourceB.id,
      serviceB.id,
      MONDAY,
      adminA,
    );

    const booking = await createBooking({
      locationId: locationB.id,
      resourceId: resourceB.id,
      serviceId: serviceB.id,
    });

    expect(availability.statusCode).toBe(404);
    expect(booking.statusCode).toBe(404);

    expectNoCatalogIdentifiers(availability.body);
    expectNoCatalogIdentifiers(booking.body);
  });

  it('rejects a resource belonging to another location for GET and POST', async () => {
    const availability = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceB.id,
      serviceA.id,
      MONDAY,
      adminA,
    );

    const booking = await createBooking({
      resourceId: resourceB.id,
    });

    expect(availability.statusCode).toBe(404);
    expect(booking.statusCode).toBe(404);

    expectNoCatalogIdentifiers(availability.body);
    expectNoCatalogIdentifiers(booking.body);
  });

  it('does not disclose catalog identifiers in unknown-resource errors', async () => {
    const unknownResourceId =
      '00000000-0000-0000-0000-000000000000';

    const availability = await fetchAvailability(
      businessA.id,
      locationA.id,
      unknownResourceId,
      serviceA.id,
      MONDAY,
      adminA,
    );

    const booking = await createBooking({
      resourceId: unknownResourceId,
    });

    expect(availability.statusCode).toBe(404);
    expect(booking.statusCode).toBe(404);

    expectNoCatalogIdentifiers(availability.body);
    expectNoCatalogIdentifiers(booking.body);

    expect(JSON.stringify(availability.body) ?? '').not.toContain(
      unknownResourceId,
    );

    expect(JSON.stringify(booking.body) ?? '').not.toContain(
      unknownResourceId,
    );
  });

  it('requires authentication for POST /bookings', async () => {
    const booking = await createBooking({}, null);

    expect(booking.statusCode).toBe(401);
  });

  it('allows public GET access only to a valid matching context', async () => {
    const valid = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceA.id,
      serviceA.id,
      MONDAY,
    );

    const invalid = await fetchAvailability(
      businessA.id,
      locationA.id,
      resourceB.id,
      serviceA.id,
      MONDAY,
    );

    expect(valid.statusCode).toBe(200);
    expect(invalid.statusCode).toBe(404);
  });
});

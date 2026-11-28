import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  BookingNotFoundError,
  BookingNotYetExpiredError,
  CancellationWindowPassedError,
  ForbiddenRoleError,
  InvalidStateTransitionError,
  SYSTEM_ACTOR_ID,
  TransitionBookingUseCase,
  type Booking,
  type TransactionContext,
  type UnitOfWorkPort,
} from '../src/index.js';

import type { PolicyBusinessView } from '../src/application/ports/business-repository.port.js';

type BookingUpdatePatch = Parameters<
  TransactionContext['bookings']['updateStatus']
>[1];

type BookingUpdateResult = Awaited<
  ReturnType<TransactionContext['bookings']['updateStatus']>
>;

type AuditRecordInput = Parameters<
  TransactionContext['audit']['record']
>[0];

interface HarnessOptions {
  bookings?: Booking[];
  businesses?: PolicyBusinessView[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const DEFAULT_OWNER_ID = 'admin-owner-1';
const DEFAULT_BUSINESS_ID = 'business-1';

function makeBooking(
  overrides: Partial<Booking> = {},
): Booking {
  const startAt =
    overrides.startAt ??
    new Date(Date.now() + DAY);

  const endAt =
    overrides.endAt ??
    new Date(startAt.getTime() + 30 * MINUTE);

  return {
    id: 'booking-1',
    businessId: DEFAULT_BUSINESS_ID,
    resourceId: 'resource-1',
    customerId: 'customer-1',
    status: 'pending',
    startAt,
    endAt,
    bufferMinutes: 0,
    cancelledAt: null,
    cancellationReason: null,
    pendingExpiresAt: null,
    ...overrides,
  };
}

function makeBusiness(
  overrides: Partial<PolicyBusinessView> = {},
): PolicyBusinessView {
  return {
    id: DEFAULT_BUSINESS_ID,
    ownerId: DEFAULT_OWNER_ID,
    cancellationWindowMinutes: 60,
    ...overrides,
  };
}

function makeHarness(
  options: HarnessOptions = {},
) {
  const initialBookings =
    options.bookings ?? [makeBooking()];

  const initialBusinesses =
    options.businesses ?? [makeBusiness()];

  const bookingStore = new Map<string, Booking>(
    initialBookings.map((booking) => [
      booking.id,
      { ...booking },
    ]),
  );

  const businessStore = new Map<string, PolicyBusinessView>(
    initialBusinesses.map((business) => [
      business.id,
      { ...business },
    ]),
  );

  const auditEvents: AuditRecordInput[] = [];

  const findBookingById = vi.fn(
    async (id: string): Promise<Booking | null> => {
      const booking = bookingStore.get(id);

      return booking
        ? { ...booking }
        : null;
    },
  );

  const updateBookingStatus = vi.fn(
    async (
      id: string,
      patch: BookingUpdatePatch,
    ): Promise<BookingUpdateResult> => {
      const current = bookingStore.get(id);

      if (
        !current ||
        current.status !== patch.expectedStatus
      ) {
        return null;
      }

      const updated: Booking = {
        ...current,
        status: patch.status,
        ...(patch.status === 'cancelled'
          ? {
              cancelledAt:
                patch.cancelledAt ?? new Date(),
              cancellationReason:
                patch.cancellationReason ?? null,
            }
          : {}),
      };

      bookingStore.set(id, updated);

      return { ...updated };
    },
  );

  const findBusinessById = vi.fn(
    async (
      id: string,
    ): Promise<PolicyBusinessView | null> => {
      const business = businessStore.get(id);

      return business
        ? { ...business }
        : null;
    },
  );

  const recordAudit = vi.fn(
    async (event: AuditRecordInput): Promise<void> => {
      auditEvents.push(event);
    },
  );

  const lockResource = vi.fn(
    async (_resourceId: string): Promise<void> => {},
  );

  const context: TransactionContext = {
    bookings: {
      findById: findBookingById,
      updateStatus: updateBookingStatus,
    },
    businesses: {
      findById: findBusinessById,
    },
    audit: {
      record: recordAudit,
    },
    lockResource,
  };

  const uow: UnitOfWorkPort = {
    run: async <T>(
      fn: (tx: TransactionContext) => Promise<T>,
    ): Promise<T> => fn(context),
  };

  const useCase = new TransitionBookingUseCase(uow);

  return {
    useCase,
    context,
    bookingStore,
    businessStore,
    auditEvents,
    findBookingById,
    updateBookingStatus,
    findBusinessById,
    recordAudit,
    lockResource,

    getBooking(id: string): Booking | null {
      const booking = bookingStore.get(id);

      return booking
        ? { ...booking }
        : null;
    },
  };
}

// ==================================================
// B04 — ADMIN BUSINESS OWNERSHIP
// ==================================================

describe('TransitionBookingUseCase — B04 admin ownership', () => {
  it.each([
    'confirmed',
    'cancelled',
    'completed',
    'no_show',
  ] as const)(
    'rejects another business admin when target status is %s',
    async (to) => {
      const harness = makeHarness();

      await expect(
        harness.useCase.execute({
          bookingId: 'booking-1',
          actor: {
            userId: 'attacker-admin-id',
            role: 'admin',
          },
          to,
        }),
      ).rejects.toBeInstanceOf(BookingNotFoundError);

      expect(
        harness.getBooking('booking-1')?.status,
      ).toBe('pending');

      expect(harness.auditEvents).toHaveLength(0);

      expect(
        harness.findBusinessById,
      ).toHaveBeenCalledWith(DEFAULT_BUSINESS_ID);
    },
  );

  it('allows the actual business owner to confirm a booking', async () => {
    const harness = makeHarness();

    const result = await harness.useCase.execute({
      bookingId: 'booking-1',
      actor: {
        userId: DEFAULT_OWNER_ID,
        role: 'admin',
      },
      to: 'confirmed',
    });

    expect(result.booking).toMatchObject({
      id: 'booking-1',
      status: 'confirmed',
    });

    expect(
      harness.getBooking('booking-1')?.status,
    ).toBe('confirmed');

    expect(harness.auditEvents).toHaveLength(1);
  });

  it('rejects an admin when the business does not exist', async () => {
    const harness = makeHarness({
      businesses: [],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: DEFAULT_OWNER_ID,
          role: 'admin',
        },
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('rejects when the business repository returns a different business', async () => {
    const harness = makeHarness({
      businesses: [
        makeBusiness({
          id: 'another-business',
          ownerId: DEFAULT_OWNER_ID,
        }),
      ],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: DEFAULT_OWNER_ID,
          role: 'admin',
        },
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('does not trust a forged businessId supplied by the caller', async () => {
    const harness = makeHarness();

    const forgedInput = {
      bookingId: 'booking-1',
      actor: {
        userId: 'attacker-admin-id',
        role: 'admin' as const,
      },
      to: 'confirmed' as const,
      businessId: 'attacker-controlled-business',
    };

    await expect(
      harness.useCase.execute(forgedInput),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(
      harness.findBusinessById,
    ).toHaveBeenCalledWith(DEFAULT_BUSINESS_ID);

    expect(
      harness.findBusinessById,
    ).not.toHaveBeenCalledWith(
      'attacker-controlled-business',
    );
  });

  it('does not allow an owner to bypass invalid state transitions', async () => {
    const harness = makeHarness({
      bookings: [
        makeBooking({
          status: 'cancelled',
        }),
      ],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: DEFAULT_OWNER_ID,
          role: 'admin',
        },
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(InvalidStateTransitionError);

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('does not perform ownership lookup when booking does not exist', async () => {
    const harness = makeHarness({
      bookings: [],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'missing-booking',
        actor: {
          userId: DEFAULT_OWNER_ID,
          role: 'admin',
        },
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(
      harness.findBusinessById,
    ).not.toHaveBeenCalled();
  });

  it('checks ownership after acquiring the resource lock and reloading the booking', async () => {
    const harness = makeHarness();

    await harness.useCase.execute({
      bookingId: 'booking-1',
      actor: {
        userId: DEFAULT_OWNER_ID,
        role: 'admin',
      },
      to: 'confirmed',
    });

    expect(
      harness.lockResource,
    ).toHaveBeenCalledWith('resource-1');

    expect(
      harness.findBookingById,
    ).toHaveBeenCalledTimes(2);

    expect(
      harness.findBusinessById,
    ).toHaveBeenCalledTimes(1);
  });

  it('does not write an audit event when authorization fails', async () => {
    const harness = makeHarness();

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: 'other-admin',
          role: 'admin',
        },
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(
      harness.recordAudit,
    ).not.toHaveBeenCalled();

    expect(harness.auditEvents).toHaveLength(0);
  });
});

// ==================================================
// B04 — MULTI-TENANT ISOLATION
// ==================================================

describe('TransitionBookingUseCase — B04 multi-tenant isolation', () => {
  it('isolates 100 businesses from admins belonging to other businesses', async () => {
    const totalBusinesses = 100;

    const bookings = Array.from(
      { length: totalBusinesses },
      (_, index) =>
        makeBooking({
          id: `booking-${index}`,
          businessId: `business-${index}`,
          resourceId: `resource-${index}`,
          customerId: `customer-${index}`,
        }),
    );

    const businesses = bookings.map(
      (booking, index) =>
        makeBusiness({
          id: booking.businessId,
          ownerId: `owner-${index}`,
        }),
    );

    const harness = makeHarness({
      bookings,
      businesses,
    });

    const operations: Array<{
      type: 'owner' | 'foreign-admin';
      promise: Promise<unknown>;
    }> = [];

    for (
      let index = 0;
      index < totalBusinesses;
      index += 1
    ) {
      const bookingId = `booking-${index}`;
      const ownerId = `owner-${index}`;

      const foreignOwnerId =
        `owner-${(index + 1) % totalBusinesses}`;

      operations.push({
        type: 'owner',
        promise: harness.useCase.execute({
          bookingId,
          actor: {
            userId: ownerId,
            role: 'admin',
          },
          to: 'confirmed',
        }),
      });

      operations.push({
        type: 'foreign-admin',
        promise: harness.useCase.execute({
          bookingId,
          actor: {
            userId: foreignOwnerId,
            role: 'admin',
          },
          to: 'confirmed',
        }),
      });
    }

    const results = await Promise.allSettled(
      operations.map((operation) => operation.promise),
    );

    const ownerResults = results.filter(
      (_, index) => operations[index]!.type === 'owner',
    );

    const foreignAdminResults = results.filter(
      (_, index) =>
        operations[index]!.type === 'foreign-admin',
    );

    expect(
      ownerResults.filter(
        (result) => result.status === 'fulfilled',
      ),
    ).toHaveLength(totalBusinesses);

    expect(
      foreignAdminResults.filter(
        (result) =>
          result.status === 'rejected' &&
          result.reason instanceof BookingNotFoundError,
      ),
    ).toHaveLength(totalBusinesses);

    for (
      let index = 0;
      index < totalBusinesses;
      index += 1
    ) {
      expect(
        harness.getBooking(`booking-${index}`)?.status,
      ).toBe('confirmed');
    }

    expect(harness.auditEvents).toHaveLength(totalBusinesses);
  });

  it('rejects 50 simultaneous requests attempting the same booking transition', async () => {
    const harness = makeHarness();

    const totalAttempts = 50;

    const attempts = Array.from(
      { length: totalAttempts },
      () =>
        harness.useCase.execute({
          bookingId: 'booking-1',
          actor: {
            userId: DEFAULT_OWNER_ID,
            role: 'admin',
          },
          to: 'confirmed',
        }),
    );

    const results = await Promise.allSettled(attempts);

    const successful = results.filter(
      (result) => result.status === 'fulfilled',
    );

    const rejected = results.filter(
      (result) => result.status === 'rejected',
    );

    expect(successful).toHaveLength(1);
    expect(rejected).toHaveLength(totalAttempts - 1);

    for (const result of rejected) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(
          InvalidStateTransitionError,
        );
      }
    }

    expect(
      harness.getBooking('booking-1')?.status,
    ).toBe('confirmed');

    expect(harness.auditEvents).toHaveLength(1);
  });
});

// ==================================================
// CUSTOMER AUTHORIZATION
// ==================================================

describe('TransitionBookingUseCase — customer authorization', () => {
  it('allows a customer to cancel their own booking within the cancellation window', async () => {
    const harness = makeHarness();

    const result = await harness.useCase.execute({
      bookingId: 'booking-1',
      actor: {
        userId: 'customer-1',
        role: 'customer',
      },
      to: 'cancelled',
      cancellationReason: 'CUSTOMER_REQUEST',
    });

    expect(result.booking).toMatchObject({
      id: 'booking-1',
      status: 'cancelled',
      cancellationReason: 'CUSTOMER_REQUEST',
    });

    expect(
      harness.getBooking('booking-1')?.status,
    ).toBe('cancelled');

    expect(
      harness.findBusinessById,
    ).toHaveBeenCalledWith(DEFAULT_BUSINESS_ID);

    expect(harness.auditEvents).toHaveLength(1);
  });

  it('rejects a customer attempting to access another customer booking', async () => {
    const harness = makeHarness();

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: 'another-customer',
          role: 'customer',
        },
        to: 'cancelled',
      }),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(
      harness.findBusinessById,
    ).not.toHaveBeenCalled();

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('returns 404 when a non-owner customer attempts to confirm another customer booking', async () => {
    const harness = makeHarness();

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: 'another-customer',
          role: 'customer',
        },
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(
      harness.findBusinessById,
    ).not.toHaveBeenCalled();

    expect(
      harness.getBooking('booking-1')?.status,
    ).toBe('pending');

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('rejects customer cancellation when the business no longer exists', async () => {
    const harness = makeHarness({
      businesses: [],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: 'customer-1',
          role: 'customer',
        },
        to: 'cancelled',
      }),
    ).rejects.toBeInstanceOf(BookingNotFoundError);

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('rejects customer cancellation outside the allowed cancellation window', async () => {
    const startAt = new Date(
      Date.now() + 30 * MINUTE,
    );

    const harness = makeHarness({
      bookings: [
        makeBooking({
          status: 'confirmed',
          startAt,
          endAt: new Date(
            startAt.getTime() + 30 * MINUTE,
          ),
        }),
      ],
      businesses: [
        makeBusiness({
          cancellationWindowMinutes: 60,
        }),
      ],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: 'customer-1',
          role: 'customer',
        },
        to: 'cancelled',
      }),
    ).rejects.toBeInstanceOf(
      CancellationWindowPassedError,
    );

    expect(
      harness.getBooking('booking-1')?.status,
    ).toBe('confirmed');

    expect(harness.auditEvents).toHaveLength(0);
  });

  it.each([
    {
      from: 'pending',
      to: 'confirmed',
    },
    {
      from: 'confirmed',
      to: 'completed',
    },
    {
      from: 'confirmed',
      to: 'no_show',
    },
  ] as const)(
    'rejects customer transition from $from to $to',
    async ({ from, to }) => {
      const harness = makeHarness({
        bookings: [
          makeBooking({
            status: from,
          }),
        ],
      });

      await expect(
        harness.useCase.execute({
          bookingId: 'booking-1',
          actor: {
            userId: 'customer-1',
            role: 'customer',
          },
          to,
        }),
      ).rejects.toBeInstanceOf(ForbiddenRoleError);

      expect(
        harness.findBusinessById,
      ).not.toHaveBeenCalled();

      expect(
        harness.getBooking('booking-1')?.status,
      ).toBe(from);

      expect(harness.auditEvents).toHaveLength(0);
    },
  );
});

// ==================================================
// INVALID ACTOR
// ==================================================

describe('TransitionBookingUseCase — invalid actor', () => {
  it('rejects an unknown actor role', async () => {
    const harness = makeHarness();

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: 'unknown-user',
          role: 'superadmin',
        } as never,
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(ForbiddenRoleError);

    expect(harness.auditEvents).toHaveLength(0);
  });
});

// ==================================================
// SYSTEM ACTOR AUTHORIZATION
// ==================================================

describe('TransitionBookingUseCase — system actor authorization', () => {
  it('rejects a system actor with an incorrect user ID', async () => {
    const harness = makeHarness({
      bookings: [
        makeBooking({
          pendingExpiresAt: new Date(
            Date.now() - MINUTE,
          ),
        }),
      ],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: 'fake-system-id',
          role: 'system',
        },
        to: 'cancelled',
        cancellationReason: 'EXPIRATION_TIMEOUT',
      }),
    ).rejects.toBeInstanceOf(ForbiddenRoleError);

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('rejects a system actor attempting to confirm a booking', async () => {
    const harness = makeHarness();

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: SYSTEM_ACTOR_ID,
          role: 'system',
        },
        to: 'confirmed',
      }),
    ).rejects.toBeInstanceOf(ForbiddenRoleError);

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('rejects system cancellation when the booking is not pending', async () => {
    const harness = makeHarness({
      bookings: [
        makeBooking({
          status: 'confirmed',
          pendingExpiresAt: new Date(
            Date.now() - MINUTE,
          ),
        }),
      ],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: SYSTEM_ACTOR_ID,
          role: 'system',
        },
        to: 'cancelled',
        cancellationReason: 'EXPIRATION_TIMEOUT',
      }),
    ).rejects.toBeInstanceOf(ForbiddenRoleError);
  });

  it('rejects system expiration before pendingExpiresAt', async () => {
    const harness = makeHarness({
      bookings: [
        makeBooking({
          pendingExpiresAt: new Date(
            Date.now() + MINUTE,
          ),
        }),
      ],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: SYSTEM_ACTOR_ID,
          role: 'system',
        },
        to: 'cancelled',
        cancellationReason: 'EXPIRATION_TIMEOUT',
      }),
    ).rejects.toBeInstanceOf(BookingNotYetExpiredError);

    expect(harness.auditEvents).toHaveLength(0);
  });

  it('rejects system expiration when pendingExpiresAt is null', async () => {
    const harness = makeHarness({
      bookings: [
        makeBooking({
          pendingExpiresAt: null,
        }),
      ],
    });

    await expect(
      harness.useCase.execute({
        bookingId: 'booking-1',
        actor: {
          userId: SYSTEM_ACTOR_ID,
          role: 'system',
        },
        to: 'cancelled',
        cancellationReason: 'EXPIRATION_TIMEOUT',
      }),
    ).rejects.toBeInstanceOf(BookingNotYetExpiredError);
  });

  it('allows system expiration at or after pendingExpiresAt', async () => {
    const harness = makeHarness({
      bookings: [
        makeBooking({
          pendingExpiresAt: new Date(
            Date.now() - MINUTE,
          ),
        }),
      ],
    });

    const result = await harness.useCase.execute({
      bookingId: 'booking-1',
      actor: {
        userId: SYSTEM_ACTOR_ID,
        role: 'system',
      },
      to: 'cancelled',
      cancellationReason: 'EXPIRATION_TIMEOUT',
    });

    expect(result.booking).toMatchObject({
      id: 'booking-1',
      status: 'cancelled',
      cancellationReason: 'EXPIRATION_TIMEOUT',
    });

    expect(harness.auditEvents).toHaveLength(1);
  });

  it('does not perform business ownership lookup for system expiration', async () => {
    const harness = makeHarness({
      bookings: [
        makeBooking({
          pendingExpiresAt: new Date(
            Date.now() - MINUTE,
          ),
        }),
      ],
    });

    await harness.useCase.execute({
      bookingId: 'booking-1',
      actor: {
        userId: SYSTEM_ACTOR_ID,
        role: 'system',
      },
      to: 'cancelled',
      cancellationReason: 'EXPIRATION_TIMEOUT',
    });

    expect(
      harness.findBusinessById,
    ).not.toHaveBeenCalled();
  });
});
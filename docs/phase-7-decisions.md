# Phase 7 — Decisions: Core Reliability & Release Blockers (B01, B02, B03, D01)

## ADR-7.1: Active bookings must gate availability at the query level (B01)

**Decision:** `AvailabilityRepository.loadActiveBookings` performs a real
PostgreSQL query and intersects each booking's protected interval
`[startAt, endAt + bufferMinutes)` against the requested range for all active
statuses (`pending`, `confirmed`, `no_show`).

**Rationale:** Relying on the exclusion constraint alone produces a poor
UX — the slot appears available until the very last moment, causing unexpected 409
rejections for customers.

**Status:** Implemented & Verified.

---

## ADR-7.2: Local-day bounds are the source of truth (D01)

**Decision:** Day bounds are computed via `localDayBounds(date, timezone)`
in both read and write paths (`GetAvailabilityUseCase` and `CreateBookingUseCase`).
The temporary 24h lookaround workaround in the repository has been completely removed.

**Rationale:** A UTC-based day range for a non-UTC tenant either misses
early-morning bookings or includes extra ones, depending on the offset.
The workaround masked the bug but wasted DB reads and violated the
intended semantics.

**Status:** Implemented & Verified.

---

## ADR-7.3: `endOf('day')` is banned (D01)

**Decision:** Use `startOf('day').plus({ days: 1 })` (half-open interval
`[start, end)`), never `endOf('day')`.

**Rationale:** `endOf('day')` returns `23:59:59.999`. Half-open intervals
compose correctly and align with PostgreSQL range types (`tsrange`,
`tstzrange`).

**Status:** Implemented (see `localDayBounds`).

---

## ADR-7.4: Unified Bookable Context & Inactive Entity Rejection (B02)

**Decision:** Define a single, authoritative predicate in `AvailabilityRepository.loadCatalogContext`
that strictly validates:
1. `business.status === 'ACTIVE'` (rejects `SUSPENDED` businesses).
2. `location.isActive === true` and location belongs to the target business.
3. `resource.isActive === true` and resource belongs to the target location.
4. `service.isActive === true` and service belongs to the target location.
5. A valid `ServiceResource` assignment exists connecting the service to the resource.

This check is enforced identically in:
- **Public Availability (`GET /availability`):** rejects inactive/suspended contexts with `404 Not Found` (Security by Obscurity — does not leak internal IDs or reason).
- **Booking Creation (`POST /bookings`):** validated upfront before slot computation and revalidated inside the PostgreSQL transaction immediately after acquiring the resource-level advisory lock (`pg_advisory_xact_lock`).

**Rationale:** Prevents any discrepancy between advertised availability and booking acceptance.
If a business is suspended or a staff member/service/branch is deactivated, slots must never be
shown to customers, and concurrent booking attempts must be safely rejected.

**Status:** Implemented & Verified (12 dedicated tests in `apps/api/tests/availability.test.ts`).

---

## ADR-7.5: Cache & Redis Failure Tolerance & Graceful Degradation (B03)

**Decision:**
1. **Decouple Database Commit from Cache Side Effects:**
   - In `apps/api/src/modules/bookings/routes/booking.routes.ts`, `invalidateForResource` and `invalidateForService` are strictly best-effort.
   - Cache invalidation in `AvailabilityCache.invalidateByPattern` is wrapped in `try/catch`. If Redis is unavailable or scan/del fails, the failure is logged as a warning (`logger.warn`) and the route immediately responds with `201 Created` (or `200 OK` for transitions). A committed PostgreSQL transaction is **never** converted into an HTTP 500 error due to cache failure.

2. **Graceful Degradation / Database Fallback in Availability Reads & Writes:**
   - `AvailabilityCache.get()` wraps `redis.get(key)` in `try/catch`. On connection loss, timeout, or invalid JSON, it logs a warning and returns `null`.
   - `GetAvailabilityUseCase` seamlessly falls back to computing slots directly from PostgreSQL.
   - `AvailabilityCache.set()` wraps `redis.set(...)` in `try/catch` so write failures never abort public availability responses.

3. **Fast-Fail Connection Parameters:**
   - In `packages/redis/src/client.ts`, configure Redis client with:
     * `commandTimeout: 1000` (1-second fast-fail timeout).
     * `maxRetriesPerRequest: 1` (do not hang requests waiting on retries).
     * `enableOfflineQueue: false` (fail commands immediately when offline).
     * `retryStrategy: Math.min(times * 200, 2000)` (background reconnect).

4. **Degraded Mode in Readiness Probes:**
   - In `apps/api/src/plugins/health.ts`, `/ready` evaluates PostgreSQL as the sole hard dependency for service readiness.
   - Redis connectivity failure logs a warning (`Redis unavailable - degraded mode`) but does not return 503 if PostgreSQL is healthy.

5. **Background Worker Cache Resilience:**
   - In `apps/worker/src/jobs/pending-booking-expiration.job.ts`, cache invalidation is wrapped in `try/catch` with `console.warn`, allowing database cancellations to proceed uninterrupted even during Redis outages.

6. **PostgreSQL as Sole Source of Truth for Bookings & Idempotency:**
   - `CreateBookingUseCase` validates against PostgreSQL locks and the exclusion constraint; stale Redis cache is never trusted.
   - Idempotency records are persisted in PostgreSQL (`prisma.idempotencyKey`), ensuring duplicate prevention functions reliably during Redis outages.

**Rationale:** Redis is an ephemeral performance optimization, not a persistent store. The core
booking platform must maintain 100% transactional integrity and availability even when the cache tier
experiences temporary outages, network partitions, or latency spikes.

**Status:** Implemented & Verified (28 tests in `availability-cache.test.ts`, 15 in `jobs.test.ts`, and 13 in `health.test.ts`).


---

## ADR-7.6: Revalidate Current User Status and Role on Every Authenticated Request (B05b)

**Decision:**

1. Every authenticated request must first pass JWT verification, including signature, algorithm, issuer, and audience validation.
2. The JWT subject (`sub`) identifies the user but is not the source of truth for current account status or authorization role.
3. The authentication plugin loads the current user from PostgreSQL using the user ID and selects only `role` and `status`.
4. Missing users and users whose status is not `ACTIVE` are rejected with `401 UNAUTHENTICATED`.
5. The current database role is assigned to `request.actor`. Authorization must never rely on a potentially stale JWT role claim.
6. `requireRole` performs authentication before checking the current database role. Authenticated users without the required role receive `403 FORBIDDEN`.
7. Database failures propagate to the global error handler and must not be converted into authentication failures.

**Revocation Semantics:**

Account suspension, deletion, and role changes take effect on the first subsequent authenticated request after the database update is committed and visible to the authentication query.

JWT expiration does not determine the revocation delay for account status or role changes.

**Performance and Operational Cost:**

- One PostgreSQL user lookup is performed for each authenticated request.
- The lookup uses the user's ID and selects only the required authorization fields (`role` and `status`).
- This introduces one additional database read per authenticated request.
- Database connection-pool capacity and query latency must be considered when scaling authenticated request throughput.
- Current implementation does not cache user status or role, avoiding stale authorization decisions caused by cache expiration or invalidation delays.

**Future Scaling Considerations:**

Any future caching or distributed authorization optimization must explicitly define its maximum acceptable revocation delay and preserve the security guarantees of this decision.

**Rationale:**

JWT claims can become stale after account suspension, deletion, or role changes. Revalidating the current account state ensures that authentication and authorization decisions reflect the latest database state rather than the token's original claims.

**Verification Evidence:**

- `apps/api/src/modules/integration/active-user.test.ts`: 19 passing tests.
- `apps/api/src/modules/integration/refresh-rotation.test.ts`: 5 passing tests.
- `apps/api/tests/rate-limit.test.ts`: 6 passing tests.
- Full Vitest suite: 32 test files and 760 passing tests.
- API TypeScript typecheck: passed.

**Status:** Implemented & Verified.

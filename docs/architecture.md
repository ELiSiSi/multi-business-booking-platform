# H02 — Reservio Architecture Overview

**Project:** Reservio — Multi-Business Booking Platform
**Document type:** Technical handover / architecture reference
**Reviewed against:** Repository structure and CI evidence available on 2026-11-30

---

## 1. Architecture at a Glance

Reservio is a backend monorepo with two runtime applications:

- `apps/api`: a Fastify HTTP API exposing identity, catalog, availability, and booking operations.
- `apps/worker`: a BullMQ consumer that processes pending-booking expiration and reminder jobs.

Shared packages provide the booking domain, persistence adapters, Redis and queue clients, configuration validation, and cross-cutting utilities. PostgreSQL stores authoritative business and booking data. Redis provides availability caching and BullMQ's queue backend.

## 2. Logical Component Diagram

```mermaid
flowchart TB
    Client[API Clients]
    API[Fastify API\napps/api]

    subgraph ApiModules[API Feature Modules]
        Identity[Identity]
        Catalog[Catalog]
        Availability[Availability]
        Bookings[Bookings]
    end

    Core[Shared Booking Core\npackages/booking-core]
    DBAdapters[Prisma Repositories and Unit of Work\npackages/database]
    PG[(PostgreSQL 16\nAuthoritative Data Store)]
    Redis[(Redis 7)]
    Cache[Availability Cache]
    Queue[BullMQ Queue\nbooking-jobs]
    Scheduler[Worker Scheduler]
    Worker[Background Worker\napps/worker]

    Client --> API
    API --> Identity
    API --> Catalog
    API --> Availability
    API --> Bookings

    Identity --> DBAdapters
    Catalog --> DBAdapters
    Availability --> DBAdapters
    Availability --> Cache
    Cache --> Redis

    Bookings --> Core
    Bookings --> DBAdapters
    Core --> DBAdapters
    DBAdapters --> PG

    Scheduler --> Queue
    Queue <--> Redis
    Queue --> Worker
    Worker --> Core
    Worker --> DBAdapters
    Worker --> Cache
```

**Diagram notes**

- The diagram is logical, not a process/thread diagram. Feature modules use their repositories and application services; not every internal call is shown.
- `booking-core` centralizes booking lifecycle transitions. It is not a shared dependency for Identity, Catalog, or Availability.
- The API and Worker use shared booking lifecycle logic where a booking transition is required.
- Redis supports both the availability cache and BullMQ transport. PostgreSQL remains the source of truth for persisted booking state.

## 3. Runtime Responsibilities

### 3.1 Fastify API — `apps/api`

The API is responsible for HTTP request handling, request validation, authentication/authorization hooks, route-level rate limits, and orchestration of feature use cases.

| Module | Responsibility |
|---|---|
| Identity | Registration, login, refresh-token rotation, logout, current-user access, login lockout, and identity-related policies. |
| Catalog | Businesses, locations, services, resources, and service/resource assignments. |
| Availability | Recurring rules, date exceptions, availability calculation, and cache interaction. |
| Bookings | Booking creation, idempotency, reads/listing, and lifecycle endpoints. |

### 3.2 Background Worker — `apps/worker`

The Worker consumes the `booking-jobs` BullMQ queue. Its handler dispatches jobs to the matching job implementation.

| Job | Current behavior |
|---|---|
| `pending-booking-expiration` | Finds pending bookings whose `pendingExpiresAt` has passed, applies the shared booking transition logic, and attempts to invalidate the affected availability cache. |
| `booking-reminder` | Finds confirmed bookings inside the configured reminder window and records a reminder audit event. It does not deliver an external notification. |

The scheduler registers both repeatable jobs with a 60-second interval. The queue's default retry policy is three attempts with exponential backoff starting at 5 seconds.

## 4. Shared Packages

| Package | Responsibility |
|---|---|
| `@reservio/booking-core` | Booking domain rules, lifecycle transitions, application ports, and the shared transition use case. |
| `@reservio/config` | Environment schema validation and configuration loading. |
| `@reservio/database` | Prisma client/schema/migrations, repositories, transaction/unit-of-work adapters, and PostgreSQL lock helpers. |
| `@reservio/queue` | BullMQ connection, queue configuration, and job names/types. |
| `@reservio/redis` | Shared ioredis client. |
| `@reservio/shared` | Shared application errors, result helpers, and time utilities. |

## 5. Important Request and Data Flows

### 5.1 Public availability lookup

1. A client requests a resource/service/date availability URL.
2. The route validates its UUID parameters and required date query parameter.
3. The availability use case checks the Redis cache.
4. On a cache miss, the repository loads the business/location/resource/service context, applicable rules and exceptions, and active bookings.
5. The slot engine calculates valid slots using timezone, opening windows, breaks, service duration, buffers, and existing bookings.
6. The result is cached for 90 seconds and returned to the client.

The availability slot-query endpoint is public: it does not require a JWT. It has a route-level limit of 120 requests per minute. The global rate-limit key generator uses the actor ID when available and otherwise the request IP; anonymous availability calls therefore use the source IP.

### 5.2 Booking creation

1. The API receives the requested business, location, resource, service, start time, and optional `Idempotency-Key`.
2. The use case loads the relevant catalog and scheduling context and verifies that the requested time is a generated available slot.
3. The operation uses a database transaction and a resource-level advisory lock to serialize competing work for the same resource.
4. The booking is persisted with booking-time snapshots such as duration, buffer, and price.
5. PostgreSQL's exclusion constraint is the final storage-level protection against overlapping active booking intervals.
6. When an idempotency key is supplied, the service serializes the actor/key pair and stores the request hash and response so a matching retry can replay the prior result; reusing the key with a different payload is rejected.

### 5.3 Booking lifecycle transition

1. An API operation or Worker job requests a target booking state.
2. `TransitionBookingUseCase` loads the booking within the unit of work.
3. The use case checks the permitted transition and applicable actor/policy constraints.
4. The repository performs a conditional update based on the expected current status.
5. An audit event is appended as part of the transition workflow.

This gives the API and Worker one authoritative transition implementation rather than separate state machines.

### 5.4 Background processing

1. The scheduler registers repeatable jobs in BullMQ.
2. BullMQ stores queue state in Redis and dispatches due jobs to the Worker.
3. The Worker executes expiration or reminder processing.
4. Booking state changes use the shared booking core and PostgreSQL adapters.
5. Expiration processing attempts availability-cache invalidation after the database transition.

## 6. Persistence and Consistency Boundaries

### PostgreSQL

PostgreSQL stores users, refresh tokens, businesses, locations, services, resources, assignments, availability rules/exceptions, bookings, idempotency records, and audit events.

It is authoritative for booking state and conflict prevention. The database exclusion constraint protects the buffered booking interval, using half-open interval semantics. The exact-boundary behavior is covered by the booking concurrency tests.

### Redis

Redis is used for:

- Availability cache entries with a 90-second TTL.
- BullMQ queue and repeatable-job state.
- Shared rate-limit storage where configured.

Redis is not authoritative for booking state. Cache invalidation failures must not be represented as if a committed PostgreSQL booking had failed.

## 7. Security Boundaries

- The `authenticate` decorator verifies the JWT and loads the current user state and role from PostgreSQL.
- Missing or suspended users are rejected; authorization uses the current database role rather than trusting a potentially stale role claim.
- Administrative management and booking operations enforce the relevant role and business ownership checks.
- Public availability lookup does not require JWT authentication; its route-level rate limit is therefore important.
- CORS uses configured allowed origins rather than reflecting arbitrary origins.
- Runtime signing keys and credentials belong in environment/secret configuration, not source control.

## 8. Deployment Topology in Docker Compose

The Compose file defines five services:

| Service | Purpose | Host port / profile |
|---|---|---|
| `postgres` | PostgreSQL 16 database | `5433` → container `5432` |
| `redis` | Redis 7 cache and queue backend | `6380` → container `6379` |
| `api` | Fastify API container | `3000` → container `3000` |
| `worker` | BullMQ Worker container | No published host port |
| `db-tools` | Prisma migration/seed tooling | Compose profile `tools` |

For host-mode development, PostgreSQL and Redis run in Docker while the API and Worker run on the developer machine. In full Docker mode, application containers use the Compose service hostnames and internal ports.

## 9. Architecture Decisions and Trade-offs

1. **One booking transition use case:** avoids lifecycle-rule drift between API and Worker.
2. **PostgreSQL-enforced conflict protection:** an application availability check alone cannot prevent races between concurrent requests.
3. **Redis as an optimization/transport layer:** losing cache contents must not change authoritative booking state.
4. **Repeatable Worker jobs:** expiration and reminder processing are scheduled periodically. The tests cover scheduling idempotency and queue retry behavior; they do not constitute a real process-crash/restart test after an infrastructure outage.
5. **Backend-only delivery:** this repository does not include a web or mobile user interface.

## 10. Source References

- `apps/api/src/app.ts`
- `apps/api/src/modules/availability/routes/availability.routes.ts`
- `apps/api/src/modules/availability/use-cases/get-availability.use-case.ts`
- `apps/api/src/modules/bookings/use-cases/create-booking.use-case.ts`
- `packages/booking-core/src/application/transition-booking.use-case.ts`
- `packages/database/src/unit-of-work.ts`
- `packages/database/src/locks.ts`
- `packages/queue/src/booking-queue.ts`
- `apps/worker/src/scheduler.ts`
- `apps/worker/src/worker.ts`
- `docker-compose.yml`

---

**Companion documents:** [Delivery Overview](delivery-overview.md) · [Known Limitations](known-limitations.md) · [Defense Preparation](defense-prep.md)

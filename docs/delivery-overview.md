# Reservio — Delivery Overview

| Field | Value |
|---|---|
| Document | H01 — Delivery Overview |
| Project | Reservio — Multi-Business Booking Platform |
| Repository | [ELiSiSi/multi-business-booking-platform](https://github.com/ELiSiSi/multi-business-booking-platform) |
| Status | Backend V1 — Quality & Handover |
| Last reviewed | 2026-11-30 |

---

## 1. Executive Summary

Reservio is a multi-tenant booking backend for businesses that manage appointments across one or more locations. It provides the APIs and background processing needed to manage business catalogs, staff/resources, service availability, customer bookings, and booking lifecycle operations.

The platform is organized as a pnpm monorepo. Its two runtime applications are a Fastify HTTP API and a BullMQ background Worker. Shared packages provide the booking domain, database adapters, queue and Redis clients, configuration validation, and common utilities.

PostgreSQL is the authoritative data store. Redis is used for availability caching and as the BullMQ queue backend. Booking conflict protection is enforced transactionally and by a PostgreSQL exclusion constraint, rather than relying only on an application-level availability check.

**Delivery scope:** this repository delivers backend services, infrastructure definitions, automated tests, and operational documentation. It does not contain a customer-facing web or mobile frontend.

## 2. Product Scope and Users

### Business owner / Admin

An authenticated business owner can:

- Create and manage businesses and their locations.
- Configure services, resources, and service-to-resource assignments.
- Define recurring availability rules and date-specific exceptions.
- Review bookings belonging to an owned business.
- Perform permitted booking lifecycle actions, subject to ownership and state policies.

### Customer

A customer can:

- Register and authenticate.
- Query available appointment slots.
- Create bookings for an available service/resource slot.
- View their own bookings.
- Cancel bookings when the applicable policy allows it.

### Availability Access

`GET /api/v1/businesses/:businessId/locations/:locationId/resources/:resourceId/services/:serviceId/availability`

- Public endpoint; JWT authentication is not required.
- Returns available slots for a resource and service on a requested date.
- Validates route parameters and date input.
- Uses Redis caching with a 90-second TTL.
- Applies a route-level rate limit of 120 requests per minute. The configured key generator uses the authenticated actor ID when an actor is present; otherwise, it uses the request IP. Because this endpoint is public, anonymous requests are keyed by source IP.
- Validates the requested business, location, resource, and service context.

Availability rule and exception management are separate
administrative operations and must be documented according
to their own route-level authorization checks.

## 3. Main Capabilities

### Identity and access

- Registration and login using the Identity module.
- Access tokens signed with Ed25519 keys.
- Refresh-token cookie flow and token rotation.
- User status and role checks against current database state.
- Account login lockout and API rate limiting.
- CORS configured through an explicit origin allowlist.

### Business catalog

- Business and location management.
- Service and resource management.
- Service/resource assignment with ownership checks.
- Assignment validation prevents linking a service and resource from different locations.
- Cursor-based pagination is used by supported list use cases.

### Availability and scheduling

The Availability Engine calculates candidate slots using:

- Business and location timezone settings.
- Weekly opening and break rules.
- Date-specific opening, closing, and break exceptions.
- Service duration and applicable buffer settings.
- Existing active bookings.
- Slot granularity and local-day boundaries.

Availability results are cached in Redis with a documented 90-second TTL. Relevant catalog, schedule, and booking changes invalidate affected cache entries. PostgreSQL remains authoritative; the cache is an optimization and is not the source of truth.

### Booking lifecycle

The booking domain is centralized in `packages/booking-core`. The API and Worker use the shared booking transition use case instead of maintaining separate lifecycle state machines.

The lifecycle includes pending, confirmed, cancelled, completed, expired, and no-show states, with permitted transitions and timing/ownership policies enforced by application logic.

Booking creation checks that the requested start time is a generated available slot. It uses a transaction, a resource-level advisory lock, and the database exclusion constraint as a final concurrency safeguard. Each booking stores relevant values such as duration, buffer, and price as booking-time snapshots.

The API also supports an `Idempotency-Key` flow. Reusing a key with the same request can replay the stored response; reusing it with a different request payload is rejected as a conflict.

### Background jobs

The Worker consumes the `booking-jobs` BullMQ queue and registers two repeatable jobs on a 60-second interval:

| Job | Responsibility |
|---|---|
| `pending-booking-expiration` | Finds pending bookings whose `pendingExpiresAt` has passed and applies the shared booking transition logic. |
| `booking-reminder` | Finds confirmed bookings inside the configured reminder window and records a reminder audit event. |

The reminder implementation is a simulation: it records `booking.reminder_sent` in the audit log. It does **not** send email, SMS, or push notifications.

The queue's default retry policy is three attempts with exponential backoff starting at 5 seconds. Known business errors are classified separately from unexpected infrastructure errors.

## 4. High-Level Architecture

```mermaid
flowchart LR
    Client[API Clients] --> API[Fastify API<br/>apps/api]

    API --> Identity[Identity Module]
    API --> Catalog[Catalog Module]
    API --> Availability[Availability Module]
    API --> Bookings[Bookings Module]

    Identity --> DB[(PostgreSQL 16)]
    Catalog --> DB
    Availability --> DB
    Availability --> Redis[(Redis 7)]
    Bookings --> DB
    Bookings --> Core[Shared Booking Core]
    Core --> UoW[Prisma Unit of Work / Adapters]
    UoW --> DB

    Scheduler[Worker Scheduler] --> Queue[BullMQ Queue<br/>booking-jobs]
    Queue --> Redis
    Redis --> Worker[Background Worker<br/>apps/worker]

    Worker --> Core
    Worker --> DB
    Worker --> Redis
```

### Runtime applications

- **`apps/api`** — Fastify HTTP server, plugins, route modules, request validation, and API-level orchestration.
- **`apps/worker`** — BullMQ consumer, repeatable-job scheduler, pending-booking expiration, and reminder audit processing.

### Shared packages

| Package | Responsibility |
|---|---|
| `@reservio/booking-core` | Booking domain, state transitions, policies, ports, and shared transition use case. |
| `@reservio/config` | Environment-variable schema and configuration loading. |
| `@reservio/database` | Prisma client, schema/migrations, repositories, transaction/unit-of-work adapters, and PostgreSQL locks. |
| `@reservio/queue` | BullMQ connection, queue configuration, and job definitions. |
| `@reservio/redis` | Shared ioredis client. |
| `@reservio/shared` | Common errors, result type, and time utilities. |

### Architectural principles

- Feature modules separate routes, use cases, repositories, and domain logic.
- The booking domain has one authoritative implementation shared by API and Worker.
- Authenticated administrative management and booking operations enforce ownership and authorization against the relevant business and related entities. Public availability lookup does not require JWT authentication.
- PostgreSQL transactions, advisory locks, optimistic concurrency checks, and the exclusion constraint protect booking state and resource scheduling.
- Redis supports caching and background job transport, but does not replace PostgreSQL as the source of truth.

## 5. Technology Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 24 (`>=24 <25`) |
| Language | TypeScript 5.6, strict configuration |
| Monorepo / package manager | pnpm workspaces, pnpm 9.12.0 |
| HTTP framework | Fastify 5 |
| ORM | Prisma 5.22 |
| Primary database | PostgreSQL 16 |
| Cache and queue backend | Redis 7 / ioredis |
| Background jobs | BullMQ 5 |
| API documentation | OpenAPI 3, Fastify Swagger and Swagger UI |
| Automated tests | Vitest 4.1.12 |
| Containers | Docker and Docker Compose |
| CI | GitHub Actions |

## 6. Repository Map

```text
.
├── apps/
│   ├── api/                 # Fastify API and API tests
│   └── worker/              # BullMQ worker, scheduler, and worker tests
├── packages/
│   ├── booking-core/        # Shared booking domain and use cases
│   ├── config/              # Environment configuration
│   ├── database/            # Prisma schema, migrations, repositories
│   ├── queue/                # BullMQ setup and job definitions
│   ├── redis/                # Redis client
│   └── shared/               # Errors, result helpers, time utilities
├── docs/
│   ├── acceptance/           # A1–A8 acceptance evidence
│   ├── testing.md             # Test execution guidance
│   ├── sca-report.md          # Dependency/security audit notes
│   └── phase-*-decisions.md   # Phase decision records
├── infrastructure/docker/    # API, Worker, and tools Dockerfiles
├── scripts/smoke/            # PowerShell HTTP smoke scenarios
├── tests/                    # Shared Vitest setup
├── docker-compose.yml
├── pnpm-workspace.yaml
├── vitest.config.ts
└── .github/workflows/ci.yml
```

## 7. Local Setup and Execution

### Prerequisites

- Node.js 24.x.
- pnpm 9.12.0.
- Docker Desktop or a compatible Docker Engine with Compose.

### Configure the environment

1. Copy `.env.example` to `.env`.
2. Generate a development Ed25519 key pair and set `ACCESS_TOKEN_PRIVATE_KEY` and `ACCESS_TOKEN_PUBLIC_KEY` in `.env` as described in the repository README.
3. Keep `.env` and all real credentials out of version control. Use production-grade secrets and explicit CORS origins in deployed environments.

### Install and start infrastructure

```powershell
pnpm install

docker compose up -d postgres redis
```

The default host-mode ports are:

| Service | Host address |
|---|---|
| PostgreSQL | `localhost:5433` |
| Redis | `localhost:6380` |

Apply database migrations:

```powershell
pnpm --filter @reservio/database migrate:deploy
```

### Run the API and Worker

In separate terminals:

```powershell
pnpm dev:api
```

```powershell
pnpm --filter @reservio/worker dev
```

The API listens on port `3000`. Health check: `http://localhost:3000/health`. OpenAPI/Swagger UI: `http://localhost:3000/docs`.

### Full Docker mode

After configuring `.env` to use Docker-internal service hostnames as described in `.env.example`:

```powershell
docker compose up -d --build
```

Run migration/seed tooling through the `db-tools` service when using the Docker-internal network, as described in the README.

## 8. Quality, Tests, and CI Evidence

The test suite includes unit/domain tests, API integration tests against PostgreSQL and Redis, concurrency tests, and Worker/queue integration tests.

Useful local commands:

```powershell
pnpm typecheck
pnpm test
pnpm build
```

The integration suite requires PostgreSQL and Redis to be available. Follow `docs/testing.md` for the complete test workflow and the Worker coordination note for the backlog test.

### Latest recorded CI evidence

As of 2026-11-30, GitHub Actions run **#33** completed successfully:

- **Commit tested:** `a1af17a`
- **Test files:** 32 passed / 32 total
- **Tests:** 750 passed / 750 total
- **Artifact:** `reservio-ci-evidence-46366040213`
- **Run:** [GitHub Actions — 46366040213](https://github.com/ELiSiSi/multi-business-booking-platform/actions/runs/46366040213)

The workflow performs frozen-lockfile dependency installation, Prisma Client generation, build, database migrations, type checking, Vitest, dependency audit, and CI evidence artifact upload.

Acceptance criteria A1–A8 and their evidence are recorded in [`docs/acceptance/A1-A8.md`](acceptance/A1-A8.md).

## 9. Security and Operational Considerations

- JWT signing keys are required configuration and must not be committed.
- Authentication checks the current user state and role from the database; authorization is scoped to the owning business and related entities.
- Login lockout and per-route rate limits reduce repeated authentication and API abuse.
- CORS should be configured with the explicit origins intended to access the API.
- Idempotency support reduces duplicate booking creation when clients retry requests.
- PostgreSQL constraints and transactional locks provide the final booking-conflict protection.
- Redis outages must not turn a committed PostgreSQL booking into a false booking failure; cache invalidation is treated as non-authoritative.
- The CI dependency audit documents one accepted High-severity Zod advisory (`GHSA-mrhx-c7xc-m3w5`) in `docs/sca-report.md`. This is a recorded residual risk, not a claim of a vulnerability-free dependency tree.

## 10. Scope Boundaries and Handover Notes

The following are important boundaries of the current delivery:

1. **No frontend in this repository.** The deliverable is the backend API, Worker, shared packages, infrastructure definitions, and supporting tests/docs.
2. **Reminder delivery is not connected to an external notification provider.** The Worker records an audit event only; email, SMS, and push delivery require a future transport integration.
3. **Worker crash/restart recovery after a real PostgreSQL or Redis outage is not independently simulated by the current acceptance tests.** Queue retry behavior, backlog pagination, scheduler idempotency, and job behavior are tested; do not represent those tests as a full process-crash recovery test.
4. **Production deployment is not established by a successful CI run.** A deployment environment still needs secret management, TLS/ingress, backups and restore procedures, monitoring/alerting, and operational ownership.
5. **One accepted High-severity Zod advisory remains documented** in the SCA report and should be re-evaluated during dependency maintenance.

## 11. Handover Checklist

- [ ] Provide the recipient with repository access and the intended branch/tag.
- [ ] Transfer runtime secrets through an approved secret-management channel; never through Git.
- [ ] Configure production database and Redis endpoints, CORS allowlist, JWT keys, and environment variables.
- [ ] Apply Prisma migrations using the deployment procedure.
- [ ] Confirm health checks and API documentation are reachable in the target environment.
- [ ] Confirm Worker startup, queue processing, and repeatable job registration.
- [ ] Configure database backups, restore testing, logs, metrics, and alerting.
- [ ] Review the accepted Zod advisory and the documented Worker crash/restart test limitation.
- [ ] Run the acceptance and smoke-test procedures appropriate to the target environment.

---

**Document owner:** Reservio engineering team
**Companion documents:** `README.md`, `docs/testing.md`, `docs/acceptance/A1-A8.md`, `docs/sca-report.md`, and `docs/phase-*-decisions.md`.

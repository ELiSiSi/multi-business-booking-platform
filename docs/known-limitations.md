# H03 — Known Limitations and Residual Risks

**Project:** Reservio — Multi-Business Booking Platform
**Document type:** Technical handover / limitations register
**Last reviewed:** 2026-12-01

---

## 1. Purpose

This document records known scope boundaries, unverified operational scenarios, and accepted residual risks for the current backend V1 delivery. It distinguishes tested behavior from behavior that has not been independently demonstrated.

A green CI run is evidence that the configured build, typecheck, test, and audit workflow passed. It is not, by itself, proof of production deployment readiness or complete operational resilience.

## 2. Known Scope Boundaries

| ID | Limitation | Current evidence / status | Practical impact | Follow-up |
|---|---|---|---|---|
| L-01 | No customer-facing frontend is included in this repository. | Repository contains `apps/api` and `apps/worker`, plus shared packages and infrastructure. | Clients need a separate web/mobile application or another API client. | Build and maintain frontend clients as a separate deliverable. |
| L-02 | Reminder processing is audit-only. | `booking-reminder` records `booking.reminder_sent` audit events; it does not send email, SMS, or push messages. | Users do not receive an external reminder from this implementation. | Add a notification transport/provider integration, delivery status, retries, and provider-failure handling. |
| L-03 | Worker process crash/restart recovery after a real database or Redis outage is not independently simulated by the current acceptance tests. | Queue retry lifecycle, backlog pagination, scheduler idempotency, and job behavior are tested. The acceptance document explicitly records the crash/restart test limitation. | The current tests do not prove recovery of a forcibly terminated Worker container after an actual dependency outage. | Add an integration test that stops/restarts the Worker around a controlled PostgreSQL/Redis outage and verifies job recovery and final database state. |
| L-04 | Production deployment is not established by CI success or local Docker image builds. | CI and Docker builds are verified, but no production environment deployment evidence is recorded in this handover. | TLS/ingress, secret delivery, backups, restore, monitoring, alerting, scaling, and operational ownership remain environment-specific work. | Define a deployment target and complete a production-readiness review and deployment rehearsal. |
| L-05 | The public availability query does not require JWT authentication. | `GET /api/v1/businesses/:businessId/locations/:locationId/resources/:resourceId/services/:serviceId/availability` has no route-level authentication hook and is intended for pre-login slot discovery. | Anonymous callers can query availability; request volume is controlled by rate limiting rather than user identity. | Keep the public design intentional. The app has a Redis-backed limit, but the fail-open behavior during Redis outages requires independent reverse-proxy limits: POST /api/v1/bookings (20/minute/client IP) and paths ending in /availability (120/minute/client IP). Restrict /ready to local monitoring or the trusted proxy. |

## 3. Dependency Audit Status

As of 2026-11-30, `pnpm audit` reports no known vulnerabilities.
The previously accepted Zod advisory
(`GHSA-MRHX-C7XC-M3W5`) was resolved by upgrading to `zod@4.6.7`.

The dependency audit must be repeated during future dependency
updates. A clean current audit is not a guarantee against future
advisories.

## 4. Operational Behaviors and Trade-offs

### 4.1 Redis and rate limiting

Rate limiting uses per-route `skipOnError` configuration:

- **Fail-closed (`skipOnError: false`)**: Configured authentication routes and booking read/transition routes. Redis store failures return `503 RATE_LIMIT_STORE_UNAVAILABLE`.
- **Fail-open (`skipOnError: true`)**: Public availability GET and `POST /bookings`. These routes continue during Redis outages to preserve PostgreSQL availability fallback and booking creation behavior.

PostgreSQL remains the source of truth for booking integrity.

**Production requirement:** Configure reverse-proxy rate limiting independently of Redis. The application deliberately keeps booking creation and public availability fail-open during Redis outages; do not change those route settings without replacing the PostgreSQL fallback behavior. Restrict `/ready` to trusted monitoring sources.

### 4.2 Availability cache

Availability cache entries use a 90-second TTL and are invalidated after relevant writes. PostgreSQL remains authoritative. Redis cache invalidation failures can leave stale cache entries until expiration; they must not reverse or misreport a committed database booking.

### 4.3 Scheduled Worker processing

The scheduler registers four repeatable jobs:

- `pending-expiration`: every 60 seconds.
- `booking-reminder`: every 60 seconds.
- `idempotency-cleanup`: every 6 hours.
- `refresh-token-cleanup`: every 6 hours.

Queue retry behavior is configured for three attempts with exponential backoff starting at 5 seconds.

The cleanup jobs use bounded processing to avoid unbounded database operations:

- Idempotency records older than the 7-day retention period are deleted in batches of up to 500 records, with a maximum of five batches per run.
- Refresh token families are deleted as a unit, with a maximum of 100 candidate families per run. A family is eligible only when all its tokens have expired beyond the 30-day grace period and no token was revoked within that period.

Refresh token cleanup locks and rechecks the entire family inside a database transaction before deletion. Active or recently revoked families are retained.

These jobs provide periodic database retention cleanup. They do not substitute for a full Worker process termination/restart test under real infrastructure failure.

### 4.4 Reminder delivery semantics

The reminder job writes an audit record once per eligible booking. The current behavior establishes idempotent audit recording, not delivery to a customer communication channel.

## 5. Evidence That Exists

The following evidence is available in the repository:

| Area | Evidence |
|---|---|
| Booking buffer and concurrency | `apps/api/tests/booking-concurrency.test.ts` — buffer boundary, exact adjacency, and concurrent requests. |
| Booking idempotency | `apps/api/tests/booking-idempotency.test.ts`. |
| Current-user/role checks | `apps/api/src/modules/integration/active-user.test.ts`. |
| Login lockout | `apps/api/tests/login-lockout.test.ts` and `apps/api/tests/login-logger.test.ts`. |
| Worker backlog and infrastructure-error classification | `apps/worker/tests/jobs.test.ts`. |
| BullMQ retry/backoff | `packages/queue/tests/booking-queue.test.ts`. |
| Scheduler idempotency | `apps/worker/tests/scheduler.test.ts`. |
| Retention cleanup | `apps/worker/tests/retention-cleanup.test.ts` — expired idempotency records, refresh-token family retention, and safe repeated cleanup. |
| Reminder logic/idempotency | `apps/worker/tests/booking-reminder.test.ts`. |
| Acceptance mapping | `docs/acceptance/A1-A8.md`. |
| Test execution guidance | `docs/testing.md`. |
| Dependency audit | `docs/sca-report.md`. |

## 6. Explicit Non-Claims

The current handover does **not** claim that:

- A customer-facing frontend is delivered in this repository.
- Reminder emails, SMS, or push notifications are sent.
- A forced Worker process crash followed by recovery after a real PostgreSQL/Redis outage has been independently tested.
- CI success proves production deployment, backups, restore, TLS, monitoring, or alerting are configured.

## 7. Review Checklist for the Next Delivery Stage

- [ ] Decide whether frontend delivery is in scope and define its separate acceptance criteria.
- [ ] Select a notification provider and define reminder delivery, retries, deduplication, and observability.
- [ ] Add a real Worker stop/restart integration scenario with a controlled dependency outage.
- [ ] Define production secret management, TLS/ingress, database backup/restore, monitoring, alerting, and on-call ownership.
- [ ] Reassess public availability rate limiting and the `skipOnError` trade-off for the target deployment.
- [ ] Re-run `pnpm audit` during dependency maintenance and investigate any new advisory.
---

**Companion documents:** [Delivery Overview](delivery-overview.md) · [Architecture](architecture.md) · [Defense Preparation](defense-prep.md)

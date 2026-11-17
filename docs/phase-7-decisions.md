# Phase 7 — Decisions: Availability Correctness (B01, D01)

## ADR-7.1: Active bookings must gate availability at the query level

**Decision:** `AvailabilityRepository.loadActiveBookings` performs a real
PostgreSQL query and intersects each booking's protected interval
`[startAt, endAt + bufferMinutes)` against the requested range.

**Rationale:** Relying on the exclusion constraint alone produces a poor
UX — the slot appears available until the very last moment.

**Status:** Implemented.

## ADR-7.2: Local-day bounds are the source of truth

**Decision:** Day bounds are computed via `localDayBounds(date, timezone)`
in both read and write paths. The 24h lookaround workaround is removed.

**Rationale:** A UTC-based day range for a non-UTC tenant either misses
early-morning bookings or includes extra ones, depending on the offset.
The workaround masked the bug but wasted DB reads and violated the
intended semantics.

**Status:** Implemented.

## ADR-7.3: `endOf('day')` is banned

**Decision:** Use `startOf('day').plus({ days: 1 })` (half-open interval
`[start, end)`), never `endOf('day')`.

**Rationale:** `endOf('day')` returns `23:59:59.999`. Half-open intervals
compose correctly and align with PostgreSQL range types (`tsrange`,
`tstzrange`).

**Status:** Implemented (see `localDayBounds`).

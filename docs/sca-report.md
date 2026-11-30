# SCA Report — B06 Dependency Remediation

**Date:** 2026-11-30
**Scope:** Workspace dependency security audit

## 1. Summary

| Severity | Previous snapshot | Current audit |
|---|---:|---:|
| Critical | 6 | 0 |
| High | 6 | 0 |
| Moderate | 23 | 0 |
| Low | 6 | 0 |
| Total | 41 | 0 |

The previous audit recorded 41 findings. The current
`pnpm audit` reports no known vulnerabilities.

The previous counts are retained as historical audit evidence.
The original snapshots are available in `docs/sca-before.json`
and `docs/sca-before.txt`.

## 2. Zod Remediation

| Package | Before | After | Advisory |
|---|---|---|---|
| zod | 3.25.76 | 4.6.7 | GHSA-MRHX-C7XC-M3W5 |

The previously accepted High-severity Zod advisory has been
addressed by upgrading to `zod@4.6.7`.

## 3. Verification

- `pnpm audit` — No known vulnerabilities found.
- `pnpm -r typecheck` — Passed across all 8 workspace packages.
- `pnpm build` — Passed.
- `pnpm test:quiet` — 760/760 tests passed across 32 files.
- Login lockout timing, cursor validation, reminder handling,
  calendar-date validation, and availability cache invalidation
  have regression-test coverage.

The strict CI audit gate was verified by GitHub Actions run #37
on commit `a2a388c` (run ID `46445707005`). The workflow job
completed successfully, including the dependency audit step.

## 4. Audit Artifacts

- `docs/sca-before.json`
- `docs/sca-before.txt`
- `docs/sca-after.json`
- `docs/sca-after.txt`
- `docs/sca-report.md`

## 5. Conclusion

The local dependency audit is clean as of 2026-11-30.
The previously accepted Zod advisory is resolved.
Future dependency advisories must be investigated and resolved
before the corresponding CI workflow can pass.
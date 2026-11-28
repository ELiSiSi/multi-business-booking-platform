$report = @'
# SCA Report — B06 Dependency Remediation

**Date:** 2026-11-26
**Scope:** Workspace dependency security audit

## 1. Audit Summary

| Severity | Before | After |
|---|---:|---:|
| Critical | 6 | 0 |
| High | 6 | 1 |
| Moderate | 23 | 0 |
| Low | 6 | 0 |
| Total | 41 | 1 |

The audit identified 41 findings before remediation.
After dependency upgrades and overrides, one High finding remains.

## 2. Dependency Updates

| Package | Before | After |
|---|---|---|
| fastify | 5.12.5 | 5.12.8 |
| @fastify/jwt | 9.1.0 | 10.2.9 |
| fast-jwt (transitive) | 5.0.6 | 6.3.7 |
| @fastify/swagger-ui | 5.2.6 | 6.1.2 |
| @fastify/static | 9.3.0 | 10.1.12 |
| fast-uri | 3.1.8 / 4.2.1 | 3.1.9 / 4.2.4 |
| vite | 5.4.21 | 6.4.6 |
| vitest | 2.1.9 | 4.1.12 |
| @vitest/coverage-v8 | 2.1.9 | 4.1.12 |

The fast-uri patched versions are enforced using root pnpm overrides
and recorded in pnpm-lock.yaml.

## 3. Accepted Residual Risk

### zod@3.25.76 — GHSA-mrhx-c7xc-m3w5

- Severity: High
- Installed version: 3.25.76
- Patched version: >=4.6.6
- Dependency path: packages/config -> zod
- Current usage: Environment schema validation in
  packages/config/src/env.schema.ts.
- Current assessment: The schema is used during application startup
  to validate deployment-controlled environment variables.
- Decision: Defer the Zod major upgrade pending compatibility review.
- This finding remains open and must be reassessed before production release.

## 4. Verification

- API typecheck: Passed
- API build: Passed
- Full test suite: 742/742 passed
- Test files: 32/32 passed
- Frozen lockfile installation: Passed
- Final pnpm audit: 1 High finding, 0 Critical,
  0 Moderate, 0 Low

## 5. Audit Artifacts

- docs/sca-before.json
- docs/sca-before.txt
- docs/sca-after.json
- docs/sca-after.txt
- docs/sca-report.md

## 6. Conclusion

All previously identified Critical, Moderate, and Low findings
were resolved. One High finding in Zod remains documented as
an accepted residual risk pending a separate compatibility review.
'@

[System.IO.File]::WriteAllText(
    (Join-Path (Get-Location) 'docs\sca-report.md'),
    $report,
    [System.Text.UTF8Encoding]::new($false)
)
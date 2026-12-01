# H04 — Technical Defense Preparation

**Project:** Reservio — Multi-Business Booking Platform
**Audience:** Technical reviewer / project defense
**Last reviewed:** 2026-12-01

---

## How to Use This Document

Each answer starts with a concise English response suitable for a technical defense. The Arabic note explains the idea so the answer can be understood rather than memorized mechanically. Evidence paths are included so each claim can be checked in the repository.

Do not claim that an untested scenario is proven. In particular, the current evidence does not independently simulate forcibly terminating the Worker process and restarting its container after an actual PostgreSQL or Redis outage.

# A. Architecture and Design

## Q1. What problem does Reservio solve?

**Suggested answer (English):**

Reservio provides a multi-tenant booking backend for businesses that manage services, staff/resources, working hours, availability, and customer appointments across one or more locations. It exposes the API and background processing required for those workflows.

**الشرح بالعربي:**

النظام بيساعد صاحب نشاط عنده فرع أو أكتر ينظم الخدمات والموظفين ومواعيد العمل والحجوزات. المشروع الحالي Backend؛ مش واجهة موقع أو موبايل.

**Evidence:** `docs/delivery-overview.md`, `apps/api/src/modules/`, `apps/worker/src/`.

## Q2. Why is the project a monorepo?

**Suggested answer (English):**

The monorepo keeps the API, Worker, and shared packages in one versioned codebase. This makes shared domain logic, types, database adapters, and coordinated changes easier to maintain and test.

**الشرح بالعربي:**

بدل ما الـ API والـ Worker يبقوا في مستودعات منفصلة ويكرروا نفس المنطق، الاتنين بيستخدموا packages مشتركة بنفس إصدار الكود.

**Evidence:** `pnpm-workspace.yaml`, `apps/`, `packages/`.

## Q3. Why is `booking-core` separate from the API?

**Suggested answer (English):**

Booking lifecycle rules are shared by the API and the Worker. Keeping the transition use case in `packages/booking-core` gives both processes one authoritative implementation and reduces the risk of inconsistent state transitions.

**الشرح بالعربي:**

لو منطق تغيير حالة الحجز موجود مرتين، ممكن الـ API يسمح بانتقال والـ Worker يرفضه أو العكس. فصل الـ Core بيخلي قواعد الانتقال في مكان واحد.

**Evidence:** `packages/booking-core/src/application/transition-booking.use-case.ts`, `packages/booking-core/tests/transition-booking.use-case.test.ts`.

## Q4. Why is PostgreSQL the source of truth instead of Redis?

**Suggested answer (English):**

PostgreSQL stores authoritative business and booking records and enforces transactional constraints. Redis is used for availability caching and BullMQ queue storage. A cache entry can expire or become stale; it must not determine whether a booking is valid.

**الشرح بالعربي:**

Redis سريع ومفيد للكاش والـ Queue، لكن الحجز النهائي لازم يبقى في قاعدة البيانات. الكاش ممكن يتأخر أو يفشل، إنما قاعدة البيانات هي المرجع النهائي.

**Evidence:** `packages/database/prisma/`, `apps/api/src/modules/availability/repositories/availability-cache.ts`, `packages/queue/src/booking-queue.ts`.

## Q5. How does the availability engine calculate slots?

**Suggested answer (English):**

It resolves the relevant business/location timezone, loads recurring rules and date exceptions, applies opening and break windows, considers existing active bookings and buffers, generates slots at the configured granularity, and caches the result for 90 seconds.

**الشرح بالعربي:**

المحرك مش بيرجع مواعيد ثابتة. بيحسبها حسب المنطقة الزمنية وساعات العمل والإجازات والاستراحات ومدة الخدمة والحجوزات الموجودة والـ Buffer.

**Evidence:** `apps/api/src/modules/availability/domain/slot-engine.ts`, `apps/api/src/modules/availability/domain/_windows.ts`, `apps/api/src/modules/availability/use-cases/get-availability.use-case.ts`.

## Q6. Why is the availability endpoint public?

**Suggested answer (English):**

Customers should be able to discover available slots before registering or signing in. The slot-query endpoint is intentionally public and has a route-level limit of 120 requests per minute. Anonymous requests are keyed by source IP by the configured rate-limit key generator.

**الشرح بالعربي:**

العميل محتاج يشوف المواعيد المتاحة قبل ما يعمل حساب. عشان كده الاستعلام Public، لكن عليه Rate Limit لتقليل إساءة الاستخدام.

**Evidence:** `apps/api/src/modules/availability/routes/availability.routes.ts`, `apps/api/src/app.ts`.

# B. Booking Correctness and Concurrency

## Q7. How do you prevent double-booking?

**Suggested answer (English):**

We use multiple layers: the availability engine checks candidate slots, a resource-level advisory lock serializes competing operations, conditional updates protect lifecycle transitions, and a PostgreSQL exclusion constraint is the final storage-level guarantee against overlapping active booking intervals.

**الشرح بالعربي:**

مش معتمدين على فحص الـ Availability لوحده؛ لأن طلبين ممكن يوصلوا في نفس اللحظة. القفل والـ Transaction والـ Constraint في PostgreSQL بيمنعوا إن الاتنين يحجزوا نفس الفترة.

**Evidence:** `apps/api/src/modules/bookings/use-cases/create-booking.use-case.ts`, `packages/database/src/locks.ts`, `packages/database/prisma/migrations/`, `apps/api/tests/booking-concurrency.test.ts`.

## Q8. What does the half-open booking interval mean?

**Suggested answer (English):**

The protected interval includes its start and excludes its end. With a 15-minute trailing buffer, a booking from 10:00 to 10:30 protects the interval `[10:00, 10:45)`. A new booking at 10:40 conflicts, while one starting exactly at 10:45 is adjacent and allowed.

**الشرح بالعربي:**

القوس المربع معناه إن البداية داخلة في الفترة، والقوس الدائري معناه إن النهاية مش داخلة. عشان كده 10:45 بالضبط مسموح، لكن 10:40 لسه داخل الـ Buffer.

**Evidence:** `apps/api/tests/booking-concurrency.test.ts`, `docs/acceptance/A1-A8.md` — A2.

## Q9. What is idempotency and why is it useful for booking creation?

**Suggested answer (English):**

Idempotency protects against duplicate effects when a client retries a request. When an actor reuses the same key with the same payload, the stored response can be replayed. Reusing that key with a different payload is rejected as a conflict.

**الشرح بالعربي:**

لو الإنترنت فصل والعميل كرر نفس طلب الحجز، مش عايزين ننشئ حجزين. المفتاح بيربط الطلب بالنتيجة السابقة، لكن لا يسمح باستخدام نفس المفتاح لبيانات مختلفة.

**Evidence:** `apps/api/src/modules/bookings/use-cases/create-booking-idempotent.use-case.ts`, `apps/api/tests/booking-idempotency.test.ts`.

## Q10. What do booking-time snapshots protect?

**Suggested answer (English):**

A booking stores relevant values such as duration, buffer, and price at creation time. Later changes to a service, resource, or business configuration should not silently rewrite the terms of an existing booking.

**الشرح بالعربي:**

لو سعر الخدمة أو مدتها اتغيروا بعد الحجز، الحجز القديم يفضل محتفظ بالقيم اللي اتعمل بيها وقت الإنشاء.

**Evidence:** `apps/api/src/modules/bookings/use-cases/create-booking.use-case.ts`, booking schema in `packages/database/prisma/schema.prisma`.

# C. Security and Tenant Isolation

## Q11. How is tenant isolation enforced?

**Suggested answer (English):**

Authenticated administrative and booking operations verify the relevant business ownership and related entity relationships. Cross-tenant resources are not returned as if they belonged to the requesting tenant; some lookup failures intentionally use not-found responses to avoid disclosing another tenant's data.

**الشرح بالعربي:**

كل Admin بيتعامل مع النشاط والموارد التابعة له فقط. لازم النظام يتأكد من علاقة Business بالـ Location والـ Service والـ Resource، مش مجرد وجود الـ ID.

**Evidence:** `apps/api/src/modules/catalog/use-cases/`, `apps/api/src/modules/bookings/`, `packages/booking-core/tests/transition-booking.use-case.test.ts`.

## Q12. What happens if a user's role changes after a JWT was issued?

**Suggested answer (English):**

The authentication plugin verifies the token subject and then loads the user's current status and role from PostgreSQL. Authorization therefore uses the current database role rather than trusting a stale role claim in the token.

**الشرح بالعربي:**

لو المستخدم كان Admin واتحول Customer، التوكن القديم مش المفروض يفضل مديه صلاحيات Admin؛ النظام بيراجع الـ Role الحالي من الداتابيز.

**Evidence:** `apps/api/src/plugins/auth.ts`, `apps/api/src/modules/integration/active-user.test.ts`.

## Q13. How does login lockout work?

**Suggested answer (English):**

The Identity module uses a dedicated attempt-store port and Redis-backed storage to track failed login attempts and temporary account locks. The tests cover threshold behavior, progressive lockout, concurrency, expiration, and storage-failure handling.

**الشرح بالعربي:**

فيه عداد لمحاولات الدخول الفاشلة وقفل مؤقت للحساب حسب السياسة. الاختبارات بتغطي كمان المحاولات المتزامنة وفشل Redis.

**Evidence:** `apps/api/src/modules/identity/repositories/login-attempt.repository.ts`, `apps/api/tests/login-lockout.test.ts`.

# D. Worker and Reliability

## Q14. What does the Worker do?

**Suggested answer (English):**

The Worker consumes the BullMQ queue and processes four repeatable jobs: `pending-expiration` and `booking-reminder` every 60 seconds, and `idempotency-cleanup` and `refresh-token-cleanup` every 6 hours. It uses the shared booking transition logic for expiration, records an audit event for eligible reminders, and performs bounded retention cleanup for expired idempotency keys (7-day retention) and expired refresh token families (30-day grace period).

**الشرح بالعربي:**

الـ Worker مسؤول عن أربع مهام خلفية مجدولة: مهمة `pending-expiration` لإلغاء الحجوزات المعلقة ومهمة `booking-reminder` لتسجيل تذكيرات الحجوزات كل 60 ثانية، بالإضافة إلى مهمتي `idempotency-cleanup` و`refresh-token-cleanup` للتنظيف الدوري كل 6 ساعات.

**Evidence:** `apps/worker/src/worker.ts`, `apps/worker/src/scheduler.ts`, `apps/worker/src/jobs/`.

## Q15. How are transient job failures retried?

**Suggested answer (English):**

The queue defaults to three attempts with exponential backoff starting at 5 seconds. Real BullMQ/Redis tests verify that a transient failure is delayed and can complete on a later attempt, and that exhausted or unrecoverable jobs are handled as configured.

**الشرح بالعربي:**

لو حصل خطأ مؤقت، BullMQ بيعيد المحاولة حسب سياسة Attempts وBackoff. الاختبارات بتستخدم BullMQ وRedis فعلًا، مش Mock بسيط فقط.

**Evidence:** `packages/queue/src/booking-queue.ts`, `packages/queue/tests/booking-queue.test.ts`.

## Q16. What does the 501-booking backlog test prove?

**Suggested answer (English):**

It creates 501 expired pending bookings and verifies that the expiration job processes 500 in the first sweep and the remaining one in the second. It also verifies the resulting cancellation audit events.

**الشرح بالعربي:**

الاختبار بيتأكد إن المعالجة مش بتقف عند أول 500 سجل؛ فيه Sweep تاني بيكمل الباقي، وبنتأكد إن كل الحركات اتسجلت.

**Evidence:** `apps/worker/tests/jobs.test.ts`, `docs/acceptance/A1-A8.md` — A7.

## Q17. Have you tested a forced Worker crash and restart during a real PostgreSQL or Redis outage?

**Suggested answer (English):**

No. We have tested BullMQ retries, backlog pagination, scheduler idempotency, job behavior, and infrastructure-error propagation. We have not independently simulated forcibly terminating the Worker process and restarting its container after an actual PostgreSQL or Redis outage. That limitation is documented.

**الشرح بالعربي:**

الإجابة الصادقة: لأ. اختبرنا Retry والـ Backlog والـ Scheduler، لكن ما عملناش اختبار Crash حقيقي للـ Container أثناء انقطاع Postgres أو Redis ثم إعادة تشغيله.

**Evidence:** `docs/acceptance/A1-A8.md` — A7 scope note; `docs/known-limitations.md`.

## Q18. Does the booking reminder send email or SMS?

**Suggested answer (English):**

No. The current reminder job records an idempotent `booking.reminder_sent` audit event. It does not send email, SMS, or push notifications because no external notification transport is included in this delivery.

**الشرح بالعربي:**

الـ Reminder الحالي Simulation لتسجيل الحدث في Audit Log فقط. إرسال إشعارات حقيقية محتاج Provider وNotification transport لسه مش موجودين.

**Evidence:** `apps/worker/src/jobs/booking-reminder.job.ts`, `apps/worker/tests/booking-reminder.test.ts`.

# E. Testing, CI, and Delivery Readiness

## Q19. What does the latest reported CI result prove?

**Suggested answer (English):**

The reported successful workflow completed dependency installation with a frozen lockfile, Prisma Client generation, build, database migrations, type checking, Vitest, strict dependency audit, and evidence artifact upload. The reported test summary was 768 tests passing across 33 test files. GitHub Actions run #48 (ID `46745199052`) tested commit `f3fc3a5` with status Success. This proves the configured CI checks passed for that commit; it does not prove production deployment readiness.

**الشرح بالعربي:**

الـ CI الأخضر معناه إن خطوات الـ Pipeline والاختبارات المحددة (`768` اختبار في `33` ملف، التشغيل رقم `#48` للـ commit `f3fc3a5`) نجحت. مش معناه إن المشروع اتنشر Production أو إن كل متطلبات التشغيل الفعلي اتجهزت.

**Evidence:** `.github/workflows/ci.yml`, `docs/acceptance/A1-A8.md`, GitHub Actions CI run #48 (`46745199052`).

## Q20. What is the remaining dependency security risk?

**Suggested answer (English):**

No known vulnerabilities remain in the current dependency audit.
Zod has been upgraded to `4.6.7` (resolving the previously accepted High-severity advisory `GHSA-MRHX-C7XC-M3W5`), and `cross-spawn` has been updated to `7.1.2`. The latest `pnpm audit` reports zero advisories, and CI enforces a strict audit gate that rejects any newly reported advisory.

**الشرح بالعربي:**

مفيش ثغرات معروفة في نتيجة الـ audit الحالية.
أصبح إصدار Zod هو `4.6.7` وإصدار `cross-spawn` هو `7.1.2`، وأحدث فحص `pnpm audit` أعطى صفر ثغرات، كما يفرض الـ CI بوابة تدقيق صارمة (Strict Audit Gate) ترفض أي Advisory جديد يظهر في الاعتماديات.

**Evidence:** `docs/sca-report.md`, `pnpm-workspace.yaml`, `.github/workflows/ci.yml`.

## Q21. Is the project production-ready?

**Suggested answer (English):**

The repository has a tested backend, Docker Compose definitions, CI checks, and documented acceptance evidence. However, a successful CI run is not a production deployment. A target environment still needs production secret management, TLS/ingress, backups and restore testing, monitoring, alerting, and operational ownership.

**الشرح بالعربي:**

المشروع جاهز من ناحية الـ Backend والاختبارات والبنية المحلية، لكن ما ينفعش ندّعي Production Readiness من غير تجهيز وتأمين بيئة النشر وتشغيلها ومراقبتها.

**Evidence:** `docs/delivery-overview.md` — Scope Boundaries; `docs/known-limitations.md`.

## Q22. Why is there no frontend in the delivery?

**Suggested answer (English):**

The current delivery scope is the backend platform: API, Worker, shared packages, infrastructure definitions, tests, and technical documentation. A customer-facing web or mobile frontend is outside this repository's current scope.

**الشرح بالعربي:**

التسليم الحالي Backend Platform. الواجهة الأمامية مش جزء من المستودع ده، ومش هنقول إن المنتج فيه Frontend وهو مش موجود.

**Evidence:** `docs/delivery-overview.md` — Executive Summary and Scope Boundaries.

## Q23. What would you improve next?

**Suggested answer (English):**

My next priorities would be to add a real Worker process crash/restart integration test, implement a real notification transport if required, and complete the production deployment controls for the chosen environment.

Periodic idempotency and refresh-token retention cleanup is now implemented and covered by integration tests. Dependency auditing remains enforced in CI and should be repeated after future dependency changes.

**الشرح بالعربي:**

أولويات المرحلة القادمة هي اختبار استعادة Worker بعد توقف حقيقي، وتوصيل مزود إشعارات فعلي عند الحاجة، واستكمال ضوابط النشر الإنتاجي.

تم بالفعل تنفيذ التنظيف الدوري لسجلات Idempotency وعائلات Refresh Token واختباره. كما أن تدقيق الاعتماديات مستمر ضمن CI ويعاد بعد تحديث الحزم.

**Evidence:** `docs/known-limitations.md` — Review Checklist for the Next Delivery Stage.

---

# Quick Revision Sheet

| Topic | Phrase to remember |
|---|---|
| Source of truth | PostgreSQL is authoritative; Redis is cache and queue backend. |
| Shared lifecycle | API and Worker use one `TransitionBookingUseCase`. |
| Double booking | Slot validation + advisory lock + transaction + PostgreSQL exclusion constraint. |
| Buffer boundary | Half-open interval: start included, end excluded. |
| Availability | Public, 120 requests/minute, anonymous requests keyed by IP. |
| Idempotency | Same actor/key/payload replays; different payload conflicts. |
| Tenant isolation | Verify ownership and related entity chain for protected operations. |
| Worker retry | 3 attempts, exponential backoff, 5-second base delay. |
| Backlog | 501 records: 500 on first sweep, 1 on second. |
| Reminder | Audit-only; no external delivery. |
| Test evidence | GitHub Actions run #48: 768/768 tests across 33 files; build, typecheck and strict dependency audit passed. |
| Known limits | No frontend, no independent real crash/restart test, no production deployment proof. |

## Defense Advice

- Start with the business problem, then explain architecture and data ownership.
- Explain why each consistency mechanism exists; do not just list technical terms.
- Use the repository paths as evidence when challenged.
- Distinguish unit tests, integration tests, concurrency tests, and CI checks.
- Say "not tested" when a scenario was not tested. A precise limitation is more credible than an unsupported claim.

---

**Companion documents:** [Delivery Overview](delivery-overview.md) · [Architecture](architecture.md) · [Known Limitations](known-limitations.md)

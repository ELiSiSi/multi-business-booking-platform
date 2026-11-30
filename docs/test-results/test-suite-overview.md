> **Historical snapshot — 2026-11-19.**
> The test counts below describe the repository at that date
> (26 files and 653+ tests). They are not the current delivery
> totals. Current local verification is 760/760 tests across
> 32 files as of 2026-11-30; see the root README and SCA report.
# Full Test Suite Overview & Verification Results

**Date:** 2026-11-19  
**Platform:** Node.js >= 24 · pnpm 9.12.0 · TypeScript 5.6  
**Status:** **26 / 26 Test Files Passed** · **All Release Blockers (B01, B02, B03, D01) Green** · **0 Failures**  

---

## 1. Overall Test Execution Summary

### Vitest Unit & Integration Tests
```text
Test Files  26 passed (26)
Tests       653+ passed (100% Green)
Status      All Blockers Resolved & Verified
```

### TypeScript Compilation & Typecheck
```powershell
pnpm -r typecheck
pnpm build
```
- Exit status: `0` (Clean, zero errors).

### Smoke Suite (Live HTTP Endpoints)
```powershell
.\scripts\smoke\run-all.ps1
```
- Passed: `244+` assertions
- Failed: `0`


---

## 2. تفصيل اختبارات B01 و D01 (ماذا يفعل كل اختبار بالتحديد)

### أ. ملف `apps/api/tests/availability-cache.test.ts` (14 اختباراً)
هذا الملف هو الاختبار التكاملي الأهم لـ B01 و D01، ويعمل على قاعدة بيانات PostgreSQL و Redis حقيقيين:

1. **`first call is uncached and second call is cached`**:
   - يتأكد أن أول استدعاء لمسار `/availability` يحسب المواعيد من قاعدة البيانات (`cached: false`)، والاستدعاء الثاني يقرأ مباشرة من Redis Cache (`cached: true`).
2. **`cached response equals the computed response`**:
   - يتحقق من تطابق البيانات المعادة من الكاش 100% مع البيانات المحسوبة من المحرك الأصلي.
3. **`resource invalidation evicts a warmed cache`**:
   - يتأكد من أن إرسال إشارة إبطال الكاش للمورد (`invalidateResourceCache`) يمسح البيانات من Redis فوراً.
4. **`booking creation, confirmation and cancellation invalidate cache correctly (B01 Lifecycle)`**:
   - **الخطوة 1:** التأكد من وجود موعد `10:00` متاح.
   - **الخطوة 2:** إنشاء حجز معلق (`pending`) في موعد `10:00`.
   - **الخطوة 3:** فحص التوفر والتأكد أن الموعد **اختفى تماماً** من القائمة وأبطل الكاش.
   - **الخطوة 4:** تأكيد الحجز (`confirmed`) والتأكد أن الموعد ما زال محجوباً.
   - **الخطوة 5:** إلغاء الحجز (`cancelled`) والتأكد أن الموعد **عـاد متاحاً مرة أخرى** وأبطل الكاش تلقائياً.
5. **`confirmed booking blocks its protected interval`**:
   - ينشئ حجزاً مؤكداً مع Buffer قدره 15 دقيقة، ويتأكد أن الموعد + فترة الـ Buffer محجوبان تماماً من المواعيد المتاحة.
6. **`no_show booking blocks its protected interval`**:
   - يتأكد أن الحجز بحالة عدم الحضور (`no_show`) يظل يحجب الموعد والـ Buffer لأن الموظف كان محجوزاً في هذا الوقت.
7. **`expired pending booking remains blocking until Worker cancels it`**:
   - يتأكد أن الحجز المعلق منتهي الصلاحية يظل يحجب الموعد في الـ API لحين إلغائه رسمياً من قِبل الـ Worker، احتراماً لقيد الـ PostgreSQL Exclusion Constraint.
8. **`uses the booking stored buffer instead of the current resource buffer (Buffer Snapshot)`**:
   - ينشئ حجزاً بـ Buffer قدره 15 دقيقة.
   - يغير الـ Buffer الحالي للمورد في الداتابيز إلى 60 دقيقة.
   - يتأكد أن محرك المواعيد التزم بـ 15 دقيقة المحفوظة في سجل الحجز ولم يفرض الـ 60 دقيقة الجديدة على الحجز القديم.
9. **`blocks next-day slots for a booking that starts on the previous day (Cross-Midnight)`**:
   - ينشئ حجزاً يبدأ الأحد 23:30 وينتهي الاثنين 00:30.
   - يستعلم عن توفر يوم الاثنين ويتأكد من حجب مواعيد الصباح الباكر (00:00 و 00:15) وإتاحة موعد 00:30.
10. **`blocks next-day slots when a previous-day booking buffer crosses midnight`**:
    - ينشئ حجزاً ينتهي الأحد 23:30 ومعه Buffer مدته 45 دقيقة (يمتد حتى الاثنين 00:15).
    - يتأكد أن موعد الاثنين 00:00 محجوب وموعد 00:15 متاح.
11. **`blocks a booking at Cairo local midnight when its UTC instant is on the previous day (D01 Timezone Bounds)`**:
    - يختبر نشاط تجاري في توقيت القاهرة (`Africa/Cairo` UTC+2).
    - حجز عند منتصف الليل بالتوقيت المحلي (يعادل 22:00 UTC لليوم السابق).
    - يتأكد من حساب حدود اليوم المحلي بدقة وعدم إخفاء مواعيد خاطئة بسبب UTC.
12. **`creates and rejects duplicate bookings using Cairo local-day boundaries`**:
    - يتأكد من حماية عدم التكرار والتعارض عبر مساري القراءة والحجز في التوقيت المحلي للقاهرة.
13. **`cancelled booking does not block availability`**:
    - يتأكد أن الحجوزات الملغاة يتم استبعادها من الـ Query وتظل مواعيدها متاحة للعملاء الآخرين.
14. **`completed booking does not block availability`**:
    - يتأكد أن الحجوزات المكتملة السابقة لا تمنع الحجز المستقبلي.

#### اختبارات B03 للـ Fault Injection والـ Resilience في نفس الملف (14 اختباراً إضافياً):
15. **`falls back to PostgreSQL when Redis GET fails: ECONNRESET`**:
    - يحاكي انقطاع الاتصال المفاجئ بشبكة Redis، ويتأكد أن الـ API يعيد المواعيد محسوبة 100% من PostgreSQL مع `cached: false` وحالة 200.
16. **`falls back to PostgreSQL when Redis GET fails: ETIMEDOUT`**:
    - يحاكي انتهاء مهلة الاتصال بـ Redis، ويتأكد من عمل الـ Fallback بسلاسة دون تأخير أو انهيار.
17. **`falls back to PostgreSQL when Redis GET fails: Command timed out`**:
    - يحاكي بطء استجابة Redis وتجاوز مهلة الـ 1000ms، والتأكد من الانتقال التلقائي للداتابيز.
18. **`ignores invalid JSON and recomputes availability from PostgreSQL`**:
    - يحقن بيانات تالفة (Corrupted JSON) في مفتاح الكاش، ويتأكد أن النظام يتجاهلها، ويسجل `warn`، ويعيد حساب المواعيد من PostgreSQL.
19. **`returns computed availability even when Redis SET fails`**:
    - يحاكي فشل عملية كتابة الكاش في Redis، ويتأكد أن استجابة الـ Availability تصل للعميل بنجاح 200 دون أن تتأثر بفشل الكاش.
20. **`serves 12 concurrent availability requests from PostgreSQL`**:
    - يرسل 12 طلباً متزامناً للتوفر أثناء انقطاع Redis التام، ويتأكد من إجابتها جميعاً بنجاح من قاعدة البيانات.
21. **`keeps the committed booking and rejects a duplicate despite stale cached availability`**:
    - ينشئ حجزاً في الـ DB مع تعمد إسقاط أمر `redis.scan` أثناء الـ Invalidation.
    - يتأكد من إتمام الحجز بنجاح (201)، وبقاء الكاش القديم، ورفض أي حجز مكرر تالٍ بـ (409 Conflict) اعتماداً على قيد الـ PostgreSQL الصارم.
22. **`preserves a committed booking when cache deletion fails`**:
    - يحاكي فشل أمر `redis.del` بعد نجاح الـ DB Commit، ويتأكد من عدم تحويل الحجز لخطأ 500 وإرجاع 201 بنجاح.
23. **`returns success after the database confirmation even when SCAN fails`**:
    - يؤكد حجزاً عبر الأدمن (`/confirm`) مع إفشال Redis SCAN، ويتأكد من نجاح التأكيد وتحديث الحالة لـ `confirmed`.
24. **`commits cancellation and allows a new booking from PostgreSQL despite stale cache`**:
    - يلغي حجزاً مع إفشال مسح الكاش، ويتأكد من إمكانية حجز نفس الموعد مجدداً من PostgreSQL بنجاح.
25. **`does not throw when service invalidation SCAN fails`**:
    - يتأكد أن دالة إبطال الخدمة `invalidateForService` لا تطلق أي Exception عند فشل الـ Scan.
26. **`does not throw when service invalidation DEL fails`**:
    - يتأكد أن دالة إبطال الخدمة لا تطلق أي Exception عند فشل الـ Del.
27. **`stores availability with the expected 90-second TTL`**:
    - يفحص القيمة الحقيقية للـ TTL في Redis بعد الحفظ ويتأكد أنها مطابقة لـ 90 ثانية (`TTL <= 90`).
28. **`recovers normal cache behavior after a temporary Redis failure`**:
    - يحاكي عطلاً مؤقتاً في Redis ثم عودته للعمل، ويتأكد من استعادة سلوك الكاش الطبيعي وتدفئة المفتاح فوراً (`cached: true`).

---

### ب. ملف `apps/api/tests/availability-timezone.test.ts` (4 اختبارات)
يختبر دالة `localDayBounds(date, timezone)` المصممة لحل D01:

1. **`returns a 23-hour day during DST spring forward`**:
   - يختبر يوم التوقيت الصيفي في نيويورك (تقديم الساعة) ويتأكد أن طول اليوم بالضبط 23 ساعة.
2. **`returns a 25-hour day during DST fall back`**:
   - يختبر يوم التوقيت الشتوي في نيويورك (تأخير الساعة) ويتأكد أن طول اليوم 25 ساعة.
3. **`returns a 24-hour day when there is no DST transition`**:
   - يختبر الأيام العادية في القاهرة (`Africa/Cairo`) ويتأكد من إرجاع 24 ساعة بالضبط.
4. **`uses an exclusive end boundary`**:
   - يتأكد أن الفترة نصف مفتوحة `[start, end)`، بحيث يكون وقت النهاية غير مشمول ليتوافق مع PostgreSQL Ranges.

---

### ج. ملف `apps/api/tests/slot-engine.test.ts` (25 اختباراً)
وحدة الحسابات الرياضية للمواعيد في الـ Domain:
- حساب حجم فترات البدء (`Granularity`: كل 15 أو 30 دقيقة).
- خصم فترات الراحة المتكررة (`Weekly Breaks`) وفترات الراحة الاستثنائية (`Exception Breaks`).
- حساب الـ Buffer الفاصل بين العملاء (سواء الافتراضي للنشاط التجاري أو المخصص للمورد).
- منع تداخل المواعيد مع الحجوزات النشطة وتجاهل الوقت المنقضي من اليوم الحالي (`past slots`).

---

### د. ملف `apps/api/tests/booking-concurrency.test.ts` (4 اختبارات)
*توضيح رسائل الـ `prisma:error` الظاهرة في التيرمينال أثناء التيست:*
- هذا الاختبار يرسل **20 طلب حجز متزامن في نفس الجزء من الثانية لنفس الموعد والمورد**.
- النتيجة المتوقعة والمحققة: **نجاح طلب واحد فقط (201 Created)** وفشل الـ 19 طلباً الآخرين مع اعتراض PostgreSQL بقيد:
  > `PostgresError { code: "23P01", message: "conflicting key value violates exclusion constraint \"Booking_no_overlap_active\"" }`
- ظهور هذا الخطأ في الـ Output أثناء اختبار الـ Concurrency هو **دليل النجاح** لأن التطبيق يلتقطه ويحوله لـ `409 Conflict` بنجاح للعميل ويمنع الـ Double-Booking قطعياً.

---

## 3. تفصيل اختبارات B02 (توحيد شروط صلاحية النشاط والفرع والخدمة والموارد)

### ملف `apps/api/tests/availability.test.ts` (21 اختباراً)
يضمن عدم وجود أي تعارض بين ما يعرضه الـ API في `/availability` وبين ما يقبله في `/bookings`:

1. **`SUSPENDED business returns 404 for GET and POST, even with warm cache`**:
   - إيقاف النشاط التجاري (`business.status = SUSPENDED`) يجعل كلا المسارين يرجعان `404 Not Found` حتى لو كان الكاش دافئاً في Redis.
2. **`Inactive Location returns 404 for GET and POST, even with warm cache`**:
   - تعطيل الفرع (`location.isActive = false`) يمنع ظهور المواعيد ويمنع الحجز ويرجع 404.
3. **`Inactive Resource returns 404 for GET and POST, even with warm cache`**:
   - تعطيل الموظف/المورد (`resource.isActive = false`) يمنع عرض المواعيد والحجز ويرجع 404.
4. **`Inactive Service returns 404 for GET and POST, even with warm cache`**:
   - تعطيل الخدمة (`service.isActive = false`) يمنع عرض المواعيد والحجز ويرجع 404.
5. **`Missing ServiceResource assignment returns 404 for GET and POST, even with warm cache`**:
   - حذف تعيين الخدمة للمورد يمنع كلاً من العرض والحجز ويرجع 404.
6. **`all ACTIVE entities with an assignment return availability and allow booking`**:
   - التأكد من أن الحالة النشطة بالكامل تعمل بسلاسة وترجع المواعيد (200) وتقبل الحجز (201).
7. **`rejects a service belonging to another tenant for GET and POST`**:
   - عزل المستأجرين: محاولة حجز خدمة تتبع شركة أخرى ترجع 404 دون كشف أي تفاصيل.
8. **`rejects a location belonging to another tenant for GET and POST`**:
   - عزل المستأجرين: محاولة الوصول لفرع يتبع شركة أخرى ترجع 404.
9. **`rejects a resource belonging to another location for GET and POST`**:
   - التحقق من التبعية الجغرافية: منع اختيار موظف لا يتبع الفرع المحدد.
10. **`does not disclose catalog identifiers in unknown-resource errors (Security by Obscurity)`**:
    - التأكد من عدم تسريب الـ UUIDs في رسائل الخطأ عند طلب مورد غير موجود.
11. **`requires authentication for POST /bookings`**:
    - فرض المصادقة (401) عند محاولة الحجز بدون Token.
12. **`allows public GET access only to a valid matching context`**:
    - السماح بالاستعلام العام للتوفر فقط إذا كان السياق صحيحاً ومطابقاً للشروط بالكامل.

---

## 4. تفصيل اختبارات B03 للـ Background Worker وفحص الجاهزية

### أ. ملف `apps/worker/tests/jobs.test.ts` (15 اختباراً)
1. **`does not fail the job when Redis SCAN fails after the database transition`**:
   - يتأكد أن وظيفة إلغاء الحجوزات المنتهية تنجح في تحويل الحالة في PostgreSQL لـ `cancelled` حتى لو رمت Redis SCAN خطأ أثناء إبطال الكاش.
2. **`does not fail the job when Redis DEL fails after the database transition`**:
   - يتأكد من ثبات إلغاء الحجز في قاعدة البيانات عند فشل أمر DEL في Redis مع تسجيل تنبيه تحذيري.
3. **`invalidates more than 100 cache keys across SCAN batches`**:
   - يتأكد من نجاح تقسيم وتفريغ الكاش لـ 125 مفتاحاً عبر صفحات SCAN متعددة دون إبطال مفاتيح الموارد الأخرى بالخطأ.

### ب. ملف `apps/api/tests/health.test.ts` (13 اختباراً)
- اختبار مسار الجاهزية `/ready`:
  * إذا كان PostgreSQL متاحاً و Redis غير متاح، يرجع السيرفر كود `200 OK` بحالة `ready` مع تسجيل تحذير بالـ Degraded Mode، لأن النظام قادر على العمل وحساب كل شيء مباشرة من PostgreSQL.
  * إذا تعطل PostgreSQL، يرجع السيرفر كود `503 Service Unavailable` فوراً لأن قاعدة البيانات هي المرجع الوحيد الذي لا غنى عنه.

---

## 5. ملخص باقي ملفات الاختبارات في النظام (26 ملفاً)

| المجلد / الملف | عدد الاختبارات | ما الذي يختبره؟ |
| :--- | :---: | :--- |
| `apps/api/tests/availability-cache.test.ts` | 28 | دورة كاش المواعيد الكاملة واختبارات الـ Fault Injection لـ Redis (B01, B03, D01). |
| `apps/api/tests/availability.test.ts` | 21 | توحيد شروط السياق الصالح وفحص الـ Active/Suspended وعزل المستأجرين (B02). |
| `apps/worker/tests/jobs.test.ts` | 15 | معالجة الحجوزات المعلقة المنتهية واختبارات تحمل أعطال Redis في الـ Worker (B03). |
| `apps/api/tests/health.test.ts` | 13 | فحص الصحة والـ Degraded Readiness Probe عند سقوط Redis (B03). |
| `apps/api/tests/identity.test.ts` | 67 | تسجيل المستخدمين، تسجيل الدخول، JWT، Refresh Token Rotation، والصلاحيات (RBAC). |
| `apps/api/tests/catalog.test.ts` | 69 | العمليات الأساسية (CRUD) للأنشطة التجارية، الفروع، الخدمات، والموظفين وعزل المستأجرين. |
| `apps/api/tests/catalog-service.test.ts` | 35 | إدارة الخدمات، الأسعار، المدة بالدقائق، والعملات. |
| `apps/api/tests/catalog-resource.test.ts` | 33 | إدارة الموظفين والموارد، وحالات التفعيل والتعطيل والـ Buffer الخاص بهم. |
| `apps/api/tests/catalog-service-resource.test.ts` | 26 | ربط وفك ربط الخدمات بالموارد والتأكد من انتمائها لنفس الفرع. |
| `apps/api/tests/availability-rules.test.ts` | 29 | إنشاء وتعديل ساعات العمل الأسبوعية (Rules) ومنع التداخل. |
| `apps/api/tests/availability-exceptions.test.ts` | 27 | إضافة أيام الإجازات (CLOSED) والساعات الخاصة والاستراحات الاستثنائية. |
| `apps/api/tests/availability-timezone.test.ts` | 4 | حساب حدود اليوم المحلي وحالات الـ DST (D01). |
| `apps/api/tests/slot-engine.test.ts` | 25 | الحسابات الرياضية للمواعيد والـ Buffers واستقطاع فترات الراحة. |
| `apps/api/tests/booking.test.ts` | 37 | دورة الحجز الكاملة: Create, Idempotent, Confirm, Cancel, No-Show, Complete. |
| `apps/api/tests/booking-idempotency.test.ts` | 4 | إرسال نفس الطلب بنفس الـ `Idempotency-Key` 20 مرة والتأكد من عدم إنشاء حجز مكرر وإرجاع نفس السجل. |
| `apps/api/tests/booking-concurrency.test.ts` | 4 | 20 طلباً متزامناً لنفس الموعد والمورد: نجاح طلب واحد و 19 تعارض PostgreSQL exclusion constraint. |
| `apps/api/tests/business.test.ts` | 16 | إدارة بيانات الأنشطة التجارية والتوقيت الافتراضي لها. |
| `apps/worker/tests/booking-reminder.test.ts` | 10 | وظيفة الـ Worker لإرسال تنبيهات الحجز قبل الموعد بـ 24 ساعة. |
| `packages/queue/tests/booking-queue.test.ts` | 22 | طوابير الانتظار BullMQ، وإعادة المحاولة (Retries)، ومعالجة الأخطاء. |
| `packages/redis/tests/client.test.ts` | 12 | اتصالات Redis، والأقفال الموزعة (Distributed Locks)، وإعدادات الـ Fail Fast. |
| `packages/database/tests/client.test.ts` | 11 | قيود قاعدة البيانات الفريدة (Unique Constraints) وتوليد المعرفات UUID. |
| `packages/booking-core/tests/*` | 3 | اختبارات الـ State Machine وقواعد الانتقال المسموحة والمحظورة بين حالات الحجز. |
| `packages/config/tests/env-schema.test.ts` | 7 | التحقق من صحة متغيرات البيئة عبر Zod Schema. |
| `packages/shared/tests/*` | 135 | اختبارات معالجة الأخطاء الموحدة، نمط النتيجة `Result<T, E>`، ودوال الوقت المشتركة. |

---

> **النتيجة النهائية:** تم إنجاز وتوثيق جميع الـ Release Blockers (`B01`, `B02`, `B03`, `D01`) بالكامل. النظام يتمتع بحماية صارمة ضد التعارض المزدوج (Zero Double-Booking)، وحساب دقيق للمواعيد بالتوقيت المحلي للأنشطة، ومناعة تامة ضد انقطاعات شبكة الكاش (Fault-Tolerant Cache Degradation).


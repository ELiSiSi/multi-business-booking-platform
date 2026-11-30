#Requires -Version 5.1
#
# 14 - Live concurrency storm, buffer race, idempotency race,
#      catalog cache invalidation, strict validation, and security checks.
#
# Supports standalone execution AND execution inside run-all.ps1.
#

$standalone = -not (
    Get-Command -Name Assert-Status -ErrorAction SilentlyContinue
)

if ($standalone) {
    . "$PSScriptRoot/_helpers.ps1"
    $resolvedUrl = Resolve-DefaultBaseUrl
    Initialize-Smoke -BaseUrl $resolvedUrl
}

Write-Section "14. Concurrency Storm, Security & Regression E2E"

# Ensure Admin + Customer credentials exist when run standalone.
if (-not $Global:Smoke.AdminAuth -or $Global:Smoke.AdminAuth.Count -eq 0) {
    $adminLogin = Invoke-Api -Method POST -Path "/api/v1/auth/login" -Body @{
        email    = $Global:Smoke.AdminEmail
        password = $Global:Smoke.AdminPassword
    }
    Assert-Status "Standalone admin login (200)" $adminLogin.StatusCode 200
    if ($adminLogin.StatusCode -ne 200) { return }
    $Global:Smoke.AdminToken = $adminLogin.Body.accessToken
    $Global:Smoke.AdminAuth = @{ Authorization = "Bearer $($Global:Smoke.AdminToken)" }
}

if (-not $Global:Smoke.CustomerAuth -or $Global:Smoke.CustomerAuth.Count -eq 0) {
    $custStamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $custEmail = "conc-cust-$custStamp@test.local"
    $custPass = "CustomerPass!123"
    $reg = Invoke-Api -Method POST -Path "/api/v1/auth/register" -Body @{
        email    = $custEmail
        password = $custPass
        fullName = "Concurrency Smoke Customer"
    }
    Assert-Status "Standalone customer register (201)" $reg.StatusCode 201
    if ($reg.StatusCode -ne 201) { return }
    $Global:Smoke.CustomerToken = $reg.Body.accessToken
    $Global:Smoke.CustomerAuth = @{ Authorization = "Bearer $($Global:Smoke.CustomerToken)" }
    $Global:Smoke.CustomerEmail = $custEmail
}

$auth = $Global:Smoke.AdminAuth
$custAuth = $Global:Smoke.CustomerAuth
$stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

$bizId = $null
$locId = $null
$svcId = $null
$resAId = $null
$resBId = $null
$createdBookingIds = New-Object System.Collections.Generic.List[string]
$createdBookingAuths = @{}

try {
    # -------------------------------------------------------------
    # 0. Create isolated fixture (Business, Location, Service, 2 Resources, Rules)
    # -------------------------------------------------------------
    $bizResp = Invoke-Api -Method POST -Path "/businesses" -Headers $auth -Body @{
        name                   = "Concurrency E2E Biz $stamp"
        timezone               = "UTC"
        slotGranularityMinutes = 15
        defaultBufferMinutes   = 0
    }
    Assert-Status "Create isolated concurrency business (201)" $bizResp.StatusCode 201
    if ($bizResp.StatusCode -ne 201) { return }
    $bizId = $bizResp.Body.data.id

    $locResp = Invoke-Api -Method POST -Path "/businesses/$bizId/locations" -Headers $auth -Body @{
        name     = "Concurrency-Loc"
        timezone = "UTC"
    }
    Assert-Status "Create isolated concurrency location (201)" $locResp.StatusCode 201
    if ($locResp.StatusCode -ne 201) { return }
    $locId = $locResp.Body.data.id

    $svcResp = Invoke-Api -Method POST -Path "/businesses/$bizId/locations/$locId/services" -Headers $auth -Body @{
        name            = "Concurrency-30m"
        durationMinutes = 30
        priceCents      = 10000
        currency        = "USD"
    }
    Assert-Status "Create isolated concurrency service (201)" $svcResp.StatusCode 201
    if ($svcResp.StatusCode -ne 201) { return }
    $svcId = $svcResp.Body.data.id

    $resAResp = Invoke-Api -Method POST -Path "/businesses/$bizId/locations/$locId/resources" -Headers $auth -Body @{
        name          = "Res-ZeroBuffer"
        bufferMinutes = 0
    }
    Assert-Status "Create Resource A (buffer=0) (201)" $resAResp.StatusCode 201
    if ($resAResp.StatusCode -ne 201) { return }
    $resAId = $resAResp.Body.data.id

    $resBResp = Invoke-Api -Method POST -Path "/businesses/$bizId/locations/$locId/resources" -Headers $auth -Body @{
        name          = "Res-Buffer15"
        bufferMinutes = 15
    }
    Assert-Status "Create Resource B (buffer=15) (201)" $resBResp.StatusCode 201
    if ($resBResp.StatusCode -ne 201) { return }
    $resBId = $resBResp.Body.data.id

    $assignA = Invoke-Api -Method POST -Path "/businesses/$bizId/locations/$locId/services/$svcId/resources/$resAId" -Headers $auth
    Assert-Status "Assign Resource A to Service (201)" $assignA.StatusCode 201

    $assignB = Invoke-Api -Method POST -Path "/businesses/$bizId/locations/$locId/services/$svcId/resources/$resBId" -Headers $auth
    Assert-Status "Assign Resource B to Service (201)" $assignB.StatusCode 201

    foreach ($rId in @($resAId, $resBId)) {
        for ($weekday = 1; $weekday -le 7; $weekday++) {
            $r = Invoke-Api -Method POST `
                -Path "/businesses/$bizId/locations/$locId/resources/$rId/availability-rules" `
                -Headers $auth `
                -Body @{
                    weekday   = $weekday
                    type      = "OPEN"
                    startTime = "08:00"
                    endTime   = "20:00"
                }
            if ($r.StatusCode -ne 201) {
                Assert-Status "Create weekly rule weekday $weekday (201)" $r.StatusCode 201
                return
            }
        }
    }

    # -------------------------------------------------------------
    # A. 10 Simultaneous Booking Requests on the EXACT SAME Slot
    # -------------------------------------------------------------
    $stormDate = "2031-08-12"
    $stormSlot = "${stormDate}T10:00:00.000Z"

    $stormRequests = @()
    for ($i = 1; $i -le 10; $i++) {
        $stormRequests += @{
            Method  = "POST"
            Path    = "/bookings"
            Headers = $custAuth
            Body    = @{
                businessId = $bizId
                locationId = $locId
                resourceId = $resAId
                serviceId  = $svcId
                startAt    = $stormSlot
            }
        }
    }

    $stormWatch = [System.Diagnostics.Stopwatch]::StartNew()
    $stormResults = Invoke-ConcurrentApi -Requests $stormRequests
    $stormWatch.Stop()

    $storm201 = @($stormResults | Where-Object { $_.StatusCode -eq 201 })
    $storm409 = @($stormResults | Where-Object { $_.StatusCode -eq 409 })
    $stormOther = @($stormResults | Where-Object { $_.StatusCode -notin @(201, 409) })

    Write-Info "10-way same-slot storm completed in $([math]::Round($stormWatch.Elapsed.TotalMilliseconds, 1)) ms (201=$($storm201.Count), 409=$($storm409.Count), other=$($stormOther.Count))"

    Assert-True "10 simultaneous requests for same slot: exactly 1 succeeds (201)" ($storm201.Count -eq 1)
    Assert-True "10 simultaneous requests for same slot: 9 fail with conflict (409)" ($storm409.Count -eq 9)
    Assert-True "10 simultaneous requests for same slot: 0 unexpected/5xx status codes" ($stormOther.Count -eq 0)

    foreach ($win in $storm201) {
        if ($win.Body.data.id) {
            $id = [string]$win.Body.data.id
            $createdBookingIds.Add($id)
            $createdBookingAuths[$id] = $custAuth
        }
    }

    $availAfterStorm = Invoke-Api -Method GET -Path "/businesses/$bizId/locations/$locId/resources/$resAId/services/$svcId/availability?date=$stormDate"
    Assert-Status "GET availability after 10-way booking storm (200)" $availAfterStorm.StatusCode 200
    if ($availAfterStorm.StatusCode -eq 200) {
        $starts = @($availAfterStorm.Body.data.slots | ForEach-Object { $_.startAt })
        Assert-True "Booked slot is absent from availability after 10-way storm" ($starts -notcontains $stormSlot)
    }

    # -------------------------------------------------------------
    # B. Buffer Boundary Concurrency Race (Resource B, bufferMinutes = 15)
    # -------------------------------------------------------------
    $bufAnchor = Invoke-Api -Method POST -Path "/bookings" -Headers $auth -Body @{
        businessId = $bizId
        locationId = $locId
        resourceId = $resBId
        serviceId  = $svcId
        startAt    = "${stormDate}T10:00:00.000Z"
    }
    Assert-Status "Buffer race: anchor booking 10:00-10:30 (+15m buffer) (201)" $bufAnchor.StatusCode 201
    if ($bufAnchor.StatusCode -eq 201) {
        $id = [string]$bufAnchor.Body.data.id
        $createdBookingIds.Add($id)
        $createdBookingAuths[$id] = $auth
    }

    $boundarySlots = @(
        "${stormDate}T10:15:00.000Z",
        "${stormDate}T10:30:00.000Z",
        "${stormDate}T10:40:00.000Z",
        "${stormDate}T10:45:00.000Z"
    )

    $bufRequests = @()
    foreach ($s in $boundarySlots) {
        $bufRequests += @{
            Method  = "POST"
            Path    = "/bookings"
            Headers = $auth
            Body    = @{
                businessId = $bizId
                locationId = $locId
                resourceId = $resBId
                serviceId  = $svcId
                startAt    = $s
            }
        }
    }

    $bufResults = Invoke-ConcurrentApi -Requests $bufRequests
    Assert-Status "Buffer race: 10:15 inside booking -> 409" $bufResults[0].StatusCode 409
    Assert-Status "Buffer race: 10:30 inside 15m trailing buffer -> 409" $bufResults[1].StatusCode 409
    Assert-Status "Buffer race: 10:40 inside 15m trailing buffer -> 409" $bufResults[2].StatusCode 409
    Assert-Status "Buffer race: 10:45 exact half-open boundary allowed -> 201" $bufResults[3].StatusCode 201

    if ($bufResults[3].StatusCode -eq 201 -and $bufResults[3].Body.data.id) {
        $id = [string]$bufResults[3].Body.data.id
        $createdBookingIds.Add($id)
        $createdBookingAuths[$id] = $auth
    }

    # -------------------------------------------------------------
    # C. 10 Simultaneous Idempotency Requests (Same Key, Same Payload)
    # -------------------------------------------------------------
    $idemKey = "smoke-conc-idem-$stamp"
    $idemSlot = "${stormDate}T14:00:00.000Z"
    $idemRequests = @()

    for ($i = 1; $i -le 10; $i++) {
        $idemRequests += @{
            Method  = "POST"
            Path    = "/bookings"
            Headers = ($auth + @{ "Idempotency-Key" = $idemKey })
            Body    = @{
                businessId = $bizId
                locationId = $locId
                resourceId = $resAId
                serviceId  = $svcId
                startAt    = $idemSlot
            }
        }
    }

    $idemResults = Invoke-ConcurrentApi -Requests $idemRequests
    $idem201 = @($idemResults | Where-Object { $_.StatusCode -eq 201 })
    $idemOther = @($idemResults | Where-Object { $_.StatusCode -ne 201 })
    $idemIds = @($idem201 | ForEach-Object { [string]$_.Body.data.id } | Select-Object -Unique)

    Assert-True "10 simultaneous identical idempotent requests: all 10 succeed (201)" ($idem201.Count -eq 10)
    Assert-True "10 simultaneous identical idempotent requests: 0 errors" ($idemOther.Count -eq 0)
    Assert-True "10 simultaneous identical idempotent requests: single booking ID returned" ($idemIds.Count -eq 1)

    if ($idemIds.Count -ge 1) {
        $createdBookingIds.Add($idemIds[0])
        $createdBookingAuths[$idemIds[0]] = $auth
    }

    # Reusing the same Idempotency-Key with a DIFFERENT payload must conflict (409).
    $idemConflict = Invoke-Api -Method POST -Path "/bookings" `
        -Headers ($auth + @{ "Idempotency-Key" = $idemKey }) `
        -Body @{
            businessId = $bizId
            locationId = $locId
            resourceId = $resAId
            serviceId  = $svcId
            startAt    = "${stormDate}T15:00:00.000Z"
        }
    Assert-Status "Same Idempotency-Key + different payload rejected (409)" $idemConflict.StatusCode 409

    # -------------------------------------------------------------
    # D. Catalog Cache Invalidation (Business, Location, Assignment)
    # -------------------------------------------------------------
    $availCacheUrl = "/businesses/$bizId/locations/$locId/resources/$resAId/services/$svcId/availability?date=2031-08-19"
    $null = Invoke-Api -Method GET -Path $availCacheUrl
    $warmCache = Invoke-Api -Method GET -Path $availCacheUrl
    Assert-True "Cache warmed before catalog updates" ($warmCache.StatusCode -eq 200 -and $warmCache.Body.data.cached -eq $true)

    $patchBiz = Invoke-Api -Method PATCH -Path "/businesses/$bizId" -Headers $auth -Body @{
        slotGranularityMinutes = 60
    }
    Assert-Status "PATCH business slotGranularityMinutes (200)" $patchBiz.StatusCode 200

    $afterBizPatch = Invoke-Api -Method GET -Path $availCacheUrl
    Assert-True "Business update invalidates availability cache (cached=false)" ($afterBizPatch.StatusCode -eq 200 -and $afterBizPatch.Body.data.cached -eq $false)

    # Re-warm and update Location timezone.
    $null = Invoke-Api -Method GET -Path $availCacheUrl
    $patchLoc = Invoke-Api -Method PATCH -Path "/businesses/$bizId/locations/$locId" -Headers $auth -Body @{
        timezone = "Africa/Cairo"
    }
    Assert-Status "PATCH location timezone (200)" $patchLoc.StatusCode 200

    $afterLocPatch = Invoke-Api -Method GET -Path $availCacheUrl
    Assert-True "Location timezone update invalidates cache and updates timezone" (
        $afterLocPatch.StatusCode -eq 200 -and
        $afterLocPatch.Body.data.cached -eq $false -and
        $afterLocPatch.Body.data.timezone -eq "Africa/Cairo"
    )

    # -------------------------------------------------------------
    # E. Strict Calendar Dates, Cursor Hardening & Auth Security
    # -------------------------------------------------------------
    $badRuleCreate = Invoke-Api -Method POST `
        -Path "/businesses/$bizId/locations/$locId/resources/$resAId/availability-rules" `
        -Headers $auth `
        -Body @{
            weekday       = 2
            type          = "OPEN"
            startTime     = "09:00"
            endTime       = "17:00"
            effectiveFrom = "2027-02-31"
        }
    Assert-Status "Impossible effectiveFrom 2027-02-31 rejected (400)" $badRuleCreate.StatusCode 400

    $badExcCreate = Invoke-Api -Method POST `
        -Path "/businesses/$bizId/locations/$locId/resources/$resAId/availability-exceptions" `
        -Headers $auth `
        -Body @{
            date = "2027-02-31"
            type = "CLOSED"
        }
    Assert-Status "Impossible exception date 2027-02-31 rejected (400)" $badExcCreate.StatusCode 400

    $badDateCursor = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"createdAt":"2027-02-31T10:00:00.000Z","id":"00000000-0000-0000-0000-000000000000"}')).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $badCursorResp = Invoke-Api -Method GET -Path "/bookings/mine?cursor=$([uri]::EscapeDataString($badDateCursor))" -Headers $custAuth
    Assert-Status "Invalid-date cursor rejected cleanly (400)" $badCursorResp.StatusCode 400
    Assert-True "Invalid-date cursor error code is INVALID_CURSOR" ($badCursorResp.Body.error.code -eq "INVALID_CURSOR")

    $badUuidCursor = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"createdAt":"2026-11-30T10:00:00.000Z","id":"not-a-uuid"}')).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $badUuidCursorResp = Invoke-Api -Method GET -Path "/businesses/$bizId/bookings?cursor=$([uri]::EscapeDataString($badUuidCursor))" -Headers $auth
    Assert-Status "Invalid-UUID cursor rejected cleanly (400)" $badUuidCursorResp.StatusCode 400

    # Auth schema & header hardening checks.
    $badEmailLogin = Invoke-Api -Method POST -Path "/api/v1/auth/login" -Body @{
        email    = "not-an-email"
        password = "Password123!"
    }
    Assert-Status "Invalid email format on login rejected (400)" $badEmailLogin.StatusCode 400

    $extraFieldReg = Invoke-Api -Method POST -Path "/api/v1/auth/register" -Body @{
        email    = "extra-$stamp@test.local"
        password = "Password123!"
        fullName = "Extra Field"
        role     = "admin"
    }
    Assert-Status "Extra field on register rejected (additionalProperties=false -> 400)" $extraFieldReg.StatusCode 400

    $meHeaders = Invoke-Api -Method GET -Path "/api/v1/auth/me" -Headers $auth
    Assert-Status "GET /api/v1/auth/me (200)" $meHeaders.StatusCode 200
    $cacheCtrl = Get-HeaderValue -Headers $meHeaders.Headers -Name "Cache-Control"
    Assert-True "Auth response includes Cache-Control: no-store" ($cacheCtrl -match 'no-store')

    # Cross-tenant / role isolation checks.
    $custListBizBookings = Invoke-Api -Method GET -Path "/businesses/$bizId/bookings" -Headers $custAuth
    Assert-Status "Customer cannot list business bookings (403)" $custListBizBookings.StatusCode 403
}
finally {
    foreach ($bId in $createdBookingIds) {
        $bAuth = $createdBookingAuths[$bId]
        if ($bAuth) {
            $null = Invoke-Api -Method POST -Path "/bookings/$bId/cancel" -Headers $bAuth -Body @{
                reason = "Concurrency E2E smoke cleanup"
            }
        }
    }

    if ($bizId -and $locId -and $svcId -and $resAId) {
        $null = Invoke-Api -Method DELETE -Path "/businesses/$bizId/locations/$locId/services/$svcId/resources/$resAId" -Headers $auth
    }
    if ($bizId -and $locId -and $svcId -and $resBId) {
        $null = Invoke-Api -Method DELETE -Path "/businesses/$bizId/locations/$locId/services/$svcId/resources/$resBId" -Headers $auth
    }
}

if ($standalone) {
    Print-SmokeSummary
}

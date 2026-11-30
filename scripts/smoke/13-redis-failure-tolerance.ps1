#Requires -Version 5.1

# ============================================================
# 13. Redis Failure Tolerance (B03)
#
# Real Redis container failure injection.
# Tests:
#   - /ready with Redis UP and DOWN
#   - PostgreSQL availability fallback
#   - Booking creation after PostgreSQL commit while Redis is DOWN
#   - Idempotency replay during Redis outage
#   - Same key / different payload conflict
#   - Database remains the source of truth
#   - Redis recovery
#
# IMPORTANT:
#   This script temporarily stops the Docker Compose Redis service.
#   Redis is ALWAYS restarted in finally if this script stopped it.
# ============================================================

$standalone = -not (
    Get-Command -Name Assert-Status -ErrorAction SilentlyContinue
)

if ($standalone) {
    . "$PSScriptRoot/_helpers.ps1"
    Initialize-Smoke
}

function Test-B03SlotAvailable {
    param(
        $AvailabilityResponse,
        [string]$StartAt
    )

    if (
        $null -eq $AvailabilityResponse.Body -or
        $null -eq $AvailabilityResponse.Body.data -or
        $null -eq $AvailabilityResponse.Body.data.slots
    ) {
        return $false
    }

    $target = [DateTimeOffset]::Parse($StartAt).UtcDateTime

    foreach ($slot in @($AvailabilityResponse.Body.data.slots)) {
        if ($null -eq $slot.startAt) {
            continue
        }

        try {
            $actual = [DateTimeOffset]::Parse(
                [string]$slot.startAt
            ).UtcDateTime

            if ($actual.Ticks -eq $target.Ticks) {
                return $true
            }
        }
        catch {
            continue
        }
    }

    return $false
}

function Invoke-B03RedisFailureToleranceSmoke {

    $ErrorActionPreference = "Stop"

    $repoRoot = [System.IO.Path]::GetFullPath(
        (Join-Path $PSScriptRoot "..\..")
    )

    $locationPushed = $false
    $redisStopped = $false

    $businessId = $null
    $locationId = $null
    $serviceId = $null
    $resourceId = $null
    $bookingId = $null

    try {

        Push-Location $repoRoot
        $locationPushed = $true

        Write-Section "13. Redis Failure Tolerance (B03)"

        Write-Info "API: $($Global:Smoke.BaseUrl)"
        Write-Info "Testing real Docker Redis outage."

        # ----------------------------------------------------
        # 1. Docker availability
        # ----------------------------------------------------

        $docker = Get-Command docker -ErrorAction SilentlyContinue

        if ($null -eq $docker) {
            Assert-True "Docker CLI available" $false
            return
        }

        Assert-True "Docker CLI available" $true

        # ----------------------------------------------------
        # 2. Initial API readiness
        # ----------------------------------------------------

        $readyBefore = Invoke-Api `
            -Method GET `
            -Path "/ready"

        Assert-Status `
            "GET /ready before Redis outage" `
            $readyBefore.StatusCode `
            200

        Assert-True `
            "API is ready before Redis outage" `
            ($readyBefore.Body.status -eq "ready")

        Assert-True `
            "PostgreSQL is healthy before outage" `
            ($readyBefore.Body.checks.postgres -eq $true)

        Assert-True `
            "Redis is healthy before outage" `
            ($readyBefore.Body.checks.redis -eq $true)

        if (
            $readyBefore.StatusCode -ne 200 -or
            $readyBefore.Body.checks.redis -ne $true
        ) {
            Write-Info "Redis must be running before this test."
            return
        }

        # ----------------------------------------------------
        # 3. Login admin
        # ----------------------------------------------------

        $adminLogin = Invoke-Api `
            -Method POST `
            -Path "/api/v1/auth/login" `
            -Body @{
                email    = $Global:Smoke.AdminEmail
                password = $Global:Smoke.AdminPassword
            }

        Assert-Status `
            "Admin login" `
            $adminLogin.StatusCode `
            200

        if (
            $adminLogin.StatusCode -ne 200 -or
            [string]::IsNullOrWhiteSpace(
                [string]$adminLogin.Body.accessToken
            )
        ) {
            return
        }

        $adminAuth = @{
            Authorization = "Bearer $($adminLogin.Body.accessToken)"
        }

        # ----------------------------------------------------
        # 4. Create dedicated customer
        # ----------------------------------------------------

        $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

        $customerEmail = "b03-redis-$stamp@test.local"
        $customerPassword = "TestPassword!123"

        $register = Invoke-Api `
            -Method POST `
            -Path "/api/v1/auth/register" `
            -Body @{
                email    = $customerEmail
                password = $customerPassword
                fullName = "B03 Redis Smoke Customer"
            }

        Assert-Status `
            "Register B03 customer" `
            $register.StatusCode `
            201

        if ($register.StatusCode -ne 201) {
            return
        }

        $customerLogin = Invoke-Api `
            -Method POST `
            -Path "/api/v1/auth/login" `
            -Body @{
                email    = $customerEmail
                password = $customerPassword
            }

        Assert-Status `
            "B03 customer login" `
            $customerLogin.StatusCode `
            200

        if (
            $customerLogin.StatusCode -ne 200 -or
            [string]::IsNullOrWhiteSpace(
                [string]$customerLogin.Body.accessToken
            )
        ) {
            return
        }

        $customerAuth = @{
            Authorization = "Bearer $($customerLogin.Body.accessToken)"
        }

        # ----------------------------------------------------
        # 5. Create isolated booking environment
        # ----------------------------------------------------

        $business = Invoke-Api `
            -Method POST `
            -Path "/businesses" `
            -Headers $adminAuth `
            -Body @{
                name     = "B03 Redis Smoke $stamp"
                timezone = "UTC"
            }

        Assert-Status `
            "Create B03 business" `
            $business.StatusCode `
            201

        if ($business.StatusCode -ne 201) {
            return
        }

        $businessId = $business.Body.data.id

        $location = Invoke-Api `
            -Method POST `
            -Path "/businesses/$businessId/locations" `
            -Headers $adminAuth `
            -Body @{
                name = "B03 Redis Location"
            }

        Assert-Status `
            "Create B03 location" `
            $location.StatusCode `
            201

        if ($location.StatusCode -ne 201) {
            return
        }

        $locationId = $location.Body.data.id

        $service = Invoke-Api `
            -Method POST `
            -Path "/businesses/$businessId/locations/$locationId/services" `
            -Headers $adminAuth `
            -Body @{
                name            = "B03 Redis Service"
                durationMinutes = 30
                priceCents      = 5000
            }

        Assert-Status `
            "Create B03 service" `
            $service.StatusCode `
            201

        if ($service.StatusCode -ne 201) {
            return
        }

        $serviceId = $service.Body.data.id

        $resource = Invoke-Api `
            -Method POST `
            -Path "/businesses/$businessId/locations/$locationId/resources" `
            -Headers $adminAuth `
            -Body @{
                name          = "B03 Redis Resource"
                bufferMinutes = 0
            }

        Assert-Status `
            "Create B03 resource" `
            $resource.StatusCode `
            201

        if ($resource.StatusCode -ne 201) {
            return
        }

        $resourceId = $resource.Body.data.id

        $assignment = Invoke-Api `
            -Method POST `
            -Path "/businesses/$businessId/locations/$locationId/services/$serviceId/resources/$resourceId" `
            -Headers $adminAuth

        Assert-Status `
            "Assign B03 service to resource" `
            $assignment.StatusCode `
            201

        if ($assignment.StatusCode -ne 201) {
            return
        }

        # ----------------------------------------------------
        # 6. Create OPEN rules for every weekday
        # ----------------------------------------------------

        $rulesPath = "/businesses/$businessId/locations/$locationId/resources/$resourceId/availability-rules"

        $rulesCreated = $true

        foreach ($weekday in 1..7) {

            $rule = Invoke-Api `
                -Method POST `
                -Path $rulesPath `
                -Headers $adminAuth `
                -Body @{
                    weekday   = $weekday
                    type      = "OPEN"
                    startTime = "00:00"
                    endTime   = "23:59"
                }

            Assert-Status `
                "Create B03 availability rule (weekday=$weekday)" `
                $rule.StatusCode `
                201

            if ($rule.StatusCode -ne 201) {
                $rulesCreated = $false
                break
            }
        }

        if (-not $rulesCreated) {
            return
        }

        # ----------------------------------------------------
        # 7. Prepare a future booking slot
        # ----------------------------------------------------

        $bookingDate = [DateTime]::UtcNow.Date.AddDays(14)

        $dateText = $bookingDate.ToString(
            "yyyy-MM-dd",
            [System.Globalization.CultureInfo]::InvariantCulture
        )

        $startAt = "${dateText}T10:00:00.000Z"
        $alternateStartAt = "${dateText}T10:30:00.000Z"

        $startPath = "/businesses/$businessId/locations/$locationId/resources/$resourceId/services/$serviceId/availability?date=$dateText"

        $bookingBody = @{
            businessId = $businessId
            locationId = $locationId
            resourceId = $resourceId
            serviceId  = $serviceId
            startAt    = $startAt
        }

        $alternateBookingBody = @{
            businessId = $businessId
            locationId = $locationId
            resourceId = $resourceId
            serviceId  = $serviceId
            startAt    = $alternateStartAt
        }

        $idempotencyKey = "b03-redis-$stamp"

        # ----------------------------------------------------
        # 8. Warm availability cache before outage
        # ----------------------------------------------------

        $availabilityFirst = Invoke-Api `
            -Method GET `
            -Path $startPath

        Assert-Status `
            "Availability before outage" `
            $availabilityFirst.StatusCode `
            200

        if ($availabilityFirst.StatusCode -ne 200) {
            return
        }

        Assert-True `
            "First availability response is uncached" `
            ($availabilityFirst.Body.data.cached -eq $false)

        Assert-True `
            "10:00 slot is initially available" `
            (Test-B03SlotAvailable $availabilityFirst $startAt)

        $availabilitySecond = Invoke-Api `
            -Method GET `
            -Path $startPath

        Assert-Status `
            "Second availability request before outage" `
            $availabilitySecond.StatusCode `
            200

        Assert-True `
            "Second availability response is cached" `
            ($availabilitySecond.Body.data.cached -eq $true)

        if ($availabilitySecond.StatusCode -ne 200) {
            return
        }

        # ----------------------------------------------------
        # 9. Stop Redis container
        # ----------------------------------------------------

        Write-Info "Stopping Docker Compose Redis service..."

        & docker compose stop redis

        $stopExitCode = $LASTEXITCODE

        Assert-Status `
            "Docker Compose stop Redis" `
            $stopExitCode `
            0

        if ($stopExitCode -ne 0) {
            return
        }

        $redisStopped = $true

        Start-Sleep -Seconds 2

        # ----------------------------------------------------
        # 10. /ready must remain READY
        # ----------------------------------------------------

        $readyDown = Invoke-Api `
            -Method GET `
            -Path "/ready"

        Assert-Status `
            "GET /ready while Redis is DOWN" `
            $readyDown.StatusCode `
            200

        Assert-True `
            "API remains ready while Redis is DOWN" `
            ($readyDown.Body.status -eq "ready")

        Assert-True `
            "PostgreSQL remains healthy while Redis is DOWN" `
            ($readyDown.Body.checks.postgres -eq $true)

        Assert-True `
            "Redis is reported unhealthy while stopped" `
            ($readyDown.Body.checks.redis -eq $false)

        # ----------------------------------------------------
        # 11. Availability must fall back to PostgreSQL
        # ----------------------------------------------------

        $availabilityDown = Invoke-Api `
            -Method GET `
            -Path $startPath

        Assert-Status `
            "Availability during Redis outage" `
            $availabilityDown.StatusCode `
            200

        if ($availabilityDown.StatusCode -eq 200) {

            Assert-True `
                "Availability uses PostgreSQL fallback" `
                ($availabilityDown.Body.data.cached -eq $false)

            Assert-True `
                "10:00 slot remains available from PostgreSQL" `
                (Test-B03SlotAvailable $availabilityDown $startAt)
        }

        # ----------------------------------------------------
        # 12. Create booking while Redis is DOWN
        # ----------------------------------------------------

        $firstBooking = Invoke-Api `
            -Method POST `
            -Path "/bookings" `
            -Headers ($customerAuth + @{
                "Idempotency-Key" = $idempotencyKey
            }) `
            -Body $bookingBody

        Assert-Status `
            "Create booking while Redis is DOWN" `
            $firstBooking.StatusCode `
            201

        if (
            $firstBooking.StatusCode -ne 201 -or
            [string]::IsNullOrWhiteSpace(
                [string]$firstBooking.Body.data.id
            )
        ) {
            return
        }

        $bookingId = $firstBooking.Body.data.id

        Assert-True `
            "Booking ID returned after Redis invalidation failure" `
            (-not [string]::IsNullOrWhiteSpace([string]$bookingId))

        # ----------------------------------------------------
        # 13. Replay same Idempotency-Key while Redis is DOWN
        # ----------------------------------------------------

        $replay = Invoke-Api `
            -Method POST `
            -Path "/bookings" `
            -Headers ($customerAuth + @{
                "Idempotency-Key" = $idempotencyKey
            }) `
            -Body $bookingBody

        Assert-Status `
            "Idempotency replay while Redis is DOWN" `
            $replay.StatusCode `
            201

        if ($replay.StatusCode -eq 201) {

            Assert-True `
                "Replay returns original booking ID" `
                ($replay.Body.data.id -eq $bookingId)
        }

        # ----------------------------------------------------
        # 14. Same key with different payload must conflict
        # ----------------------------------------------------

        $differentPayload = Invoke-Api `
            -Method POST `
            -Path "/bookings" `
            -Headers ($customerAuth + @{
                "Idempotency-Key" = $idempotencyKey
            }) `
            -Body $alternateBookingBody

        Assert-Status `
            "Same Idempotency-Key with different payload returns 409" `
            $differentPayload.StatusCode `
            409

        # ----------------------------------------------------
        # 15. Database must reject duplicate booking without key
        # ----------------------------------------------------

        $duplicateWithoutKey = Invoke-Api `
            -Method POST `
            -Path "/bookings" `
            -Headers $customerAuth `
            -Body $bookingBody

        Assert-Status `
            "PostgreSQL rejects duplicate booking while Redis is DOWN" `
            $duplicateWithoutKey.StatusCode `
            409

        # ----------------------------------------------------
        # 16. Verify availability reflects committed booking
        # ----------------------------------------------------

        $availabilityAfterBooking = Invoke-Api `
            -Method GET `
            -Path $startPath

        Assert-Status `
            "Availability after booking during Redis outage" `
            $availabilityAfterBooking.StatusCode `
            200

        if ($availabilityAfterBooking.StatusCode -eq 200) {

            Assert-True `
                "Fallback reads the committed booking from PostgreSQL" `
                (-not (Test-B03SlotAvailable $availabilityAfterBooking $startAt))

            Assert-True `
                "Availability remains uncached while Redis is DOWN" `
                ($availabilityAfterBooking.Body.data.cached -eq $false)
        }

        # ----------------------------------------------------
        # 17. Verify customer can read the committed booking
        # ----------------------------------------------------

        $myBookings = Invoke-Api `
            -Method GET `
            -Path "/bookings/mine?limit=100" `
            -Headers $customerAuth

        Assert-Status `
            "Protected booking read fails closed while Redis is DOWN (503)" `
            $myBookings.StatusCode `
            503

        if ($myBookings.StatusCode -eq 200) {

            $matchingBookings = @(
                $myBookings.Body.data |
                    Where-Object { $_.id -eq $bookingId }
            )

            Assert-True `
                "Exactly one matching booking is returned" `
                ($matchingBookings.Count -eq 1)
        }

        # ----------------------------------------------------
        # 18. Restart Redis explicitly
        # ----------------------------------------------------

        Write-Info "Restarting Docker Compose Redis service..."

        & docker compose start redis

        $startExitCode = $LASTEXITCODE

        Assert-Status `
            "Docker Compose start Redis" `
            $startExitCode `
            0

        if ($startExitCode -ne 0) {
            return
        }

        $redisStopped = $false

        # ----------------------------------------------------
        # 19. Wait for Redis recovery
        # ----------------------------------------------------

        $readyRecovered = $null

        for ($attempt = 1; $attempt -le 12; $attempt++) {

            Start-Sleep -Seconds 1

            $readyRecovered = Invoke-Api `
                -Method GET `
                -Path "/ready"

            if (
                $readyRecovered.StatusCode -eq 200 -and
                $readyRecovered.Body.checks.redis -eq $true
            ) {
                break
            }
        }

        Assert-Status `
            "GET /ready after Redis recovery" `
            $readyRecovered.StatusCode `
            200

        Assert-True `
            "Redis connection recovers successfully" `
            ($readyRecovered.Body.checks.redis -eq $true)

        Assert-True `
            "PostgreSQL remains healthy after recovery" `
            ($readyRecovered.Body.checks.postgres -eq $true)

        # ----------------------------------------------------
        # 20. Retry original idempotent request after recovery
        # ----------------------------------------------------

        $recoveredReplay = Invoke-Api `
            -Method POST `
            -Path "/bookings" `
            -Headers ($customerAuth + @{
                "Idempotency-Key" = $idempotencyKey
            }) `
            -Body $bookingBody

        Assert-Status `
            "Idempotency replay after Redis recovery" `
            $recoveredReplay.StatusCode `
            201

        if ($recoveredReplay.StatusCode -eq 201) {

            Assert-True `
                "Recovered replay returns the original booking ID" `
                ($recoveredReplay.Body.data.id -eq $bookingId)
        }

        # ----------------------------------------------------
        # 21. Stale cache must never authorize duplicate booking
        # ----------------------------------------------------

        $duplicateAfterRecovery = Invoke-Api `
            -Method POST `
            -Path "/bookings" `
            -Headers $customerAuth `
            -Body $bookingBody

        Assert-Status `
            "Database rejects duplicate after Redis recovery" `
            $duplicateAfterRecovery.StatusCode `
            409

        # ----------------------------------------------------
        # 22. Availability endpoint works after recovery
        # ----------------------------------------------------

        $availabilityRecovered = Invoke-Api `
            -Method GET `
            -Path $startPath

        Assert-Status `
            "Availability works after Redis recovery" `
            $availabilityRecovered.StatusCode `
            200

        if ($availabilityRecovered.StatusCode -eq 200) {

            Assert-True `
                "Committed booking remains unavailable after recovery" `
                (-not (Test-B03SlotAvailable $availabilityRecovered $startAt))
        }

        Write-Info "B03 Redis outage scenarios completed."
        Write-Info "BusinessId: $businessId"
        Write-Info "LocationId: $locationId"
        Write-Info "ServiceId:  $serviceId"
        Write-Info "ResourceId: $resourceId"
        Write-Info "BookingId:  $bookingId"
        Write-Info "Test records are retained for manual inspection."

    }
    catch {

        Write-Host ""
        Write-Host "  [FAIL] Unexpected B03 smoke error: $($_.Exception.Message)" -ForegroundColor Red

        $Global:Smoke.Failed++
        $Global:Smoke.Failures += "B03 Redis failure tolerance execution"
    }
    finally {

        # ----------------------------------------------------
        # SAFETY: ALWAYS RESTART REDIS IF WE STOPPED IT
        # ----------------------------------------------------

        if ($redisStopped) {

            Write-Host ""
            Write-Host "  [SAFETY] Redis was stopped. Restarting it now..." -ForegroundColor Yellow

            try {

                & docker compose start redis

                $finallyStartCode = $LASTEXITCODE

                Assert-Status `
                    "Safety restart Redis in finally" `
                    $finallyStartCode `
                    0
            }
            catch {

                Write-Host "  [CRITICAL] Could not restart Redis: $($_.Exception.Message)" -ForegroundColor Red

                $Global:Smoke.Failed++
                $Global:Smoke.Failures += "CRITICAL: Redis safety restart"
            }
        }

        if ($locationPushed) {
            Pop-Location
        }
    }
}

Invoke-B03RedisFailureToleranceSmoke

if ($standalone) {
    Print-SmokeSummary
}
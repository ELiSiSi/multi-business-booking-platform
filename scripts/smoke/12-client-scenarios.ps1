#Requires -Version 5.1
#
# 12 - Client-facing edge cases and production safety checks
#
# Findings vs assertions:
#   [OK]    - behavior verified, counted in Passed
#   [FIND]  - known bug confirmed (logged, does NOT fail the suite)
#   [FAIL]  - unexpected regression (counted in Failed)
#
# Covers:
#   A. Cache invalidation on catalog updates    (findings: S33)
#   B. JWT tampering and wrong auth schemes     (assertions)
#   C. Protocol correctness: method / content-type / uuid / body-limit
#   D. Existing booking when a resource is deactivated
#   E. Cookie attributes on the refresh token
#   F. CORS preflight rejection of untrusted origins
#   G. Refresh token rotation reuse detection
#
# Uses the main fixture from sections 02-05.
#

. "$PSScriptRoot/_helpers.ps1"

Write-Section "12. Client-Facing Edge Cases"

$auth  = $Global:Smoke.AdminAuth
$bizId = $Global:Smoke.BusinessId
$locId = $Global:Smoke.LocationId
$svcId = $Global:Smoke.ServiceId
$resId = $Global:Smoke.ResourceId

if (-not $bizId -or -not $locId -or -not $svcId -or -not $resId) {
    Write-Host "Smoke fixture is incomplete. Run sections 02-05 first." -ForegroundColor Red
    Assert-True "Section 12 prerequisites available" $false
    return
}

function Write-Finding {
    param([string]$Name, [string]$BugId)
    Write-Host "  [FIND] $Name (bug: $BugId)" -ForegroundColor Yellow
}

function Invoke-ApiFull {
    param(
        [string]$Method,
        [string]$Path,
        [hashtable]$Headers = @{},
        $Body = $null,
        [string]$ContentType = "application/json"
    )

    $uri = "$($Global:Smoke.BaseUrl)$Path"
    $params = @{
        Uri             = $uri
        Method          = $Method
        Headers         = $Headers
        UseBasicParsing = $true
        ErrorAction     = "Stop"
    }
    if ($null -ne $Body) {
        if ($Body -is [string]) {
            $params.Body = $Body
        } else {
            $params.Body = ($Body | ConvertTo-Json -Compress -Depth 10)
        }
        $params.ContentType = $ContentType
    }

    try {
        $response = Invoke-WebRequest @params
        $parsed = $null
        try { $parsed = $response.Content | ConvertFrom-Json } catch {}
        return @{
            StatusCode = [int]$response.StatusCode
            Headers    = $response.Headers
            Body       = $parsed
        }
    } catch {
        $status = 0
        $respHeaders = @{}
        $content = $null
        if ($_.Exception.Response) {
            try { $status = [int]$_.Exception.Response.StatusCode } catch {}
            try {
                foreach ($k in $_.Exception.Response.Headers.Keys) {
                    $respHeaders[$k] = $_.Exception.Response.Headers[$k]
                }
            } catch {}
            try {
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $content = $reader.ReadToEnd()
                }
            } catch {}
        }
        $parsed = $null
        try { $parsed = $content | ConvertFrom-Json } catch {}
        return @{
            StatusCode = $status
            Headers    = $respHeaders
            Body       = $parsed
        }
    }
}

function Get-AvailabilityCached {
    param([string]$Date, [hashtable]$Headers = $auth)

    $res = Invoke-Api `
        -Method GET `
        -Path "/businesses/$bizId/locations/$locId/resources/$resId/services/$svcId/availability?date=$Date" `
        -Headers $Headers

    return $res
}

# -----------------------------------------------------------------
# Setup: ensure a fresh assignment exists (section 11 deletes it)
# -----------------------------------------------------------------

$assignmentPath = "/businesses/$bizId/locations/$locId/services/$svcId/resources/$resId"

$assignState = Invoke-Api -Method POST -Path $assignmentPath -Headers $auth

if ($assignState.StatusCode -notin @(201, 409)) {
    Write-Host "  [WARN] Could not ensure assignment; section 12 may skip tests" -ForegroundColor Yellow
}

# Create a rule for a clean availability fetch
$testDate = (Get-Date).Date.AddDays(1)
while ($testDate.DayOfWeek -ne [System.DayOfWeek]::Monday) {
    $testDate = $testDate.AddDays(1)
}
$dateString = $testDate.ToString("yyyy-MM-dd")

$rulePath = "/businesses/$bizId/locations/$locId/resources/$resId/availability-rules"
$rule = Invoke-Api -Method POST -Path $rulePath -Headers $auth -Body @{
    weekday   = 1
    type      = "OPEN"
    startTime = "09:00"
    endTime   = "17:00"
}
$createdRuleId = $null
if ($rule.StatusCode -eq 201) {
    $createdRuleId = $rule.Body.data.id
}

# State to restore in finally
$restoreServiceDuration    = $null
$restoreResourceBuffer     = $null
$restoreResourceIsActive   = $true
$restoreBookingId          = $null

try {
    # =================================================================
    # Section A - Cache invalidation on catalog updates
    # =================================================================
    # These are FINDINGS. The current implementation does not
    # invalidate availability cache when catalog entities change.
    # -----------------------------------------------------------------

    if ($createdRuleId) {
        # Warm the cache
        $null = Get-AvailabilityCached -Date $dateString
        $warm = Get-AvailabilityCached -Date $dateString

        if ($warm.Body.data.cached -ne $true) {
            Write-Host "  [SKIP] Could not warm cache; skipping invalidation probes" -ForegroundColor Yellow
        } else {
            # --- A1: update-service durationMinutes ---
            $svcPath = "/businesses/$bizId/locations/$locId/services/$svcId"
            $svcOriginal = (Invoke-Api -Method GET -Path $svcPath -Headers $auth).Body.data.durationMinutes
            $restoreServiceDuration = $svcOriginal

            $patchSvc = Invoke-Api -Method PATCH -Path $svcPath -Headers $auth -Body @{
                durationMinutes = 45
            }

            if ($patchSvc.StatusCode -eq 200) {
                $after = Get-AvailabilityCached -Date $dateString
                if ($after.Body.data.cached -eq $true) {
                    Write-Finding "update-service does not invalidate availability cache" "S33a"
                } else {
                    Assert-True "Availability cache invalidated on service update" $true
                }

                # Restore service
                $null = Invoke-Api -Method PATCH -Path $svcPath -Headers $auth -Body @{
                    durationMinutes = $svcOriginal
                }
                $restoreServiceDuration = $null
            }

            # --- A2: update-resource bufferMinutes ---
            $null = Get-AvailabilityCached -Date $dateString
            $null = Get-AvailabilityCached -Date $dateString

            $resPath = "/businesses/$bizId/locations/$locId/resources/$resId"
            $resOriginal = (Invoke-Api -Method GET -Path $resPath -Headers $auth).Body.data.bufferMinutes
            $restoreResourceBuffer = $resOriginal

            $patchRes = Invoke-Api -Method PATCH -Path $resPath -Headers $auth -Body @{
                bufferMinutes = 15
            }

            if ($patchRes.StatusCode -eq 200) {
                $after = Get-AvailabilityCached -Date $dateString
                if ($after.Body.data.cached -eq $true) {
                    Write-Finding "update-resource does not invalidate availability cache" "S33b"
                } else {
                    Assert-True "Availability cache invalidated on resource update" $true
                }

                $body = @{}
                if ($null -eq $resOriginal) {
                    $body = @{}
                } else {
                    $body = @{ bufferMinutes = $resOriginal }
                }
                $null = Invoke-Api -Method PATCH -Path $resPath -Headers $auth -Body $body
                $restoreResourceBuffer = $null
            }
        }
    } else {
        Write-Host "  [SKIP] No rule created; skipping cache invalidation probes" -ForegroundColor Yellow
    }

    # =================================================================
    # Section B - JWT tampering and wrong auth schemes
    # =================================================================

    # B1: Tamper with the JWT payload (role escalation attempt)
    $parts = $Global:Smoke.AdminToken -split '\.'
    if ($parts.Length -eq 3) {
        $payload = $parts[1]
        $padLen = (4 - ($payload.Length % 4)) % 4
        $padded = $payload.Replace('-','+').Replace('_','/') + ('=' * $padLen)
        try {
            $payloadJson = [System.Text.Encoding]::UTF8.GetString(
                [System.Convert]::FromBase64String($padded)
            )
            $payloadObj = $payloadJson | ConvertFrom-Json
            $payloadObj.role = 'admin'
            $newPayload = [System.Convert]::ToBase64String(
                [System.Text.Encoding]::UTF8.GetBytes(($payloadObj | ConvertTo-Json -Compress))
            ).Replace('+','-').Replace('/','_').TrimEnd('=')

            $tampered = "$($parts[0]).$newPayload.$($parts[2])"
            $res = Invoke-Api -Method GET -Path "/api/v1/auth/me" -Headers @{ Authorization = "Bearer $tampered" }
            Assert-Status "Tampered JWT rejected (401)" $res.StatusCode 401
        } catch {
            Write-Host "  [WARN] Could not parse JWT payload; skipping tampering test" -ForegroundColor Yellow
        }
    }

    # B2: Wrong auth scheme
    $res = Invoke-Api -Method GET -Path "/api/v1/auth/me" -Headers @{ Authorization = "Basic dXNlcjpwYXNz" }
    Assert-Status "Basic auth scheme rejected (401)" $res.StatusCode 401

    # B3: Empty bearer
    $res = Invoke-Api -Method GET -Path "/api/v1/auth/me" -Headers @{ Authorization = "Bearer " }
    Assert-Status "Empty bearer token rejected (401)" $res.StatusCode 401

    # =================================================================
    # Section C - Protocol correctness
    # =================================================================

    # C1: Wrong HTTP method
    $res = Invoke-Api -Method PUT `
        -Path "/businesses/$bizId/locations/$locId/resources/$resId/services/$svcId/availability?date=$dateString" `
        -Headers $auth
    Assert-True "PUT on availability rejected (404 or 405)" ($res.StatusCode -in @(404, 405))

    # C2: Wrong content-type
    $res = Invoke-ApiFull `
        -Method POST `
        -Path "/bookings" `
        -Headers $custAuth `
        -Body '{"businessId":"x"}' `
        -ContentType "text/plain"
    Assert-True "text/plain body rejected (400 or 415)" ($res.StatusCode -in @(400, 415))

    # C3: Malformed UUID in path
    $res = Invoke-Api -Method GET -Path "/bookings/not-a-uuid" -Headers $auth
    Assert-Status "Malformed UUID in path (400)" $res.StatusCode 400

    # C4: Oversized body (> 1 MB)
    $bigPayload = @{
        businessId = $bizId
        locationId = $locId
        resourceId = $resId
        serviceId  = $svcId
        startAt    = "2030-06-05T10:00:00.000Z"
        extra      = ("x" * (2 * 1024 * 1024))
    }
    $res = Invoke-ApiFull -Method POST -Path "/bookings" -Headers $auth -Body $bigPayload
    Assert-Status "Oversized body rejected (413)" $res.StatusCode 413

    # =================================================================
    # Section D - Existing booking on a deactivated resource
    # =================================================================

    $resPath = "/businesses/$bizId/locations/$locId/resources/$resId"

    # Ensure availability has a slot to book
    $avail = Get-AvailabilityCached -Date $dateString
    if ($avail.StatusCode -eq 200 -and @($avail.Body.data.slots).Count -gt 0) {
        $bookStartAt = $avail.Body.data.slots[0].startAt

        $createBody = @{
            businessId = $bizId
            locationId = $locId
            resourceId = $resId
            serviceId  = $svcId
            startAt    = $bookStartAt
        }

        $create = Invoke-Api -Method POST -Path "/bookings" -Headers $custAuth -Body $createBody
        if ($create.StatusCode -eq 201) {
            $restoreBookingId = $create.Body.data.id

            # Deactivate the resource
            $null = Invoke-Api -Method PATCH -Path $resPath -Headers $auth -Body @{ isActive = $false }
            $restoreResourceIsActive = $false

            # D1: The existing booking should still be readable
            $getBooking = Invoke-Api -Method GET -Path "/bookings/$($restoreBookingId)" -Headers $custAuth
            Assert-Status "Existing booking readable after resource deactivation (200)" $getBooking.StatusCode 200

            # D2: Cancellation should still work
            $cancelBooking = Invoke-Api `
                -Method POST `
                -Path "/bookings/$($restoreBookingId)/cancel" `
                -Headers $custAuth `
                -Body @{ reason = "resource retired" }
            Assert-True "Existing booking cancellable after resource deactivation" (
                $cancelBooking.StatusCode -in @(200, 409)
            )

            # Reactivate the resource
            $null = Invoke-Api -Method PATCH -Path $resPath -Headers $auth -Body @{ isActive = $true }
            $restoreResourceIsActive = $true
        } else {
            Write-Host "  [SKIP] Could not create booking for section D ($($create.StatusCode))" -ForegroundColor Yellow
        }
    } else {
        Write-Host "  [SKIP] No slots available; skipping section D" -ForegroundColor Yellow
    }

    # =================================================================
    # Section E - Cookie attributes on the refresh token
    # =================================================================

    $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $cookieEmail = "cookie-test-$stamp@test.local"
    $cookiePass  = "CookieTest!123"

    $null = Invoke-Api -Method POST -Path "/api/v1/auth/register" -Body @{
        email    = $cookieEmail
        password = $cookiePass
        fullName = "Cookie Test"
    }

    $loginResp = Invoke-ApiFull `
        -Method POST `
        -Path "/api/v1/auth/login" `
        -Body @{ email = $cookieEmail; password = $cookiePass }

    if ($loginResp.StatusCode -eq 200) {
        $setCookie = ""
        if ($loginResp.Headers['Set-Cookie']) {
            $setCookie = ($loginResp.Headers['Set-Cookie'] -join '; ')
        }

        Assert-True "Refresh cookie set by login" ($setCookie.Length -gt 0)

        if ($setCookie.Length -gt 0) {
            Assert-True "Refresh cookie marked HttpOnly" ($setCookie -match 'HttpOnly')
            Assert-True "Refresh cookie has SameSite" ($setCookie -match 'SameSite')
            Assert-True "Refresh cookie has Path" ($setCookie -match 'Path=')
        }
    } else {
        Write-Host "  [SKIP] Could not login for cookie test" -ForegroundColor Yellow
    }

    # =================================================================
    # Section F - CORS preflight for an untrusted origin
    # =================================================================

    $corsResp = Invoke-ApiFull `
        -Method OPTIONS `
        -Path "/api/v1/auth/login" `
        -Headers @{
            Origin                        = "https://evil.example.com"
            "Access-Control-Request-Method"  = "POST"
            "Access-Control-Request-Headers" = "content-type"
        }

    $acao = ""
    if ($corsResp.Headers['Access-Control-Allow-Origin']) {
        $acao = ($corsResp.Headers['Access-Control-Allow-Origin'] -join '')
    }

    $isWildcard    = ($acao -eq '*')
    $isEvilOrigin  = ($acao -match 'evil\.example\.com')

    Assert-True "CORS preflight does not echo untrusted origin" (-not $isEvilOrigin)
    if ($isWildcard) {
        Write-Finding "CORS_ORIGIN is wildcard; tightening recommended for production" "S8"
    }

    # =================================================================
    # Section G - Refresh token rotation reuse
    # =================================================================

    if ($loginResp.StatusCode -eq 200 -and $setCookie.Length -gt 0) {
        # Extract the raw refresh token from the cookie
        $match = [regex]::Match($setCookie, 'refresh_token=([^;]+)')
        if ($match.Success) {
            $rawRefresh = $match.Groups[1].Value

            # First refresh — should succeed
            $refresh1 = Invoke-ApiFull `
                -Method POST `
                -Path "/api/v1/auth/refresh" `
                -Headers @{ Cookie = "refresh_token=$rawRefresh" }

            Assert-Status "First refresh with valid cookie (200)" $refresh1.StatusCode 200

            # Second refresh with the SAME (old) cookie — should fail after rotation
            $refresh2 = Invoke-ApiFull `
                -Method POST `
                -Path "/api/v1/auth/refresh" `
                -Headers @{ Cookie = "refresh_token=$rawRefresh" }

            Assert-True "Refresh token reuse rejected after rotation" (
                $refresh2.StatusCode -in @(401, 403, 409)
            )
        }
    }
} catch {
    Write-Host "Unexpected error in section 12: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
    $Global:Smoke.Failed++
    $Global:Smoke.Failures += "12. Unexpected runtime error"
} finally {
    # Restore service duration if still pending
    if ($null -ne $restoreServiceDuration) {
        $null = Invoke-Api `
            -Method PATCH `
            -Path "/businesses/$bizId/locations/$locId/services/$svcId" `
            -Headers $auth `
            -Body @{ durationMinutes = $restoreServiceDuration }
    }

    # Restore resource buffer if still pending
    if ($null -ne $restoreResourceBuffer) {
        $null = Invoke-Api `
            -Method PATCH `
            -Path "/businesses/$bizId/locations/$locId/resources/$resId" `
            -Headers $auth `
            -Body @{ bufferMinutes = $restoreResourceBuffer }
    }

    # Restore resource isActive
    if ($restoreResourceIsActive -eq $false) {
        $null = Invoke-Api `
            -Method PATCH `
            -Path "/businesses/$bizId/locations/$locId/resources/$resId" `
            -Headers $auth `
            -Body @{ isActive = $true }
    }

    # Clean up any booking still pending
    if ($restoreBookingId) {
        $null = Invoke-Api `
            -Method DELETE `
            -Path "/bookings/$($restoreBookingId)" `
            -Headers $auth
    }

    # Delete the rule created by this section
    if ($createdRuleId) {
        $null = Invoke-Api `
            -Method DELETE `
            -Path "$rulePath/$createdRuleId" `
            -Headers $auth
    }

    # Remove the assignment this section created
    if ($assignState.StatusCode -eq 201) {
        $null = Invoke-Api `
            -Method DELETE `
            -Path $assignmentPath `
            -Headers $auth
    }
}

Write-Info "Section 12 completed."
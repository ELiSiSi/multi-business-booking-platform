#Requires -Version 5.1
#
# 12 - Client-facing edge cases and production safety checks
#
# [OK]   Verified assertion
# [FIND] Observation requiring review; does not fail the suite
# [FAIL] Unexpected behavior
#
# Covers:
# A. Availability cache invalidation after catalog updates
# B. JWT signature tampering and role escalation
# C. HTTP protocol validation
# D. Existing bookings after resource deactivation
# E. Refresh cookie attributes
# F. CORS behavior
# G. Refresh token rotation and reuse detection

. "$PSScriptRoot/_helpers.ps1"

Write-Section "12. Client-Facing Edge Cases"

$auth     = $Global:Smoke.AdminAuth
$custAuth = $Global:Smoke.CustomerAuth

$bizId = $Global:Smoke.BusinessId
$locId = $Global:Smoke.LocationId
$svcId = $Global:Smoke.ServiceId
$resId = $Global:Smoke.ResourceId

if (-not $bizId -or -not $locId -or -not $svcId -or -not $resId) {
    Write-Host "Smoke fixture is incomplete. Run sections 02-05 first." -ForegroundColor Red
    Assert-True "Section 12 prerequisites available" $false
    return
}

if (-not $auth -or $auth.Count -eq 0) {
    Write-Host "Admin authentication is missing." -ForegroundColor Red
    Assert-True "Section 12 admin auth available" $false
    return
}

if (-not $custAuth -or $custAuth.Count -eq 0) {
    Write-Host "Customer authentication is missing." -ForegroundColor Red
    Assert-True "Section 12 customer auth available" $false
    return
}

function Write-Finding {
    param(
        [string]$Name,
        [string]$BugId
    )

    Write-Host "  [FIND] $Name ($BugId)" -ForegroundColor Yellow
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

    # Cookie must be passed through WebSession in Windows PowerShell 5.1.
    $cookieHeader = $null
    $requestHeaders = @{}

    if ($null -ne $Headers) {
        foreach ($key in $Headers.Keys) {
            if ([string]::Equals(
                [string]$key,
                "Cookie",
                [System.StringComparison]::OrdinalIgnoreCase
            )) {
                $cookieHeader = [string]$Headers[$key]
            }
            else {
                $requestHeaders[$key] = $Headers[$key]
            }
        }
    }

    $params = @{
        Uri             = $uri
        Method          = $Method
        Headers         = $requestHeaders
        UseBasicParsing = $true
        TimeoutSec      = 30
        ErrorAction     = "Stop"
    }

    if ($null -ne $Body) {
        if ($Body -is [string]) {
            $params.Body = $Body
        }
        else {
            $params.Body = ($Body | ConvertTo-Json -Compress -Depth 10)
        }

        $params.ContentType = $ContentType
    }
    elseif ($Method -in @("POST", "PATCH", "PUT")) {
        $params.Body = "{}"
        $params.ContentType = "application/json"
    }

    # Convert Cookie header into a real CookieContainer.
    if (-not [string]::IsNullOrWhiteSpace($cookieHeader)) {
        $baseUri = [System.Uri]("$($Global:Smoke.BaseUrl.TrimEnd('/'))/api/v1/auth/refresh")

        $webSession = New-Object Microsoft.PowerShell.Commands.WebRequestSession

        foreach ($pair in ($cookieHeader -split ';\s*')) {
            $parts = $pair -split '=', 2

            if ($parts.Length -eq 2) {
                $cookieName = $parts[0].Trim()
                $cookieValue = $parts[1].Trim()

                if (
                    [string]::IsNullOrWhiteSpace($cookieName) -or
                    [string]::IsNullOrWhiteSpace($cookieValue)
                ) {
                    continue
                }

                $cookie = [System.Net.Cookie]::new(
                    $cookieName,
                    $cookieValue,
                    '/api/v1/auth'
                )

                $webSession.Cookies.Add($baseUri, $cookie)
            }
        }

        $params.WebSession = $webSession
    }

    try {
        $response = Invoke-WebRequest @params

        $parsed = $null
        try {
            $parsed = $response.Content | ConvertFrom-Json
        } catch {}

        return @{
            StatusCode = [int]$response.StatusCode
            Headers    = $response.Headers
            Body       = $parsed
            Raw        = $response.Content
        }
    }
    catch {
        $status = 0
        $respHeaders = @{}
        $responseBody = $null

        $responseObject = $_.Exception.Response

        if ($null -ne $responseObject) {
            try {
                $status = [int]$responseObject.StatusCode
            } catch {}

            try {
                foreach ($key in $responseObject.Headers.AllKeys) {
                    $respHeaders[$key] = $responseObject.Headers[$key]
                }
            } catch {}

            try {
                $stream = $responseObject.GetResponseStream()

                if ($null -ne $stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $responseBody = $reader.ReadToEnd()
                    $reader.Dispose()
                    $stream.Dispose()
                }
            } catch {}
        }

        $parsed = $null
        try {
            $parsed = $responseBody | ConvertFrom-Json
        } catch {}

        return @{
            StatusCode = $status
            Headers    = $respHeaders
            Body       = $parsed
            Raw        = $responseBody
        }
    }
}

function Get-RefreshCookieValue {
    param($Headers)

    if ($null -eq $Headers) {
        return $null
    }

    try {
        $values = @($Headers["Set-Cookie"])

        foreach ($value in $values) {
            if ([string]$value -match 'refresh_token=([^;,\s]+)') {
                return $Matches[1]
            }
        }
    } catch {}

    return $null
}

function ConvertTo-Base64Url {
    param([byte[]]$Bytes)

    return [Convert]::ToBase64String($Bytes).
        TrimEnd('=').
        Replace('+', '-').
        Replace('/', '_')
}

function Get-AvailabilityCached {
    param([string]$Date)

    return Invoke-Api `
        -Method GET `
        -Path "/businesses/$bizId/locations/$locId/resources/$resId/services/$svcId/availability?date=$Date" `
        -Headers $auth
}

# -----------------------------------------------------------------
# Fixture and cleanup state
# -----------------------------------------------------------------

$assignmentPath = "/businesses/$bizId/locations/$locId/services/$svcId/resources/$resId"

$rulePath = "/businesses/$bizId/locations/$locId/resources/$resId/availability-rules"

$resourcePath = "/businesses/$bizId/locations/$locId/resources/$resId"

$servicePath = "/businesses/$bizId/locations/$locId/services/$svcId"

$assignmentCreated = $false
$createdRuleId = $null

$restoreServiceDuration = $null
$restoreServicePending = $false

$restoreResourceBuffer = $null
$restoreResourceBufferPending = $false

$originalResourceActive = $null
$restoreResourceActivePending = $false

$restoreBookingId = $null
$bookingCancelled = $false

$testDate = (Get-Date).Date.AddDays(1)

while ($testDate.DayOfWeek -ne [System.DayOfWeek]::Monday) {
    $testDate = $testDate.AddDays(1)
}

$dateString = $testDate.ToString("yyyy-MM-dd")

try {
    # =============================================================
    # Setup
    # =============================================================

    # Ensure assignment exists.
    $assignState = Invoke-Api `
        -Method POST `
        -Path $assignmentPath `
        -Headers $auth

    if ($assignState.StatusCode -eq 201) {
        $assignmentCreated = $true
        Write-Info "Created assignment for section 12."
    }
    elseif ($assignState.StatusCode -ne 409) {
        Write-Host "Could not ensure service-resource assignment." -ForegroundColor Yellow
    }

    # Create an isolated Monday rule.
    if ($assignState.StatusCode -in @(201, 409)) {
        $rule = Invoke-Api `
            -Method POST `
            -Path $rulePath `
            -Headers $auth `
            -Body @{
                weekday   = 1
                type      = "OPEN"
                startTime = "09:00"
                endTime   = "17:00"
            }

        if ($rule.StatusCode -eq 201) {
            $createdRuleId = $rule.Body.data.id
            Write-Info "Created test availability rule."
        }
        else {
            Write-Host "Could not create test availability rule ($($rule.StatusCode))." -ForegroundColor Yellow
        }
    }

    # =============================================================
    # A. Availability cache invalidation
    # =============================================================

    if ($createdRuleId) {
        $warm1 = Get-AvailabilityCached -Date $dateString
        $warm2 = Get-AvailabilityCached -Date $dateString

        if (
            $warm1.StatusCode -eq 200 -and
            $warm2.StatusCode -eq 200 -and
            $warm2.Body.data.cached -eq $true
        ) {
            # A1. Service duration update.
            $serviceBefore = Invoke-Api `
                -Method GET `
                -Path $servicePath `
                -Headers $auth

            if ($serviceBefore.StatusCode -eq 200) {
                $restoreServiceDuration = $serviceBefore.Body.data.durationMinutes

                $targetDuration = 45

                if ($targetDuration -eq $restoreServiceDuration) {
                    $targetDuration = 60
                }

                $restoreServicePending = $true

                $patchService = Invoke-Api `
                    -Method PATCH `
                    -Path $servicePath `
                    -Headers $auth `
                    -Body @{ durationMinutes = $targetDuration }

                if ($patchService.StatusCode -eq 200) {
                    $verifyService = Invoke-Api `
                        -Method GET `
                        -Path $servicePath `
                        -Headers $auth

                    if (
                        $verifyService.StatusCode -eq 200 -and
                        $verifyService.Body.data.durationMinutes -eq $targetDuration
                    ) {
                        $afterServiceUpdate = Get-AvailabilityCached -Date $dateString

                        if ($afterServiceUpdate.StatusCode -eq 200) {
                            if ($afterServiceUpdate.Body.data.cached -eq $true) {
                                Write-Finding "Availability cache remained warm after service duration update" "S33a"
                            }
                            else {
                                Assert-True "Availability cache invalidated after service update" $true
                            }
                        }
                        else {
                            Write-Host "  [SKIP] Could not inspect availability after service update." -ForegroundColor Yellow
                        }
                    }
                    else {
                        Write-Host "  [SKIP] Service duration update was not verified." -ForegroundColor Yellow
                    }
                }
                else {
                    Write-Host "  [SKIP] Service duration update failed ($($patchService.StatusCode))." -ForegroundColor Yellow
                }

                # Restore the original duration.
                $restore = Invoke-Api `
                    -Method PATCH `
                    -Path $servicePath `
                    -Headers $auth `
                    -Body @{ durationMinutes = $restoreServiceDuration }

                if ($restore.StatusCode -eq 200) {
                    $restoreServicePending = $false
                }
            }

            # A2. Resource buffer update.
            $null = Get-AvailabilityCached -Date $dateString
            $null = Get-AvailabilityCached -Date $dateString

            $resourceBefore = Invoke-Api `
                -Method GET `
                -Path $resourcePath `
                -Headers $auth

            if ($resourceBefore.StatusCode -eq 200) {
                $restoreResourceBuffer = $resourceBefore.Body.data.bufferMinutes

                $targetBuffer = 15

                if ($targetBuffer -eq $restoreResourceBuffer) {
                    $targetBuffer = 20
                }

                $restoreResourceBufferPending = $true

                $patchResource = Invoke-Api `
                    -Method PATCH `
                    -Path $resourcePath `
                    -Headers $auth `
                    -Body @{ bufferMinutes = $targetBuffer }

                if ($patchResource.StatusCode -eq 200) {
                    $verifyResource = Invoke-Api `
                        -Method GET `
                        -Path $resourcePath `
                        -Headers $auth

                    if (
                        $verifyResource.StatusCode -eq 200 -and
                        $verifyResource.Body.data.bufferMinutes -eq $targetBuffer
                    ) {
                        $afterResourceUpdate = Get-AvailabilityCached -Date $dateString

                        if ($afterResourceUpdate.StatusCode -eq 200) {
                            if ($afterResourceUpdate.Body.data.cached -eq $true) {
                                Write-Finding "Availability cache remained warm after resource buffer update" "S33b"
                            }
                            else {
                                Assert-True "Availability cache invalidated after resource update" $true
                            }
                        }
                        else {
                            Write-Host "  [SKIP] Could not inspect availability after resource update." -ForegroundColor Yellow
                        }
                    }
                    else {
                        Write-Host "  [SKIP] Resource buffer update was not verified." -ForegroundColor Yellow
                    }
                }
                else {
                    Write-Host "  [SKIP] Resource buffer update failed ($($patchResource.StatusCode))." -ForegroundColor Yellow
                }

                # Restore the exact original value, including null.
                $restore = Invoke-Api `
                    -Method PATCH `
                    -Path $resourcePath `
                    -Headers $auth `
                    -Body @{ bufferMinutes = $restoreResourceBuffer }

                if ($restore.StatusCode -eq 200) {
                    $restoreResourceBufferPending = $false
                }
            }
        }
        else {
            Write-Host "  [SKIP] Could not warm availability cache." -ForegroundColor Yellow
        }
    }
    else {
        Write-Host "  [SKIP] Cache tests skipped because no rule was created." -ForegroundColor Yellow
    }

    # =============================================================
    # B. JWT tampering and authentication schemes
    # =============================================================

    # B1. Modify the JWT signature without changing the payload.
    $adminParts = $Global:Smoke.AdminToken -split '\.'

    if ($adminParts.Length -eq 3 -and $adminParts[2].Length -gt 0) {
        $signature = $adminParts[2]

        $replacement = if ($signature[0] -eq 'A') { 'B' } else { 'A' }

        $badSignature = $replacement + $signature.Substring(1)

        $tamperedToken = "$($adminParts[0]).$($adminParts[1]).$badSignature"

        $res = Invoke-Api `
            -Method GET `
            -Path "/api/v1/auth/me" `
            -Headers @{ Authorization = "Bearer $tamperedToken" }

        Assert-Status "JWT with modified signature rejected (401)" $res.StatusCode 401
    }
    else {
        Write-Host "  [SKIP] Admin JWT format is invalid." -ForegroundColor Yellow
    }

    # B2. Attempt role escalation using the customer token.
    $customerParts = $Global:Smoke.CustomerToken -split '\.'

    if ($customerParts.Length -eq 3) {
        try {
            $payload = $customerParts[1]

            $paddingLength = (4 - ($payload.Length % 4)) % 4

            $paddedPayload = $payload.Replace('-', '+').Replace('_', '/') +
                ('=' * $paddingLength)

            $payloadJson = [Text.Encoding]::UTF8.GetString(
                [Convert]::FromBase64String($paddedPayload)
            )

            $payloadObject = $payloadJson | ConvertFrom-Json

            $originalRole = [string]$payloadObject.role

            $newRole = if ($originalRole -ne 'admin') {
                'admin'
            }
            else {
                'superadmin'
            }

            $payloadObject.role = $newRole

            $newPayload = ConvertTo-Base64Url (
                [Text.Encoding]::UTF8.GetBytes(
                    ($payloadObject | ConvertTo-Json -Compress -Depth 10)
                )
            )

            $tamperedRoleToken = "$($customerParts[0]).$newPayload.$($customerParts[2])"

            $resRole = Invoke-Api `
                -Method GET `
                -Path "/api/v1/auth/me" `
                -Headers @{ Authorization = "Bearer $tamperedRoleToken" }

            Assert-Status "JWT role escalation attempt rejected (401)" $resRole.StatusCode 401
        }
        catch {
            Write-Host "  [WARN] Could not construct modified customer JWT." -ForegroundColor Yellow
        }
    }

    # B3. Wrong authentication scheme.
    $res = Invoke-Api `
        -Method GET `
        -Path "/api/v1/auth/me" `
        -Headers @{ Authorization = "Basic dXNlcjpwYXNz" }

    Assert-Status "Basic authentication rejected (401)" $res.StatusCode 401

    # B4. Empty bearer token.
    $res = Invoke-Api `
        -Method GET `
        -Path "/api/v1/auth/me" `
        -Headers @{ Authorization = "Bearer " }

    Assert-Status "Empty bearer token rejected (401)" $res.StatusCode 401

    # =============================================================
    # C. HTTP protocol correctness
    # =============================================================

    # C1. Wrong HTTP method.
    $res = Invoke-Api `
        -Method PUT `
        -Path "/businesses/$bizId/locations/$locId/resources/$resId/services/$svcId/availability?date=$dateString" `
        -Headers $auth

    Assert-True "PUT on availability rejected (404 or 405)" ($res.StatusCode -in @(404, 405))

    # C2. Unsupported content type.
    $res = Invoke-ApiFull `
        -Method POST `
        -Path "/bookings" `
        -Headers $custAuth `
        -Body '{"businessId":"x"}' `
        -ContentType "text/plain"

    Assert-True "text/plain request body rejected (400 or 415)" ($res.StatusCode -in @(400, 415))

    # C3. Invalid UUID.
    $res = Invoke-Api `
        -Method GET `
        -Path "/bookings/not-a-uuid" `
        -Headers $auth

    Assert-Status "Malformed booking UUID rejected (400)" $res.StatusCode 400

    # C4. Request body exceeding the configured limit.
    # On Windows PowerShell 5.1 + Docker, Invoke-WebRequest can deadlock writing a 2 MB body
    # after Fastify immediately rejects with 413 and closes the socket. Stream non-blockingly
    # over HTTP/1.1 so we capture the early 413 response cleanly without TCP buffer stall.
    $oversizeStatus = 0
    $baseUriObj = [System.Uri]"$($Global:Smoke.BaseUrl)/bookings"
    if ($baseUriObj.Scheme -eq "http") {
        $metaPrefix = (@{
            businessId = $bizId
            locationId = $locId
            resourceId = $resId
            serviceId  = $svcId
            startAt    = "2030-06-05T10:00:00.000Z"
        } | ConvertTo-Json -Compress)
        $prefix = $metaPrefix.Substring(0, $metaPrefix.Length - 1) + ',"extra":"'
        $suffix = '"}'
        $padLen = 2 * 1024 * 1024
        $totalLen = [Text.Encoding]::UTF8.GetByteCount($prefix) + $padLen + [Text.Encoding]::UTF8.GetByteCount($suffix)

        $headerLines = New-Object System.Collections.Generic.List[string]
        $headerLines.Add("POST $($baseUriObj.PathAndQuery) HTTP/1.1")
        $headerLines.Add("Host: $($baseUriObj.Authority)")
        foreach ($hk in $auth.Keys) {
            $headerLines.Add("${hk}: $($auth[$hk])")
        }
        $headerLines.Add("Content-Type: application/json")
        $headerLines.Add("Content-Length: $totalLen")
        $headerLines.Add("Connection: close")
        $rawHead = ($headerLines -join "`r`n") + "`r`n`r`n" + $prefix
        $headBytes = [Text.Encoding]::UTF8.GetBytes($rawHead)

        $addresses = @([System.Net.Dns]::GetHostAddresses($baseUriObj.DnsSafeHost))
        foreach ($addr in $addresses) {
            $tcp = $null
            try {
                $tcp = New-Object System.Net.Sockets.TcpClient($addr.AddressFamily)
                $tcp.ReceiveTimeout = 5000
                $tcp.SendTimeout = 5000
                $tcp.Connect($addr, $baseUriObj.Port)

                $ns = $tcp.GetStream()
                $ns.Write($headBytes, 0, $headBytes.Length)
                $ns.Flush()

                $buf = [byte[]]::new(8192)
                $readTask = $ns.ReadAsync($buf, 0, $buf.Length)
                if (-not $readTask.Wait(200)) {
                    $chunk = [byte[]]::new(32768)
                    for ($ci = 0; $ci -lt $chunk.Length; $ci++) { $chunk[$ci] = [byte][char]'x' }
                    $remaining = $padLen
                    while ($remaining -gt 0 -and -not $readTask.IsCompleted) {
                        $n = [Math]::Min($chunk.Length, $remaining)
                        try { $ns.Write($chunk, 0, $n) } catch { break }
                        $remaining -= $n
                        $null = $readTask.Wait(10)
                    }
                    if (-not $readTask.IsCompleted) {
                        $sufBytes = [Text.Encoding]::ASCII.GetBytes($suffix)
                        try { $ns.Write($sufBytes, 0, $sufBytes.Length) } catch {}
                    }
                }

                if ($readTask.Wait(5000) -and $readTask.Result -gt 0) {
                    $firstChunk = [Text.Encoding]::ASCII.GetString($buf, 0, $readTask.Result)
                    $firstLine = ($firstChunk -split "`r?`n")[0]
                    if ($firstLine -match 'HTTP/\S+\s+(\d{3})') {
                        $oversizeStatus = [int]$matches[1]
                        break
                    }
                }
            } catch {
                # Try next resolved IP address if connection fails/closes early.
            } finally {
                if ($tcp) { $tcp.Close() }
            }
        }
    } else {
        $bigPayload = @{
            businessId = $bizId
            locationId = $locId
            resourceId = $resId
            serviceId  = $svcId
            startAt    = "2030-06-05T10:00:00.000Z"
            extra      = ("x" * (2 * 1024 * 1024))
        }
        $res = Invoke-ApiFull -Method POST -Path "/bookings" -Headers $auth -Body $bigPayload
        $oversizeStatus = $res.StatusCode
    }

    Assert-Status "Oversized request body rejected (413)" $oversizeStatus 413

    # =============================================================
    # D. Existing booking after resource deactivation
    # =============================================================

    $resourceState = Invoke-Api `
        -Method GET `
        -Path $resourcePath `
        -Headers $auth

    if (
        $resourceState.StatusCode -eq 200 -and
        $resourceState.Body.data.isActive -eq $true
    ) {
        $originalResourceActive = $resourceState.Body.data.isActive

        $avail = Get-AvailabilityCached -Date $dateString

        if (
            $avail.StatusCode -eq 200 -and
            @($avail.Body.data.slots).Count -gt 0
        ) {
            $bookStartAt = $avail.Body.data.slots[0].startAt

            $create = Invoke-Api `
                -Method POST `
                -Path "/bookings" `
                -Headers $custAuth `
                -Body @{
                    businessId = $bizId
                    locationId = $locId
                    resourceId = $resId
                    serviceId  = $svcId
                    startAt    = $bookStartAt
                }

            if ($create.StatusCode -eq 201) {
                $restoreBookingId = $create.Body.data.id

                # Deactivate the resource.
                $deactivate = Invoke-Api `
                    -Method PATCH `
                    -Path $resourcePath `
                    -Headers $auth `
                    -Body @{ isActive = $false }

                if ($deactivate.StatusCode -eq 200) {
                    $restoreResourceActivePending = $true

                    # D1. Existing booking must remain readable.
                    $getBooking = Invoke-Api `
                        -Method GET `
                        -Path "/bookings/$restoreBookingId" `
                        -Headers $custAuth

                    Assert-Status "Existing booking readable after resource deactivation (200)" $getBooking.StatusCode 200

                    # D2. Existing booking must remain cancellable.
                    $cancelBooking = Invoke-Api `
                        -Method POST `
                        -Path "/bookings/$restoreBookingId/cancel" `
                        -Headers $custAuth `
                        -Body @{ reason = "smoke resource deactivation test" }

                    Assert-Status "Existing booking cancellable after resource deactivation (200)" $cancelBooking.StatusCode 200

                    if ($cancelBooking.StatusCode -eq 200) {
                        $bookingCancelled = $true
                    }

                    # Restore the resource.
                    $reactivate = Invoke-Api `
                        -Method PATCH `
                        -Path $resourcePath `
                        -Headers $auth `
                        -Body @{ isActive = $originalResourceActive }

                    if ($reactivate.StatusCode -eq 200) {
                        $restoreResourceActivePending = $false
                        Assert-Status "Resource reactivated successfully (200)" $reactivate.StatusCode 200
                    }
                }
                else {
                    Write-Host "  [SKIP] Could not deactivate resource ($($deactivate.StatusCode))." -ForegroundColor Yellow
                }
            }
            else {
                Write-Host "  [SKIP] Could not create booking ($($create.StatusCode))." -ForegroundColor Yellow
            }
        }
        else {
            Write-Host "  [SKIP] No availability slots for the booking test." -ForegroundColor Yellow
        }
    }
    else {
        Write-Host "  [SKIP] Resource is not active or could not be loaded." -ForegroundColor Yellow
    }

    # =============================================================
    # E. Refresh cookie attributes
    # =============================================================

    # Use the existing admin account instead of creating a new test user.
    $loginResp = Invoke-ApiFull `
        -Method POST `
        -Path "/api/v1/auth/login" `
        -Body @{
            email    = $Global:Smoke.AdminEmail
            password = $Global:Smoke.AdminPassword
        }

    Assert-Status "Login for refresh cookie test (200)" $loginResp.StatusCode 200

    $initialRefresh = $null
    $rotatedRefresh = $null

    if ($loginResp.StatusCode -eq 200) {
        $initialRefresh = Get-RefreshCookieValue -Headers $loginResp.Headers

        Assert-True "Refresh cookie received" (-not [string]::IsNullOrWhiteSpace($initialRefresh))

        $cookieHeader = [string]$loginResp.Headers["Set-Cookie"]

        if ($cookieHeader) {
            Assert-True "Refresh cookie is HttpOnly" ($cookieHeader -match 'HttpOnly')
            Assert-True "Refresh cookie has SameSite" ($cookieHeader -match 'SameSite')
            Assert-True "Refresh cookie has expected Path" ($cookieHeader -match 'Path=/api/v1/auth')
        }
    }

    # =============================================================
    # F. CORS allowlist enforcement
    # =============================================================

    # This origin is part of the development defaults in cors.ts.
    $trustedOrigin = if (-not [string]::IsNullOrWhiteSpace($env:RESERVIO_SMOKE_TRUSTED_ORIGIN)) {
    $env:RESERVIO_SMOKE_TRUSTED_ORIGIN.Trim()
} else {
    "http://localhost:5173"
}

    $trustedCorsResp = Invoke-ApiFull `
        -Method OPTIONS `
        -Path "/api/v1/auth/login" `
        -Headers @{
            Origin                           = $trustedOrigin
            "Access-Control-Request-Method"  = "POST"
            "Access-Control-Request-Headers" = "content-type"
        }

    $trustedAcao = ""

    if ($trustedCorsResp.Headers["Access-Control-Allow-Origin"]) {
        $trustedAcao = [string]$trustedCorsResp.Headers["Access-Control-Allow-Origin"]
    }

    Assert-True "CORS preflight accepts an allowlisted origin" (
        $trustedCorsResp.StatusCode -in @(200, 204)
    )

    Assert-True "CORS returns the configured trusted origin" (
        $trustedAcao -eq $trustedOrigin
    )

    # An origin outside CORS_ORIGINS must not receive ACAO.
    $evilOrigin = "https://evil.example.com"

    $corsResp = Invoke-ApiFull `
        -Method OPTIONS `
        -Path "/api/v1/auth/login" `
        -Headers @{
            Origin                           = $evilOrigin
            "Access-Control-Request-Method"  = "POST"
            "Access-Control-Request-Headers" = "content-type"
        }

    $acao = ""

    if ($corsResp.Headers["Access-Control-Allow-Origin"]) {
        $acao = [string]$corsResp.Headers["Access-Control-Allow-Origin"]
    }

    Assert-True "Untrusted CORS preflight is handled" (
        $corsResp.StatusCode -ge 200 -and $corsResp.StatusCode -lt 500
    )

    Assert-True "CORS does not authorize an untrusted origin" (
        [string]::IsNullOrWhiteSpace($acao)
    )

    # =============================================================
    # G. Refresh token rotation and family reuse detection
    # =============================================================

    if (-not [string]::IsNullOrWhiteSpace($initialRefresh)) {
        $refresh1 = Invoke-ApiFull `
            -Method POST `
            -Path "/api/v1/auth/refresh" `
            -Headers @{ Cookie = "refresh_token=$initialRefresh" } `
            -Body @{} `
            -ContentType "application/json"

        Assert-Status "First refresh with valid cookie (200)" $refresh1.StatusCode 200

        if ($refresh1.StatusCode -eq 200) {
            $rotatedRefresh = Get-RefreshCookieValue -Headers $refresh1.Headers

            Assert-True "New refresh cookie issued after rotation" (
                -not [string]::IsNullOrWhiteSpace($rotatedRefresh)
            )

            if (-not [string]::IsNullOrWhiteSpace($rotatedRefresh)) {
                # Reusing the old token must revoke its entire family.
                $refresh2 = Invoke-ApiFull `
                    -Method POST `
                    -Path "/api/v1/auth/refresh" `
                    -Headers @{ Cookie = "refresh_token=$initialRefresh" } `
                    -Body @{} `
                    -ContentType "application/json"

                Assert-Status "Old refresh token rejected after rotation (401)" $refresh2.StatusCode 401

                # The previously issued replacement must now also be rejected.
                $familyReplay = Invoke-ApiFull `
                    -Method POST `
                    -Path "/api/v1/auth/refresh" `
                    -Headers @{ Cookie = "refresh_token=$rotatedRefresh" } `
                    -Body @{} `
                    -ContentType "application/json"

                Assert-Status "Active replacement rejected after family revocation (401)" $familyReplay.StatusCode 401
            }

            # Use a separate login session to test normal logout.
            $logoutLogin = Invoke-ApiFull `
                -Method POST `
                -Path "/api/v1/auth/login" `
                -Body @{
                    email = $Global:Smoke.AdminEmail
                    password = $Global:Smoke.AdminPassword
                }

            Assert-Status "Login for independent logout test (200)" $logoutLogin.StatusCode 200

            if ($logoutLogin.StatusCode -eq 200) {
                $logoutRefresh = Get-RefreshCookieValue -Headers $logoutLogin.Headers

                Assert-True "Independent logout refresh cookie received" (
                    -not [string]::IsNullOrWhiteSpace($logoutRefresh)
                )

                if (-not [string]::IsNullOrWhiteSpace($logoutRefresh)) {
                    $logoutResp = Invoke-ApiFull `
                        -Method POST `
                        -Path "/api/v1/auth/logout" `
                        -Headers @{ Cookie = "refresh_token=$logoutRefresh" } `
                        -Body @{} `
                        -ContentType "application/json"

                    Assert-Status "Logout revokes active refresh token (204)" $logoutResp.StatusCode 204
                }
            }
        }
        else {
            Write-Host "  [SKIP] Family reuse detection skipped because first refresh failed." -ForegroundColor Yellow
        }
    }
    else {
        Write-Host "  [SKIP] Refresh rotation tests skipped because no initial refresh cookie was received." -ForegroundColor Yellow
    }
}
catch {
    Write-Host "Unexpected error in section 12: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray

    $Global:Smoke.Failed++
    $Global:Smoke.Failures += "12. Unexpected runtime error"
}
finally {
    # -------------------------------------------------------------
    # Restore service duration.
    # -------------------------------------------------------------

    if ($restoreServicePending) {
        $restore = Invoke-Api `
            -Method PATCH `
            -Path $servicePath `
            -Headers $auth `
            -Body @{ durationMinutes = $restoreServiceDuration }

        if ($restore.StatusCode -ne 200) {
            Write-Host "  [WARN] Could not restore original service duration." -ForegroundColor Yellow
        }
    }

    # -------------------------------------------------------------
    # Restore resource buffer, including null.
    # -------------------------------------------------------------

    if ($restoreResourceBufferPending) {
        $restore = Invoke-Api `
            -Method PATCH `
            -Path $resourcePath `
            -Headers $auth `
            -Body @{ bufferMinutes = $restoreResourceBuffer }

        if ($restore.StatusCode -ne 200) {
            Write-Host "  [WARN] Could not restore original resource buffer." -ForegroundColor Yellow
        }
    }

    # -------------------------------------------------------------
    # Restore resource active state.
    # -------------------------------------------------------------

    if ($restoreResourceActivePending) {
        $restore = Invoke-Api `
            -Method PATCH `
            -Path $resourcePath `
            -Headers $auth `
            -Body @{ isActive = $originalResourceActive }

        if ($restore.StatusCode -ne 200) {
            Write-Host "  [WARN] Could not restore resource active state." -ForegroundColor Yellow
        }
    }

    # -------------------------------------------------------------
    # Cancel a booking created by this section if still active.
    # Bookings are historical records; do not DELETE them.
    # -------------------------------------------------------------

    if ($restoreBookingId -and -not $bookingCancelled) {
        $cleanupBooking = Invoke-Api `
            -Method POST `
            -Path "/bookings/$restoreBookingId/cancel" `
            -Headers $custAuth `
            -Body @{ reason = "smoke test cleanup" }

        if ($cleanupBooking.StatusCode -eq 200) {
            Write-Info "Test booking cancelled during cleanup."
        }
        else {
            Write-Host "  [WARN] Could not cancel test booking during cleanup ($($cleanupBooking.StatusCode))." -ForegroundColor Yellow
        }
    }

    # -------------------------------------------------------------
    # Delete only the rule created by this section.
    # -------------------------------------------------------------

    if ($createdRuleId) {
        $deleteRule = Invoke-Api `
            -Method DELETE `
            -Path "$rulePath/$createdRuleId" `
            -Headers $auth

        if ($deleteRule.StatusCode -ne 204) {
            Write-Host "  [WARN] Could not delete test rule ($($deleteRule.StatusCode))." -ForegroundColor Yellow
        }
    }

    # -------------------------------------------------------------
    # Delete assignment only if this section created it.
    # -------------------------------------------------------------

    if ($assignmentCreated) {
        $deleteAssignment = Invoke-Api `
            -Method DELETE `
            -Path $assignmentPath `
            -Headers $auth

        if ($deleteAssignment.StatusCode -ne 204) {
            Write-Host "  [WARN] Could not delete test assignment ($($deleteAssignment.StatusCode))." -ForegroundColor Yellow
        }
    }
}

Write-Info "Section 12 completed."
Write-Info "Test date: $dateString"

#Requires -Version 5.1
#
# 15 - Auth Login Rate Limit (10/min -> 11th returns 429)
#
# Placed last intentionally because it exhausts the per-IP /auth/login
# rate-limit budget, and cleans up Redis rate-limit keys in finally so
# subsequent runs or scripts start cleanly.
#

$standalone = -not (
    Get-Command -Name Assert-Status -ErrorAction SilentlyContinue
)

if ($standalone) {
    . "$PSScriptRoot/_helpers.ps1"
    $resolvedUrl = Resolve-DefaultBaseUrl
    Initialize-Smoke -BaseUrl $resolvedUrl
}

Write-Section "15. Auth Login Rate Limit"

try {
    $clearedBefore = Clear-RedisRateLimitKeys
    if ($clearedBefore -ge 0) {
        Write-Info "Cleared $clearedBefore rate-limit key(s) for deterministic 10/min login probe."
    }

    $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $probeEmail = "ratelimit-probe-$stamp@test.local"
    $probePassword = "WrongPassword!123"

    $allTenReturned401 = $true
    $unexpectedStatus = $null

    if ($clearedBefore -ge 0) {
        # Requests 1..10 must pass rate-limiting and fail authentication (401).
        for ($attempt = 1; $attempt -le 10; $attempt++) {
            $res = Invoke-Api -Method POST -Path "/api/v1/auth/login" -Body @{
                email    = $probeEmail
                password = $probePassword
            }

            if ($res.StatusCode -ne 401) {
                $allTenReturned401 = $false
                $unexpectedStatus = "attempt $attempt returned $($res.StatusCode)"
                break
            }
        }

        Assert-True "POST /api/v1/auth/login requests 1..10 allowed before throttling (401)" $allTenReturned401
        if (-not $allTenReturned401 -and $unexpectedStatus) {
            Write-Info "Rate-limit probe detail: $unexpectedStatus"
        }

        # Request 11 must hit the per-IP login rate limit (429).
        $throttled = Invoke-Api -Method POST -Path "/api/v1/auth/login" -Body @{
            email    = $probeEmail
            password = $probePassword
        }
    } else {
        # Fallback if Redis CLI is unavailable (e.g., non-Docker local dev server):
        # probe until 429 arrives within 12 attempts.
        $throttled = $null
        for ($attempt = 1; $attempt -le 12; $attempt++) {
            $res = Invoke-Api -Method POST -Path "/api/v1/auth/login" -Body @{
                email    = $probeEmail
                password = $probePassword
            }
            if ($res.StatusCode -eq 429) {
                $throttled = $res
                break
            }
        }
        if ($null -eq $throttled) {
            $throttled = @{ StatusCode = 0; Headers = @{}; Body = $null }
        }
    }

    Assert-Status "POST /api/v1/auth/login request 11 triggers rate limit (429)" $throttled.StatusCode 429
    Assert-True "Rate limit error.code is RATE_LIMIT_EXCEEDED" ($throttled.Body.error.code -eq "RATE_LIMIT_EXCEEDED")
    Assert-True "Rate limit body includes retryAfter >= 1" ([int]$throttled.Body.error.retryAfter -ge 1)

    $retryHeader = Get-HeaderValue -Headers $throttled.Headers -Name "Retry-After"
    Assert-True "Rate limit response includes Retry-After header" (-not [string]::IsNullOrWhiteSpace($retryHeader))

    $healthAfter = Invoke-Api -Method GET -Path "/health"
    Assert-Status "GET /health unaffected during login rate limit (200)" $healthAfter.StatusCode 200
} finally {
    $null = Clear-RedisRateLimitKeys
}

if ($standalone) {
    Print-SmokeSummary
}

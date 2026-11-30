#Requires -Version 5.1

param(
    [string]$BaseUrl = "",
    [string]$AdminEmail = "admin@reservio.local",
    [string]$AdminPassword = "AdminPassword!123",
    [switch]$SkipRedisOutage,
    [switch]$IncludeLoad
)

$ErrorActionPreference = "Stop"

. "$PSScriptRoot/_helpers.ps1"

$resolvedUrl = if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
    Resolve-DefaultBaseUrl
} else {
    $BaseUrl
}

Initialize-Smoke -BaseUrl $resolvedUrl -AdminEmail $AdminEmail -AdminPassword $AdminPassword

Write-Host ""
Write-Host "=======================================================" -ForegroundColor Magenta
Write-Host "  RESERVIO API - FULL LIVE SMOKE & E2E SUITE" -ForegroundColor Magenta
Write-Host "=======================================================" -ForegroundColor Magenta
Write-Host "  Base URL: $($Global:Smoke.BaseUrl)"
Write-Host "  Admin:    $($Global:Smoke.AdminEmail)"
Write-Host ""

Write-Host "  Clearing rate limit keys in Redis..." -ForegroundColor DarkGray
$clearedKeys = Clear-RedisRateLimitKeys
if ($clearedKeys -gt 0) {
    Write-Host "  Cleared $clearedKeys rate-limit key(s)" -ForegroundColor DarkGray
} elseif ($clearedKeys -lt 0) {
    Write-Host "  [WARN] Could not clear Redis rate-limit keys (Docker Redis unavailable)" -ForegroundColor Yellow
}
Write-Host ""

$health = Invoke-Api -Method GET -Path "/health"
if ($health.StatusCode -ne 200) {
    Write-Host ""
    Write-Host "API is not reachable at $($Global:Smoke.BaseUrl)" -ForegroundColor Red
    Write-Host "Start Docker with: docker compose up -d --build (port 3000) or pnpm dev:api (port 3001)" -ForegroundColor Red
    exit 1
}

$ready = Invoke-Api -Method GET -Path "/ready"
Assert-Status "GET /ready before smoke suite (200)" $ready.StatusCode 200
if ($ready.StatusCode -eq 200 -and $ready.Body.checks) {
    Assert-True "PostgreSQL check is healthy" ($ready.Body.checks.postgres -eq $true)
    Assert-True "Redis check is healthy" ($ready.Body.checks.redis -eq $true)
}

$startedAt = Get-Date

$sections = @(
    "01-auth.ps1",
    "02-business.ps1",
    "03-location.ps1",
    "04-service.ps1",
    "05-resource.ps1",
    "06-service-resource.ps1",
    "07-availability-rules.ps1",
    "08-availability-exceptions.ps1",
    "09-availability.ps1",
    "10-bookings.ps1",
    "11-production-scenarios.ps1",
    "12-client-scenarios.ps1",
    "13-redis-failure-tolerance.ps1",
    "14-concurrency-and-security.ps1",
    "15-auth-rate-limit.ps1"
)

if ($SkipRedisOutage) {
    $sections = @($sections | Where-Object { $_ -ne "13-redis-failure-tolerance.ps1" })
}

foreach ($file in $sections) {
    $path = Join-Path $PSScriptRoot $file
    if (-not (Test-Path $path)) {
        Write-Host "Missing smoke file: $file" -ForegroundColor Red
        exit 1
    }

    . $path

    if ($Global:Smoke.Failed -gt 0) {
        Write-Host ""
        Write-Host "Aborting remaining sections: $($Global:Smoke.Failed) failure(s) so far." -ForegroundColor Red
        break
    }
}

$elapsed = (Get-Date) - $startedAt

Print-SmokeSummary

Write-Host ""
Write-Host "  Duration: $([math]::Round($elapsed.TotalSeconds, 2))s" -ForegroundColor Gray
Write-Host ""

if ($IncludeLoad) {
    $loadScript = Join-Path (Split-Path -Parent $PSScriptRoot) "load\run-load-test.ps1"
    if (Test-Path $loadScript) {
        & $loadScript -BaseUrl $Global:Smoke.BaseUrl
    }
}

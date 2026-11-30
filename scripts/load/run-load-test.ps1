#Requires -Version 5.1

param(
    [string]$BaseUrl = "http://localhost:3000",
    [string]$AdminEmail = "admin@reservio.local",
    [string]$AdminPassword = "AdminPassword!123",
    [int]$Users = 50,
    [int]$MaxConcurrency = 100,
    [int]$HealthSeconds = 4,
    [switch]$VerifyWorker
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw "Node.js is required to run scripts/load/load-test.mjs"
}

$scriptPath = Join-Path $PSScriptRoot "load-test.mjs"

$argsList = @(
    $scriptPath,
    "--base-url", $BaseUrl,
    "--admin-email", $AdminEmail,
    "--admin-password", $AdminPassword,
    "--users", "$Users",
    "--max-concurrency", "$MaxConcurrency",
    "--health-seconds", "$HealthSeconds"
)

if ($VerifyWorker) {
    $argsList += "--verify-worker"
}

& node @argsList
exit $LASTEXITCODE

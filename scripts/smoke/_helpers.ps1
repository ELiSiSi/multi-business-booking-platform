#Requires -Version 5.1
#
# Shared helpers for the smoke test suite.
# Dot-source this from each test file.
#

Add-Type -AssemblyName System.Net.Http
[System.Net.ServicePointManager]::Expect100Continue = $false

if (-not (Get-Variable -Name "Smoke" -Scope Global -ErrorAction SilentlyContinue)) {
    $Global:Smoke = @{
        BaseUrl        = "http://localhost:3000"
        AdminEmail     = "admin@reservio.local"
        AdminPassword  = "AdminPassword!123"

        Passed         = 0
        Failed         = 0
        Failures       = @()

        AdminToken     = $null
        AdminAuth      = @{}
        CustomerToken  = $null
        CustomerAuth   = @{}
        CustomerEmail  = $null

        BusinessId     = $null
        LocationId     = $null
        ServiceId      = $null
        ResourceId     = $null
        RuleId         = $null
        ExceptionId    = $null
    }
}

function Resolve-DefaultBaseUrl {
    param(
        [string]$Preferred = "http://localhost:3000"
    )

    $candidates = @($Preferred, "http://localhost:3000", "http://localhost:3001") | Select-Object -Unique
    foreach ($candidate in $candidates) {
        try {
            $resp = Invoke-WebRequest -Uri "$candidate/health" -Method GET -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
            if ([int]$resp.StatusCode -eq 200) {
                return $candidate
            }
        } catch {}
    }

    return $Preferred
}

function Initialize-Smoke {
    param(
        [string]$BaseUrl = "http://localhost:3000",
        [string]$AdminEmail = "admin@reservio.local",
        [string]$AdminPassword = "AdminPassword!123"
    )
    # Reset smoke counters for a fresh run.
    $Global:Smoke.Passed = 0
    $Global:Smoke.Failed = 0
    $Global:Smoke.Failures = @()

    $Global:Smoke.BaseUrl = $BaseUrl.TrimEnd('/')
    $Global:Smoke.AdminEmail = $AdminEmail
    $Global:Smoke.AdminPassword = $AdminPassword
}

function Write-Section {
    param([string]$Text)
    Write-Host ""
    Write-Host "=======================================================" -ForegroundColor Cyan
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host "=======================================================" -ForegroundColor Cyan
}

function Write-Info {
    param([string]$Text)
    Write-Host "  [INFO] $Text" -ForegroundColor Gray
}

function Assert-Status {
    param(
        [string]$Name,
        $Actual,
        $Expected
    )
    if ($Actual -eq $Expected) {
        Write-Host "  [OK]   $Name ($Actual)" -ForegroundColor Green
        $Global:Smoke.Passed++
    } else {
        Write-Host "  [FAIL] $Name (expected $Expected, got $Actual)" -ForegroundColor Red
        $Global:Smoke.Failed++
        $Global:Smoke.Failures += $Name
    }
}

function Assert-True {
    param(
        [string]$Name,
        [bool]$Condition
    )
    if ($Condition) {
        Write-Host "  [OK]   $Name" -ForegroundColor Green
        $Global:Smoke.Passed++
    } else {
        Write-Host "  [FAIL] $Name" -ForegroundColor Red
        $Global:Smoke.Failed++
        $Global:Smoke.Failures += $Name
    }
}

function Get-HeaderValue {
    param(
        $Headers,
        [string]$Name
    )
    if ($null -eq $Headers) { return $null }

    foreach ($k in $Headers.Keys) {
        if ([string]::Equals([string]$k, $Name, [System.StringComparison]::OrdinalIgnoreCase)) {
            $val = $Headers[$k]
            if ($val -is [System.Array]) {
                return ($val -join ", ")
            }
            return [string]$val
        }
    }

    return $null
}

function Invoke-Api {
    param(
        [string]$Method,
        [string]$Path,
        [hashtable]$Headers = @{},
        $Body = $null
    )

    $uri = "$($Global:Smoke.BaseUrl)$Path"

    $params = @{
        Uri             = $uri
        Method          = $Method
        Headers         = $Headers
        UseBasicParsing = $true
        TimeoutSec      = 30
        ErrorAction     = "Stop"
    }

    if ($null -ne $Body) {
        $params.Body        = ($Body | ConvertTo-Json -Compress -Depth 10)
        $params.ContentType = "application/json"
    } elseif ($Method -in @("POST", "PATCH", "PUT")) {
        $params.Body        = "{}"
        $params.ContentType = "application/json"
    }

    try {
        $response = Invoke-WebRequest @params
        $parsed = $null
        try { $parsed = $response.Content | ConvertFrom-Json } catch {}

        $respHeaders = @{}
        foreach ($key in $response.Headers.Keys) {
            $respHeaders[[string]$key] = $response.Headers[$key]
        }

        return @{
            StatusCode = [int]$response.StatusCode
            Headers    = $respHeaders
            Body       = $parsed
            Raw        = $response.Content
        }
    } catch {
        $status = 0
        $content = $null
        $respHeaders = @{}

        if ($_.ErrorDetails -and -not [string]::IsNullOrWhiteSpace($_.ErrorDetails.Message)) {
            $content = $_.ErrorDetails.Message
        }

        if ($_.Exception.Response) {
            try { $status = [int]$_.Exception.Response.StatusCode } catch {}
            try {
                foreach ($key in $_.Exception.Response.Headers.AllKeys) {
                    $respHeaders[[string]$key] = $_.Exception.Response.Headers[$key]
                }
            } catch {}
            if ([string]::IsNullOrWhiteSpace($content)) {
                try {
                    $stream = $_.Exception.Response.GetResponseStream()
                    if ($stream) {
                        if ($stream.CanSeek) { $stream.Position = 0 }
                        $reader = New-Object System.IO.StreamReader($stream)
                        $content = $reader.ReadToEnd()
                        $reader.Dispose()
                        $stream.Dispose()
                    }
                } catch {}
            }
        }

        $parsed = $null
        try { $parsed = $content | ConvertFrom-Json } catch {}

        return @{
            StatusCode = $status
            Headers    = $respHeaders
            Body       = $parsed
            Raw        = $content
        }
    }
}

function Invoke-ConcurrentApi {
    param(
        [Parameter(Mandatory = $true)]
        [array]$Requests
    )

    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(30)

    try {
        $pending = New-Object System.Collections.Generic.List[object]

        foreach ($reqSpec in $Requests) {
            $methodObj = New-Object System.Net.Http.HttpMethod([string]$reqSpec.Method)
            $fullUrl = "$($Global:Smoke.BaseUrl)$($reqSpec.Path)"
            $msg = New-Object System.Net.Http.HttpRequestMessage($methodObj, $fullUrl)

            if ($reqSpec.Headers) {
                foreach ($hKey in $reqSpec.Headers.Keys) {
                    $null = $msg.Headers.TryAddWithoutValidation([string]$hKey, [string]$reqSpec.Headers[$hKey])
                }
            }

            if ($null -ne $reqSpec.Body) {
                $jsonBody = if ($reqSpec.Body -is [string]) {
                    $reqSpec.Body
                } else {
                    $reqSpec.Body | ConvertTo-Json -Compress -Depth 10
                }
                $msg.Content = New-Object System.Net.Http.StringContent($jsonBody, [System.Text.Encoding]::UTF8, "application/json")
            } elseif ($reqSpec.Method -in @("POST", "PATCH", "PUT")) {
                $msg.Content = New-Object System.Net.Http.StringContent("{}", [System.Text.Encoding]::UTF8, "application/json")
            }

            $task = $client.SendAsync($msg)
            $pending.Add([pscustomobject]@{
                Message = $msg
                Task    = $task
            })
        }

        $tasks = [System.Threading.Tasks.Task[]]($pending | ForEach-Object { $_.Task })
        try {
            [System.Threading.Tasks.Task]::WaitAll($tasks)
        } catch {
            # Individual task failures are captured below per item.
        }

        $results = @()
        foreach ($item in $pending) {
            try {
                if ($item.Task.IsFaulted -or $item.Task.IsCanceled) {
                    $errMsg = if ($item.Task.Exception) { $item.Task.Exception.Message } else { "Request canceled" }
                    $results += @{
                        StatusCode = 0
                        Body       = $null
                        Raw        = $errMsg
                    }
                    continue
                }
                $httpResp = $item.Task.Result
                $rawBody = $httpResp.Content.ReadAsStringAsync().Result
                $parsed = $null
                try { $parsed = $rawBody | ConvertFrom-Json } catch {}

                $results += @{
                    StatusCode = [int]$httpResp.StatusCode
                    Body       = $parsed
                    Raw        = $rawBody
                }
            } finally {
                $item.Message.Dispose()
            }
        }

        return ,$results
    } finally {
        $client.Dispose()
    }
}

function Clear-RedisRateLimitKeys {
    param(
        [string]$Pattern = "reservio:api:rate-limit:*"
    )

    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        return -1
    }

    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
$redisComposeArgs = @("compose", "exec", "-T")
        if (-not [string]::IsNullOrWhiteSpace($env:RESERVIO_SMOKE_REDIS_PASSWORD)) {
            $redisComposeArgs += @("-e", "REDISCLI_AUTH=$env:RESERVIO_SMOKE_REDIS_PASSWORD")
        }
        $redisScanArgs = $redisComposeArgs + @("redis", "redis-cli", "--scan", "--pattern", $Pattern)
        $keysRaw = & docker @redisScanArgs 2>$null
        if ($LASTEXITCODE -ne 0) {
            return -1
        }

        if (-not $keysRaw) {
            return 0
        }

        $keyList = @($keysRaw | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
        if ($keyList.Count -eq 0) {
            return 0
        }

        for ($i = 0; $i -lt $keyList.Count; $i += 200) {
            $endIdx = [Math]::Min($i + 199, $keyList.Count - 1)
            $batch = @($keyList[$i..$endIdx])
$redisDelArgs = $redisComposeArgs + @("redis", "redis-cli", "DEL") + $batch
            $null = & docker @redisDelArgs 2>$null
        }

        return $keyList.Count
    } catch {
        return -1
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Print-SmokeSummary {
    Write-Section "Summary"

    Write-Host ""
    Write-Host "  Passed: $($Global:Smoke.Passed)" -ForegroundColor Green
    $failedColor = if ($Global:Smoke.Failed -gt 0) { "Red" } else { "Gray" }
    Write-Host "  Failed: $($Global:Smoke.Failed)" -ForegroundColor $failedColor

    if ($Global:Smoke.Failed -gt 0) {
        Write-Host ""
        Write-Host "  Failures:" -ForegroundColor Red
        foreach ($f in $Global:Smoke.Failures) {
            Write-Host "    - $f" -ForegroundColor Red
        }
        exit 1
    }

    Write-Host ""
    Write-Host "  All smoke checks passed!" -ForegroundColor Green
}

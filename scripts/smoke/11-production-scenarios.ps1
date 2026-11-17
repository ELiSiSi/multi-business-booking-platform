#Requires -Version 5.1
#
# 11 - Production-oriented HTTP scenarios
# Covers:
# - Public availability
# - Availability cache behavior
# - Inactive resource must not serve cached availability (B02)
# - Missing service-resource assignment must return 404 (B02)
# - Safe cleanup of created assignment and rule
#
# Uses the existing smoke fixture created by sections 02-05.
# Does not create or delete Business, Location, Service, or Resource records.
#

. "$PSScriptRoot/_helpers.ps1"

Write-Section "11. Production HTTP Scenarios (B02)"

$auth  = $Global:Smoke.AdminAuth
$bizId = $Global:Smoke.BusinessId
$locId = $Global:Smoke.LocationId
$svcId = $Global:Smoke.ServiceId
$resId = $Global:Smoke.ResourceId

if (-not $bizId -or -not $locId -or -not $svcId -or -not $resId) {
    Write-Host "Smoke fixture is incomplete. Run sections 02-05 first." -ForegroundColor Red
    Assert-True "Production scenarios prerequisites available" $false
    return
}

$assignmentPath = "/businesses/$bizId/locations/$locId/services/$svcId/resources/$resId"
$resourcePath = "/businesses/$bizId/locations/$locId/resources/$resId"
$ruleBasePath = "/businesses/$bizId/locations/$locId/resources/$resId/availability-rules"
$availabilityBasePath = "/businesses/$bizId/locations/$locId/resources/$resId/services/$svcId/availability"

$assignmentCreated = $false
$resourceNeedsRestore = $false
$createdRuleId = $null

try {
    # ---------------------------------------------------------
    # 1. Restore service-resource assignment for this scenario
    # ---------------------------------------------------------

    $assign = Invoke-Api -Method POST -Path $assignmentPath -Headers $auth
    Assert-Status "POST service-resource assignment (201)" $assign.StatusCode 201

    if ($assign.StatusCode -eq 201) {
        $assignmentCreated = $true

        # Use the next Monday to avoid depending on a fixed historical date.
        $testDate = (Get-Date).Date.AddDays(1)

        while ($testDate.DayOfWeek -ne [System.DayOfWeek]::Monday) {
            $testDate = $testDate.AddDays(1)
        }

        $dateString = $testDate.ToString("yyyy-MM-dd")

        # -----------------------------------------------------
        # 2. Create an OPEN rule for the selected Monday
        # -----------------------------------------------------

        $rule = Invoke-Api -Method POST -Path $ruleBasePath -Headers $auth -Body @{
            weekday   = 1
            type      = "OPEN"
            startTime = "09:00"
            endTime   = "17:00"
        }

        Assert-Status "POST availability rule for production scenario (201)" $rule.StatusCode 201

        if ($rule.StatusCode -eq 201) {
            $createdRuleId = $rule.Body.data.id

            $availabilityPath = "${availabilityBasePath}?date=$dateString"

            # -------------------------------------------------
            # 3. Public availability request (no authentication)
            # -------------------------------------------------

            $first = Invoke-Api -Method GET -Path $availabilityPath

            Assert-Status "GET public availability (200)" $first.StatusCode 200

            if ($first.StatusCode -eq 200) {
                $slotCount = @($first.Body.data.slots).Count

                Assert-True "Availability returns at least one slot" ($slotCount -gt 0)
                Assert-True "Availability response includes cache metadata" (
                    $null -ne $first.Body.data.cached
                )

                # ---------------------------------------------
                # 4. Second request should be served from cache
                # ---------------------------------------------

                $second = Invoke-Api -Method GET -Path $availabilityPath

                Assert-Status "GET availability second request (200)" $second.StatusCode 200

                if ($second.StatusCode -eq 200) {
                    Assert-True "Second availability request is cached" (
                        $second.Body.data.cached -eq $true
                    )
                }

                # ---------------------------------------------
                # 5. Disable resource while availability is warm
                # ---------------------------------------------

                $disable = Invoke-Api -Method PATCH -Path $resourcePath -Headers $auth -Body @{
                    isActive = $false
                }

                Assert-Status "PATCH resource inactive (200)" $disable.StatusCode 200

                if ($disable.StatusCode -eq 200) {
                    $resourceNeedsRestore = $true

                    $inactiveAvailability = Invoke-Api -Method GET -Path $availabilityPath

                    Assert-Status "Inactive resource ignores cached availability (404)" `
                        $inactiveAvailability.StatusCode 404

                    # -----------------------------------------
                    # 6. Restore resource
                    # -----------------------------------------

                    $enable = Invoke-Api -Method PATCH -Path $resourcePath -Headers $auth -Body @{
                        isActive = $true
                    }

                    Assert-Status "PATCH resource active again (200)" $enable.StatusCode 200

                    if ($enable.StatusCode -eq 200) {
                        $resourceNeedsRestore = $false

                        $restoredAvailability = Invoke-Api -Method GET -Path $availabilityPath

                        Assert-Status "Availability works after resource reactivation (200)" `
                            $restoredAvailability.StatusCode 200
                    }
                }
            }

            # -------------------------------------------------
            # 7. Remove assignment while the rule still exists
            # -------------------------------------------------

            $unassign = Invoke-Api -Method DELETE -Path $assignmentPath -Headers $auth

            Assert-Status "DELETE service-resource assignment (204)" $unassign.StatusCode 204

            if ($unassign.StatusCode -eq 204) {
                $assignmentCreated = $false

                $unassignedAvailability = Invoke-Api -Method GET -Path $availabilityPath

                Assert-Status "Missing assignment ignores cached availability (404)" `
                    $unassignedAvailability.StatusCode 404
            }
        }
    }
}
catch {
    Write-Host "Unexpected error in production scenarios: $($_.Exception.Message)" -ForegroundColor Red
    $Global:Smoke.Failed++
    $Global:Smoke.Failures += "11. Unexpected runtime error"
}
finally {
    # ---------------------------------------------------------
    # Cleanup: restore resource if a previous request failed
    # ---------------------------------------------------------

    if ($resourceNeedsRestore) {
        $restore = Invoke-Api -Method PATCH -Path $resourcePath -Headers $auth -Body @{
            isActive = $true
        }

        Assert-Status "Cleanup: restore resource active (200)" $restore.StatusCode 200
    }

    # ---------------------------------------------------------
    # Cleanup: remove assignment only if this test created it
    # ---------------------------------------------------------

    if ($assignmentCreated) {
        $cleanupAssignment = Invoke-Api -Method DELETE -Path $assignmentPath -Headers $auth

        Assert-True "Cleanup: assignment removed or already absent" (
            $cleanupAssignment.StatusCode -in @(204, 404)
        )
    }

    # ---------------------------------------------------------
    # Cleanup: delete only the rule created by this test
    # ---------------------------------------------------------

    if ($createdRuleId) {
        $cleanupRule = Invoke-Api -Method DELETE -Path "$ruleBasePath/$createdRuleId" -Headers $auth

        Assert-Status "Cleanup: production scenario rule deleted (204)" `
            $cleanupRule.StatusCode 204
    }
}

Write-Info "Production scenarios completed."
Write-Info "Test date: $(if ($dateString) { $dateString } else { 'Not generated' })"
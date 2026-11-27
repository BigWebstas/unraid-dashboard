<#
.SYNOPSIS
Registers (or removes) Windows Scheduled Tasks for Unraid Dashboard background polling and daily AI digest.

.DESCRIPTION
Creates two scheduled tasks on the IIS host:
  1. UnraidDashboard-Poll    - runs `php tools\poll.php --quiet` every 1 minute for 24/7 graph history,
                               auto AI notification triage, and headless webhook alerting.
  2. UnraidDashboard-Digest  - runs `php tools\poll.php --digest --quiet` once daily (default 07:30)
                               to send an AI Fleet Health Digest to configured webhooks.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1
powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1 -DigestTime "08:00"
powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1 -Uninstall
#>
param(
    [string]$PhpPath = "",
    [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
    [string]$DigestTime = "07:30",
    [switch]$SkipDigest,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$pollTaskName = "UnraidDashboard-Poll"
$digestTaskName = "UnraidDashboard-Digest"

if ($Uninstall) {
    foreach ($name in @($pollTaskName, $digestTaskName)) {
        if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $name -Confirm:$false
            Write-Host "Removed scheduled task: $name"
        } else {
            Write-Host "Task not found (skipped): $name"
        }
    }
    exit 0
}

if (-not $PhpPath) {
    $cmd = Get-Command php.exe -ErrorAction SilentlyContinue
    if ($cmd) {
        $PhpPath = $cmd.Source
    } else {
        $candidates = Get-ChildItem -Path "C:\Program Files\PHP*", "C:\PHP*" -Filter "php.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($candidates) { $PhpPath = $candidates.FullName }
    }
}

if (-not $PhpPath -or -not (Test-Path $PhpPath)) {
    throw "Could not find php.exe. Pass -PhpPath 'C:\path\to\php.exe'."
}

$pollScript = Join-Path $AppDir "tools\poll.php"
if (-not (Test-Path $pollScript)) {
    throw "Could not find $pollScript. Pass -AppDir to your unraid-dashboard folder."
}

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Limited

# 1. Every-minute metrics, alerts, webhooks, and auto-triage poller
$pollAction = New-ScheduledTaskAction -Execute $PhpPath -Argument "`"$pollScript`" --quiet" -WorkingDirectory $AppDir
$pollTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 1) `
    -RepetitionDuration (New-TimeSpan -Days 3650)

Register-ScheduledTask -TaskName $pollTaskName -Action $pollAction -Trigger $pollTrigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Host "Registered $pollTaskName (every 1 minute) using $PhpPath"

# 2. Optional daily AI Fleet Health Digest
if (-not $SkipDigest) {
    $digestAction = New-ScheduledTaskAction -Execute $PhpPath -Argument "`"$pollScript`" --digest --quiet" -WorkingDirectory $AppDir
    $digestTrigger = New-ScheduledTaskTrigger -Daily -At $DigestTime
    Register-ScheduledTask -TaskName $digestTaskName -Action $digestAction -Trigger $digestTrigger -Settings $settings -Principal $principal -Force | Out-Null
    Write-Host "Registered $digestTaskName (daily at $DigestTime) using $PhpPath"
}

Write-Host "Done. Verify in Task Scheduler or run: Start-ScheduledTask -TaskName $pollTaskName"

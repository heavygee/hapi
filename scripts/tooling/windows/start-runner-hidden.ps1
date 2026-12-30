# Supervised HAPI runner (fleet auto-upgrade). Invoked by Scheduled Task / VBS.
#
# REQUIRED for Windows fleet pets. Without HAPI_RUNNER_SUPERVISED=1 and Resolve-HapiExecutable,
# a stub that always launches %LOCALAPPDATA%\Programs\Hapi\hapi.exe will pin the box forever
# on the installer binary — Upgrade downloads land in ~/.hapi\bin but never become the running
# process (OOS-WIN10 2026-12-09: banners + 10m RPC timeouts).
#
# Install: copy to %USERPROFILE%\.hapi\start-runner-hidden.ps1 and register the HAPI Runner task
# to run this file (see register-hapi-runner-task.ps1 on fleet boxes).
$ErrorActionPreference = 'Stop'

# Single-instance guard. The "HAPI Runner" scheduled task carries both a
# BootTrigger and a LogonTrigger so autologon can fire both for the same
# boot, and any later interactive/RDP logon re-fires the LogonTrigger again.
# MultipleInstancesPolicy=IgnoreNew does not help: start-runner-hidden.vbs
# launches us via shell.Run(cmdLine, 0, False) — fire-and-forget — so the
# wscript.exe action Scheduler tracks exits in milliseconds, long before
# this loop is even running. By the time a second trigger fires, Scheduler
# sees no tracked instance and happily starts another one. Enforce the
# invariant ourselves instead of relying on Scheduler trigger hygiene.
# Global\ (not session-local): on an operator desktop (not just an
# autologon-only build VM) the console and an RDP logon for the same
# account are two different Terminal Services sessions, and a session-
# scoped mutex would not arbitrate across them.
$hapiSupervisorMutex = New-Object System.Threading.Mutex($false, 'Global\HapiRunnerSupervisor')
try {
    $hapiSupervisorAcquired = $hapiSupervisorMutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
    # A previous supervisor died without releasing; we now own it.
    $hapiSupervisorAcquired = $true
}
if (-not $hapiSupervisorAcquired) {
    exit 0
}

$hapiHome = Join-Path $env:USERPROFILE '.hapi'
$binDir = Join-Path $hapiHome 'bin'
$env:HAPI_CONFIG_DIR = $hapiHome
$env:HAPI_RUNNER_SUPERVISED = '1'

foreach ($envName in @('cursor.env', 'claude-setup-token.env')) {
    $envFile = Join-Path $hapiHome $envName
    if (Test-Path $envFile) {
        Get-Content $envFile | ForEach-Object {
            if ($_ -match '^\s*#' -or $_ -notmatch '=') { return }
            $parts = $_ -split '=', 2
            if ($parts.Count -eq 2) {
                Set-Item -Path ("env:" + $parts[0].Trim()) -Value $parts[1].Trim()
            }
        }
    }
}

function Resolve-HapiExecutable {
    $default = Join-Path $binDir 'hapi.exe'
    $markerPath = Join-Path $binDir '.hapi-upgrade-target'
    if (-not (Test-Path $markerPath)) { return $default }
    try {
        $target = Get-Content $markerPath -Raw | ConvertFrom-Json
        if ($target.path -and (Test-Path $target.path)) { return $target.path }
    } catch {}
    return $default
}

function Clear-StaleRunnerArtifacts {
    $statePath = Join-Path $hapiHome 'runner.state.json'
    $lockPath = Join-Path $hapiHome 'runner.lock'
    foreach ($path in @($statePath, $lockPath)) {
        if (-not (Test-Path $path)) { continue }
        try {
            if ($path -eq $lockPath) {
                $lockPid = [int](Get-Content $path -Raw).Trim()
                if ($lockPid -gt 0 -and -not (Get-Process -Id $lockPid -ErrorAction SilentlyContinue)) {
                    Remove-Item $path -Force -ErrorAction SilentlyContinue
                }
                continue
            }
            $state = Get-Content $path -Raw | ConvertFrom-Json
            $runnerPid = [int]$state.pid
            if ($runnerPid -le 0 -or -not (Get-Process -Id $runnerPid -ErrorAction SilentlyContinue)) {
                Remove-Item $path -Force -ErrorAction SilentlyContinue
            }
        } catch {
            Remove-Item $path -Force -ErrorAction SilentlyContinue
        }
    }
}

# Override with HAPI_WORKSPACE_ROOTS (`;`-separated) or edit below for the box.
$workspaceRoots = @()
if ($env:HAPI_WORKSPACE_ROOTS) {
    $workspaceRoots = $env:HAPI_WORKSPACE_ROOTS -split ';' | Where-Object { $_ -and (Test-Path $_) }
}
if (-not $workspaceRoots) {
    $docs = Join-Path $env:USERPROFILE 'Documents'
    if (Test-Path $docs) { $workspaceRoots = @($docs) }
}

$runnerArgs = @('runner', 'start-sync')
foreach ($root in $workspaceRoots) {
    $runnerArgs += @('--workspace-root', $root)
}

while ($true) {
    Clear-StaleRunnerArtifacts
    $hapiExe = Resolve-HapiExecutable
    if (-not (Test-Path $hapiExe)) {
        Start-Sleep -Seconds 15
        continue
    }
    Set-Location $hapiHome
    & $hapiExe @runnerArgs
    Start-Sleep -Seconds 10
}

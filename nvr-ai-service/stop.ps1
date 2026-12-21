<#
.SYNOPSIS
  Stops the NVR AI service cleanly: it finishes open requests (5 s at most), closes connections, removes its token
  file. If it has not gone after -TimeoutSec, it is ended by force.
#>
param([int]$TimeoutSec = 20)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$run = Join-Path $root 'run'
$pidFile = Join-Path $run 'service.pid'
$py = Join-Path $root '.venv\Scripts\python.exe'
if (-not (Test-Path $pidFile)) { Write-Host 'Not running (no run\service.pid).'; exit 0 }
$p = Get-Process -Id ([int](Get-Content $pidFile)) -ErrorAction SilentlyContinue
if (-not $p -or $p.Path -ne $py) { Write-Host 'Not running.'; Remove-Item $pidFile; exit 0 }

New-Item -ItemType File -Force (Join-Path $run 'stop.request') | Out-Null
if ($p.WaitForExit($TimeoutSec * 1000)) {
  Write-Host "Stopped (pid $($p.Id))."
} else {
  Write-Host "Did not stop in $TimeoutSec s; ending it."
  # The .venv python.exe is a launcher with the real interpreter as its child: end the whole tree.
  & taskkill.exe /PID $p.Id /T /F | Out-Null
  Remove-Item (Join-Path $run 'session.json') -ErrorAction SilentlyContinue
}
Remove-Item $pidFile, (Join-Path $run 'stop.request') -ErrorAction SilentlyContinue

<#
.SYNOPSIS
  Starts the NVR AI service in the background (hidden window), or in this window with -Foreground.
  It listens on ws://127.0.0.1:8797/v1 only. Settings: NVR_AI_* environment variables (see README).
.PARAMETER Foreground
  Run in this window; Ctrl+C stops it cleanly.
.PARAMETER Wait
  After starting in the background, wait until every engine is ready (or this many seconds pass).
#>
param([switch]$Foreground, [int]$Wait = 0)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$py = Join-Path $root '.venv\Scripts\python.exe'
if (-not (Test-Path $py)) { throw 'No .venv: run .\setup.ps1 first' }
$run = Join-Path $root 'run'
New-Item -ItemType Directory -Force $run, (Join-Path $root 'logs') | Out-Null
$pidFile = Join-Path $run 'service.pid'

if (Test-Path $pidFile) {
  $old = Get-Process -Id ([int](Get-Content $pidFile)) -ErrorAction SilentlyContinue
  if ($old -and $old.Path -eq $py) { Write-Host "Already running (pid $($old.Id))."; exit 0 }
  Remove-Item $pidFile
}

if ($Foreground) {
  & $py -I (Join-Path $root 'run_service.py')
  exit $LASTEXITCODE
}

$p = Start-Process -FilePath $py -ArgumentList @('-I', "`"$(Join-Path $root 'run_service.py')`"", '--quiet') `
  -WorkingDirectory $root -WindowStyle Hidden -PassThru `
  -RedirectStandardError (Join-Path $root 'logs\stderr.log') -RedirectStandardOutput (Join-Path $root 'logs\stdout.log')
Set-Content -Path $pidFile -Value $p.Id -Encoding ascii
Write-Host "Started (pid $($p.Id)). Log: logs\service.log"

$session = Join-Path $run 'session.json'
$deadline = (Get-Date).AddSeconds(15)
while (-not (Test-Path $session) -and -not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
if ($p.HasExited) { Write-Host 'It stopped at once; see logs\service.log and logs\stderr.log'; exit 1 }
if ($Wait -gt 0) { & $py -I (Join-Path $root 'ctl.py') wait $Wait; exit $LASTEXITCODE }

<#
.SYNOPSIS
  One-time setup: the .venv with pinned packages (checked by hash) and the three model files (checked by sha256).
.PARAMETER ModelsFrom
  Folder holding dfine\ and faces\ as in nvr-viewer\public\vendor (default: the nvr-viewer checkout next to this folder).
.PARAMETER Dev
  Also install the test tools (pytest).
#>
param(
  [string]$ModelsFrom = (Join-Path $PSScriptRoot '..\nvr-viewer\public\vendor'),
  [switch]$Dev
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$python = (Get-Command py -ErrorAction SilentlyContinue)
if ($python) { $base = @('py', '-3.13') } else { $base = @('python') }
if (-not (Test-Path '.venv\Scripts\python.exe')) {
  Write-Host 'Creating .venv (Python 3.13)'
  & $base[0] $base[1..($base.Length - 1)] -m venv .venv
  if ($LASTEXITCODE -ne 0) { throw 'could not create .venv' }
}
$py = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'

# pypi.nvidia.com holds the TensorRT wheel; every file is still checked against requirements.txt's hashes.
& $py -m pip install --disable-pip-version-check --require-hashes --extra-index-url https://pypi.nvidia.com -r requirements.txt
if ($LASTEXITCODE -ne 0) { throw 'pip install failed' }
if ($Dev) {
  & $py -m pip install --disable-pip-version-check --require-hashes -r requirements-dev.txt
  if ($LASTEXITCODE -ne 0) { throw 'pip install (dev) failed' }
}

$models = @{
  'dfine\dfine_s_obj365.onnx'                 = '372feaa33ac6ba67d7df8589628f6abc395b3c6981c4edc70dfcfe2949751120'
  'faces\face_detection_yunet_2023mar.onnx'   = '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'
  'faces\face_recognition_sface_2021dec.onnx' = '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'
}
New-Item -ItemType Directory -Force 'models' | Out-Null
foreach ($rel in $models.Keys) {
  $dest = Join-Path 'models' (Split-Path $rel -Leaf)
  if (-not (Test-Path $dest)) { Copy-Item (Join-Path $ModelsFrom $rel) $dest }
  $hash = (Get-FileHash $dest -Algorithm SHA256).Hash.ToLower()
  if ($hash -ne $models[$rel]) { Remove-Item $dest; throw "$rel does not match its pinned sha256" }
  Write-Host "model ok: $dest"
}
foreach ($notice in 'dfine\NOTICE.txt', 'faces\NOTICE.txt') {
  $src = Join-Path $ModelsFrom $notice
  if (Test-Path $src) { Copy-Item $src (Join-Path 'models' ("NOTICE-" + (Split-Path (Split-Path $notice) -Leaf) + '.txt')) -Force }
}
Write-Host 'Setup done. Start with .\start.ps1 (the first start builds the TensorRT engines: about 10-20 minutes).'

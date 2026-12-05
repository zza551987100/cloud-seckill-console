$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'capture-extension'
$target = Join-Path $root 'public/capture-extension.zip'
if (Test-Path $target) { Remove-Item $target -Force }
Compress-Archive -Path $source -DestinationPath $target -Force
Write-Host "Built $target"

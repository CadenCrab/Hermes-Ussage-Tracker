# Install the Hermes Usage Tracker into Hermes Desktop's plugin folder.
$ErrorActionPreference = 'Stop'
$root = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $HOME '.hermes' }
$dest = Join-Path $root 'desktop-plugins\hermes-usage-tracker'
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -Force (Join-Path $PSScriptRoot 'desktop\plugin.js') (Join-Path $dest 'plugin.js')
Write-Host "Installed to $dest\plugin.js"
Write-Host "Hermes Desktop loads it within a few seconds (or Ctrl+K -> Reload desktop plugins)."

[CmdletBinding()]
param(
  [string]$Bundle,
  [string]$InstallDirectory = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\DeepSeek Harness'),
  [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
# Use the Desktop-owned official CLI. Never run pnpm or edit profile files here.
if (!$Bundle) {
  $root = Split-Path $PSScriptRoot -Parent
  $version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  $Bundle = Join-Path $root "dsh-session-delete-$version.tgz"
}
$archive = (Resolve-Path -LiteralPath $Bundle).Path
$cli = Join-Path $InstallDirectory 'resources\runtime\cli\bin\dsh.cmd'
$desktop = Join-Path $InstallDirectory 'DeepSeek Harness.exe'
if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or [IO.Path]::GetExtension($archive) -ne '.tgz') {
  throw 'Expected an existing .tgz bundle.'
}
if (-not (Test-Path -LiteralPath $cli -PathType Leaf) -or -not (Test-Path -LiteralPath $desktop -PathType Leaf)) {
  throw 'Desktop official CLI not found. Specify the correct -InstallDirectory; do not substitute an unrelated system dsh command.'
}
# Fail closed even if an inaccessible process does not expose its executable path.
$running = @(Get-Process -ErrorAction Stop | Where-Object {
  $_.ProcessName -eq [IO.Path]::GetFileNameWithoutExtension($desktop)
})
if ($CheckOnly) {
  [pscustomobject]@{ Bundle = $archive; CLI = $cli; Profile = 'desktop'; DesktopRunning = ($running.Count -gt 0); CanInstall = ($running.Count -eq 0) }
  return
}
if ($running.Count -gt 0) {
  throw 'DSH is still running. Completely quit DeepSeek Harness (including the tray), then run this script from an external PowerShell window. No installation was attempted.'
}
Write-Host 'Installing into the desktop profile using the official offline CLI. Do not open DSH until this command finishes.'
& $cli plugin --profile desktop add $archive
if ($LASTEXITCODE -ne 0) { throw "Official CLI installation failed (exit $LASTEXITCODE). Keep its diagnostic output; do not retry blindly." }
Write-Host 'Installation command succeeded. Reopen DeepSeek Harness, refresh its page, and verify the installed version and deletion status.'

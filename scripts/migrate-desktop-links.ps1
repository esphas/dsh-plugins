# One-time Windows Desktop migration, not a publishing or self-update script.
[CmdletBinding()]
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$modules = Join-Path $dshHome 'profiles\desktop\node_modules'
$names = @('dsh-composer-enter-bindings', 'dsh-session-delete')
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw "Desktop CLI not found: $cli" }

function Test-DesktopRunning {
  return [bool]@(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -eq 'DeepSeek Harness' }).Count
}
function Get-PendingLinks {
  foreach ($name in $names) {
    $release = Join-Path $root ".local-releases\$name"
    $installed = Join-Path $modules $name
    if (!(Test-Path -LiteralPath $installed -PathType Container)) { throw "Expected an existing Desktop installation: $installed" }
    foreach ($dir in @($release, $installed)) {
      $manifest = Get-Content -LiteralPath (Join-Path $dir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($manifest.name -ne $name -or !$manifest.dsh.bundle.patch) { throw "Unexpected package: $dir" }
      if ($dir -eq $release) {
        $expectedVersion = $manifest.version
        if ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Not an independent directory: $dir" }
        foreach ($entry in @($manifest.dsh.bundle.patch) + @($manifest.exports.PSObject.Properties.Value)) {
          foreach ($lang in 'zh','en') {
            if (!(Test-Path -LiteralPath (Join-Path $dir ($entry.Replace('*', $lang))) -PathType Leaf)) { throw "Missing entry: $name $entry" }
          }
        }
      }
    }
    $item = Get-Item -LiteralPath $installed
    if ($item.LinkType) {
      $target = [string](@($item.Target)[0])
      if (!$target) { throw "Cannot resolve link: $installed" }
      if (![IO.Path]::IsPathRooted($target)) { $target = Join-Path $modules $target }
      $actual = [IO.Path]::GetFullPath($target)
      if ($actual -eq $release) { Write-Host "Linked: $name $expectedVersion -> $release"; continue }
      if ($actual -ne (Join-Path $root "plugins\$name")) { throw "Unexpected existing link: $actual" }
    }
    Write-Host "Pending: $name $($manifest.version) -> $expectedVersion at $release"
    "link:$release"
  }
}
$pending = @(Get-PendingLinks)
if ($CheckOnly) {
  [pscustomobject]@{ Profile = 'desktop'; Pending = $pending.Count; DesktopRunning = (Test-DesktopRunning); CLI = $cli }
  return
}
if (!$pending.Count) { Write-Host 'Already linked. No changes needed.'; return }
if (Test-DesktopRunning) {
  Write-Host 'Waiting for you to quit DeepSeek Harness completely, including the tray. Ctrl+C cancels before installation.'
  $deadline = [DateTime]::UtcNow.AddMinutes(15)
  while (Test-DesktopRunning) {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'Desktop still running. No installation attempted.' }
    Start-Sleep -Seconds 1
  }
}
$pending = @(Get-PendingLinks)
if ($pending.Count) {
  if (Test-DesktopRunning) { throw 'Desktop reopened. No installation attempted.' }
  Write-Host 'Switching links with the official Desktop CLI. Keep DSH closed until verification finishes.'
  & $cli plugin --profile desktop add @pending
  if ($LASTEXITCODE -ne 0) { throw "Desktop CLI failed ($LASTEXITCODE). Keep the output for diagnosis." }
  if (@(Get-PendingLinks).Count) { throw 'Link verification failed. Keep the output for diagnosis.' }
}
Write-Host 'OK: both release links verified. Reopen DeepSeek Harness now.' -ForegroundColor Green

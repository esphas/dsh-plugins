# PowerShell 7. Run from a DSH development session; never changes the active profile or link.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Node, [string]$Candidate)
$ErrorActionPreference = 'Stop'
if (!$env:DSH_INSTALL_DIR -or !$env:DSH_NODE_EXECUTABLE) { throw 'Desktop runtime environment required.' }
function Invoke-ElectronTest([string]$Name) {
  & "$PSScriptRoot\electron.ps1" -Script "$PSScriptRoot\$Name.mjs"
  if ($LASTEXITCODE) { throw "$Name failed ($LASTEXITCODE)" }
}
# prepare audits live files and refuses an unknown version BEFORE staging sources.
Invoke-ElectronTest 'prepare-upstream'
foreach ($name in @('build', 'test')) {
  & $Node "$PSScriptRoot\$name.mjs"
  if ($LASTEXITCODE) { throw "$name failed ($LASTEXITCODE)" }
}
foreach ($name in @('esm', 'storage', 'host', 'client', 'lifecycle')) {
  Invoke-ElectronTest "smoke-$name"
}
if ($Candidate) {
  & "$PSScriptRoot\electron.ps1" -Script '--expose-internals' -ScriptArgs @("$PSScriptRoot\smoke-linked.mjs", (Resolve-Path -LiteralPath $Candidate).Path)
  if ($LASTEXITCODE) { throw "Linked candidate failed ($LASTEXITCODE)" }
} else {
  Write-Host 'Source tests passed. Pack and run smoke-linked on the unpacked candidate before publishing.'
}

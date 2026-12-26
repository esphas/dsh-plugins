# Optional guard for a GUI-only entry point. Call before starting the application.
[CmdletBinding()]
param([switch]$IsolatedWindow, [string[]]$ApplicationArgs = @())
$ErrorActionPreference = 'Stop'
if (!$IsolatedWindow -or $env:MULTIVERSE_DESKTOP -cnotmatch '^Multiverse-[0-9a-f]{32}$' -or
    ($ApplicationArgs -match '^--?(headless|no-window)(=|$)')) {
    throw 'Expected an explicit windowed test on a Multiverse desktop. Nothing launched.'
}
& (Join-Path $PSScriptRoot '../dist/multiverse.exe') --check
if ($LASTEXITCODE -ne 0) { throw 'Private desktop verification failed. Nothing launched.' }

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$csc = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$null = New-Item -ItemType Directory -Force -Path "$root/dist"
& $csc /nologo /target:exe /platform:x64 /optimize+ /warnaserror+ /reference:System.Drawing.dll "/out:$root\dist\multiverse.exe" "$root\native\Runner.cs" "$root\native\Preview.cs"
if ($LASTEXITCODE) { throw 'Failed to compile the multiverse runner' }

param([string]$Node = 'node', [string]$Pnpm, [switch]$FullSmoke)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
if (!$env:DSH_INSTALL_DIR -or !$env:DSH_NODE_EXECUTABLE) { throw 'Use a DSH Desktop PowerShell session.' }
& "$root/scripts/build.ps1"
$stage = Join-Path $root ('dist\candidate-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $stage
Push-Location $root
try {
    if ($Pnpm) { & $Node $Pnpm pack --pack-destination $stage }
    else { & pnpm pack --pack-destination $stage }
    if ($LASTEXITCODE) { throw 'pack failed' }
    $archive = (Get-ChildItem -LiteralPath $stage -Filter '*.tgz' -File).FullName
    & tar -xf $archive -C $stage
    if ($LASTEXITCODE) { throw 'unpack failed' }
    $release = Join-Path $stage 'package'
    $icon = [xml]::new()
    $icon.Load("$release/icon.svg")
    if ($icon.DocumentElement.LocalName -ne 'svg' -or (Get-Item "$release/icon.svg").Length -gt 262144) { throw 'Invalid SVG' }
    # Routine releases run the selected linked check once, in the shared queue.
    if (!$FullSmoke) {
        Write-Output "Packed (not tested): $release" (Get-FileHash -LiteralPath $archive).Hash
        return
    }
    $start = [Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
    foreach ($arg in @('--expose-internals',"$release\scripts\smoke-linked.mjs",$release)) { $start.ArgumentList.Add($arg) }
    $proc = [Diagnostics.Process]::Start($start)
    $stdout = $proc.StandardOutput.ReadToEndAsync()
    $stderr = $proc.StandardError.ReadToEndAsync()
    if (!$proc.WaitForExit(90000)) { $proc.Kill($true); throw 'Smoke test timed out' }
    Write-Output $stdout.Result $stderr.Result
    $version = (Get-Content -LiteralPath "$release\package.json" -Raw | ConvertFrom-Json).version
    if ($proc.ExitCode -or $stdout.Result.TrimEnd().Split("`n")[-1] -cne "PASS: linked multiverse@$version") { throw "Linked smoke failed: $($proc.ExitCode)" }
    Write-Output "Candidate: $release" (Get-FileHash -LiteralPath $archive).Hash
} finally { Pop-Location }

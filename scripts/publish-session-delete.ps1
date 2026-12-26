# Legacy only. Use local_updates.py for all new releases, including single-package updates.
[CmdletBinding(DefaultParameterSetName='Now')]
param(
  [Parameter(ParameterSetName='Check', Mandatory)][switch]$CheckOnly,
  [Parameter(ParameterSetName='Arm', Mandatory)][switch]$AfterExit,
  [Parameter(ParameterSetName='Arm', Mandatory)][string]$Version,
  [Parameter(ParameterSetName='Arm', Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$Sha256,
  [Parameter(ParameterSetName='Arm')][ValidateRange(1,60)][int]$TimeoutMinutes = 30,
  [Parameter(ParameterSetName='Status', Mandatory)][switch]$Status,
  [Parameter(ParameterSetName='Cancel', Mandatory)][switch]$Cancel,
  [string]$Python = (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe')
)
$ErrorActionPreference = 'Stop'
if ($PSCmdlet.ParameterSetName -in 'Now','Arm') {
  throw 'Legacy publication retired. Use scripts/local_updates.py status, diagnose and stage instead.'
}
if (!(Test-Path -LiteralPath $Python -PathType Leaf)) { throw 'Specify -Python with the bundled Python 3.12 executable.' }
$arguments = @('-I','-B',(Join-Path $PSScriptRoot 'publish_session_delete.py'),$PSCmdlet.ParameterSetName.ToLowerInvariant())
& $Python @arguments
if ($LASTEXITCODE -ne 0) { throw "Session Delete publication failed ($LASTEXITCODE). Check the diagnostic above." }

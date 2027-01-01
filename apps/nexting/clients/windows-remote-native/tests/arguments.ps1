param([string]$Executable = (Join-Path $PSScriptRoot '../out/nexting-remote-native.exe'))
$ErrorActionPreference = 'Stop'
$cases = @('', '0', '999', '30001', '-1000', '1000x', '99999999999999999999999999999999999999999')
foreach ($value in $cases) {
  $output = & $Executable --loopback --timeout-ms $value 2>$null
  if ($LASTEXITCODE -ne 2 -or $output) { throw "Invalid timeout was accepted: '$value'" }
}
$output = & $Executable --serve --timeout-ms 1000 2>$null
if ($LASTEXITCODE -ne 2 -or $output) { throw 'Unsupported service-mode arguments were accepted.' }
Write-Output "PASS: $($cases.Count + 1) invalid invocations rejected before capture."

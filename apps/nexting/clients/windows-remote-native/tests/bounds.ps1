param([string]$Executable = (Join-Path $PSScriptRoot '../out/nexting-remote-native.exe'))
$ErrorActionPreference = 'Stop'
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = (Resolve-Path -LiteralPath $Executable).Path
$start.Arguments = '--loopback --timeout-ms 1000'
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$process = [System.Diagnostics.Process]::new()
$process.StartInfo = $start
try {
  if (!$process.Start()) { throw 'Could not start bounded test.' }
  $output = $process.StandardOutput.ReadToEndAsync()
  $errors = $process.StandardError.ReadToEndAsync()
  if (!$process.WaitForExit(8000)) {
    $process.Kill()
    $process.WaitForExit()
    throw 'Worker exceeded deadline plus cleanup allowance.'
  }
  $text = $output.GetAwaiter().GetResult()
  $null = $errors.GetAwaiter().GetResult()
  $receipt = $text.Trim() | ConvertFrom-Json
  # A sufficiently fast desktop may complete in one second. Both outcomes must
  # terminate and give an honest receipt; a hung native cleanup is a failure.
  if ($process.ExitCode -notin @(0, 1) -or !$receipt.cleanedUp -or $receipt.transportReady -ne $false) {
    throw "Bounded native cleanup failed: $text"
  }
  if (($process.ExitCode -eq 0) -ne $receipt.success) { throw 'Exit status disagrees with success receipt.' }
  Write-Output 'PASS: one-second media deadline exits with explicit cleanup receipt.'
} finally {
  if ($process.Id -and !$process.HasExited) { $process.Kill(); $process.WaitForExit() }
  $process.Dispose()
}

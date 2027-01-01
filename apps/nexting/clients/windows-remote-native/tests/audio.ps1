param(
  [string]$Node = 'node',
  [string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$exe = (Resolve-Path -LiteralPath (Join-Path $root 'out/nexting-remote-native.exe')).Path
$out = Join-Path $root 'out/audio-tests'
New-Item -ItemType Directory -Force $out | Out-Null
& (Join-Path $PSScriptRoot 'system-audio.ps1') -VcVars $VcVars
$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged\' + $exe.Replace('\', '#')
function Read-WorkerMicrophone {
  if (!(Test-Path -LiteralPath $registry)) { return [ordered]@{ exists = $false; start = $null; stop = $null } }
  $entry = Get-ItemProperty -LiteralPath $registry
  return [ordered]@{ exists = $true; start = [string]$entry.LastUsedTimeStart; stop = [string]$entry.LastUsedTimeStop }
}
$before = Read-WorkerMicrophone
$duringChanged = $false
$started = [DateTime]::UtcNow.ToString('o')
$process = New-Object System.Diagnostics.Process
$process.StartInfo.FileName = (Get-Command $Node).Source
$process.StartInfo.Arguments = '--test --test-name-pattern="audio" "' + (Join-Path $PSScriptRoot 'protocol.test.mjs') + '"'
$process.StartInfo.UseShellExecute = $false
$process.StartInfo.CreateNoWindow = $true
$process.StartInfo.RedirectStandardOutput = $true
$process.StartInfo.RedirectStandardError = $true
$didStart = $false
$timedOut = $false
try {
  $didStart = $process.Start()
  if (!$didStart) { throw 'Audio protocol test process did not start.' }
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  $deadline = [DateTime]::UtcNow.AddSeconds(90)
  while (!$process.WaitForExit(100)) {
    $sample = Read-WorkerMicrophone
    if ($sample.start -ne $before.start -or ($sample.exists -and $sample.stop -eq '0')) { $duringChanged = $true }
    if ([DateTime]::UtcNow -ge $deadline) { $timedOut = $true; $process.Kill(); break }
  }
  $process.WaitForExit()
  $code = $process.ExitCode
  Write-Output $stdout.GetAwaiter().GetResult()
  $errors = $stderr.GetAwaiter().GetResult()
  if ($errors) { Write-Output $errors }
} finally {
  if ($didStart -and !$process.HasExited) { $process.Kill(); $process.WaitForExit() }
  $process.Dispose()
}
$after = Read-WorkerMicrophone
$unchanged = !$duringChanged -and $before.start -eq $after.start -and $before.stop -eq $after.stop -and $before.exists -eq $after.exists
$receipt = [ordered]@{
  version = 1; type = 'systemAudioAcceptance'; success = $code -eq 0 -and !$timedOut -and $unchanged
  startedUtc = $started; finishedUtc = [DateTime]::UtcNow.ToString('o')
  executable = $exe; executableSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  dllSha256 = (Get-FileHash -LiteralPath (Join-Path $root 'out/libwebrtc.dll') -Algorithm SHA256).Hash.ToLowerInvariant()
  registryPath = $registry; before = $before; after = $after
  microphoneUnchanged = $unchanged; observedMicrophoneActiveOrChanged = $duringChanged
  protocolExitCode = $code; timedOut = $timedOut
  indicatorObservation = 'not_observed_native_desktop_surface_unavailable'
}
$json = $receipt | ConvertTo-Json -Depth 5
Set-Content -LiteralPath (Join-Path $out 'receipt.json') -Value $json -Encoding utf8
Write-Output $json
if (!$receipt.success) { throw 'System audio acceptance failed.' }

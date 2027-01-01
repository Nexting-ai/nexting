param(
  [string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat',
  [ValidateSet('Closed', 'Open')][string]$ExpectedMicrophoneState = 'Closed'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
$phase0Deps = Join-Path $deps 'audio-phase0'
$sdk = Join-Path $phase0Deps 'libwebrtc-x64-release'
$out = Join-Path $root 'out/audio-phase0'
$archive = Join-Path $deps 'libwebrtc.m144.7559.09.zip'
$expectedArchive = '55bde16897e83f3bcaf001ba72c2189e96197193c3160a5eeb154f769fd6551d'
$expectedDll = 'd7df94ed827b0b08884ab7c79ca764e6b20c0eebf4252db37b37a2dbcfb658f2'
if (!(Test-Path -LiteralPath $archive)) {
  New-Item -ItemType Directory -Force $deps | Out-Null
  Invoke-WebRequest 'https://github.com/webrtc-sdk/libwebrtc/releases/download/libwebrtc.m144.7559.09/libwebrtc-win-x64-release.zip' -OutFile $archive
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedArchive) { throw 'Pinned WebRTC archive SHA256 mismatch.' }
Expand-Archive -LiteralPath $archive -DestinationPath $phase0Deps -Force
if ((Get-FileHash -LiteralPath (Join-Path $sdk 'lib/libwebrtc.dll') -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedDll) { throw 'Phase 0 requires the unmodified pinned WebRTC DLL.' }
if ((Get-FileHash -LiteralPath (Join-Path $deps 'json.hpp') -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6') { throw 'Pinned JSON header SHA256 mismatch.' }
if (!(Test-Path -LiteralPath $VcVars)) { throw 'MSVC environment script missing.' }
New-Item -ItemType Directory -Force $out | Out-Null
$exe = Join-Path $out 'nexting-audio-phase0.exe'
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MD /DWIN32 /DLIB_WEBRTC_API_DLL /DRTC_DESKTOP_DEVICE /I"$sdk\include" /I"$deps" "$PSScriptRoot\audio_phase0.cpp" /Fo"$out\audio_phase0.obj" /Fe"$exe" /link "$sdk\lib\libwebrtc.dll.lib" ws2_32.lib
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'build.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'Audio Phase 0 probe build failed.' }
Copy-Item -LiteralPath (Join-Path $sdk 'lib/libwebrtc.dll') -Destination $out -Force
$exe = (Resolve-Path -LiteralPath $exe).Path
$consentPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged\' + $exe.Replace('\', '#')
function Read-ProbeConsent {
  if (!(Test-Path -LiteralPath $consentPath)) { return [ordered]@{ exists = $false; start = $null; stop = $null } }
  $values = Get-ItemProperty -LiteralPath $consentPath
  return [ordered]@{ exists = $true; start = [string]$values.LastUsedTimeStart; stop = [string]$values.LastUsedTimeStop }
}
function Test-ProbeConsentStopped($Snapshot) {
  if (!$Snapshot.exists) { return $true }
  $startTime = [long]0
  $stopTime = [long]0
  return [long]::TryParse([string]$Snapshot.start, [ref]$startTime) -and
    [long]::TryParse([string]$Snapshot.stop, [ref]$stopTime) -and
    $startTime -gt 0 -and $stopTime -gt 0 -and $stopTime -ge $startTime
}
$before = Read-ProbeConsent
$startedUtc = [DateTime]::UtcNow.ToString('o')
$observedActive = $false
$during = $null
$process = New-Object System.Diagnostics.Process
$process.StartInfo.FileName = $exe
$process.StartInfo.WorkingDirectory = $out
$process.StartInfo.UseShellExecute = $false
$process.StartInfo.CreateNoWindow = $true
$process.StartInfo.RedirectStandardOutput = $true
$process.StartInfo.RedirectStandardError = $true
$native = $null
$timedOut = $false
$processStarted = $false
$exitCode = $null
$errorText = ''
$nativeReceiptError = $false
try {
  if (!$process.Start()) { throw 'Audio Phase 0 process did not start.' }
  $processStarted = $true
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  $deadline = [DateTime]::UtcNow.AddSeconds(35)
  while (!$process.WaitForExit(100)) {
    $snapshot = Read-ProbeConsent
    if ($snapshot.exists -and $snapshot.start -ne $before.start) {
      if (!$during -or $snapshot.stop -eq '0') { $during = $snapshot }
      if ($snapshot.stop -eq '0') { $observedActive = $true }
    }
    if ([DateTime]::UtcNow -ge $deadline) { $timedOut = $true; $process.Kill(); break }
  }
  $process.WaitForExit()
  $exitCode = $process.ExitCode
  $nativeText = $stdout.GetAwaiter().GetResult()
  $errorText = $stderr.GetAwaiter().GetResult()
  if (!$timedOut -and $nativeText.Trim()) {
    try { $native = $nativeText | ConvertFrom-Json } catch { $nativeReceiptError = $true }
  }
} finally {
  if ($processStarted -and !$process.HasExited) { $process.Kill(); $process.WaitForExit() }
  $process.Dispose()
}
# CapabilityAccessManager can publish the stop asynchronously after process exit.
# A previous run's stop must not count as closure for a newer start timestamp.
$stopDeadline = [DateTime]::UtcNow.AddSeconds(3)
do {
  $after = Read-ProbeConsent
  if (Test-ProbeConsentStopped $after) { break }
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $stopDeadline)
$opened = $observedActive -or ($after.exists -and $after.start -ne $before.start)
$stopped = Test-ProbeConsentStopped $after
$pass = !$timedOut -and !$nativeReceiptError -and $exitCode -eq 0 -and $native.success -and $native.cleanedUp -and
  $native.type -eq 'audioPhase0' -and $native.version -eq 1 -and $native.customSource -and
  $native.generatedSilenceOnly -and $native.sendOnly -and $native.receiveOnly -and
  $native.packetsSent -ge 20 -and $native.packetsReceived -ge 20 -and $native.decodedCallbacks -ge 20 -and
  $stopped -and ($opened -eq ($ExpectedMicrophoneState -eq 'Open'))
$receipt = [ordered]@{
  version = 1; type = 'audioPhase0Consent'; success = $pass
  startedUtc = $startedUtc; finishedUtc = [DateTime]::UtcNow.ToString('o')
  sdk = 'm144.7559.09'; sdkArchiveSha256 = $expectedArchive
  dllSha256 = (Get-FileHash -LiteralPath (Join-Path $out 'libwebrtc.dll') -Algorithm SHA256).Hash.ToLowerInvariant()
  exe = $exe; exeSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  registryPath = $consentPath; before = $before; during = $during; after = $after
  observedMicrophoneActive = $observedActive; microphoneOpened = $opened; microphoneStopped = $stopped
  expectedMicrophoneState = $ExpectedMicrophoneState
  indicatorObservation = 'not_observed_native_desktop_surface_unavailable'
  nativeExitCode = $exitCode; timedOut = $timedOut; nativeReceiptError = $nativeReceiptError; native = $native
  nativeStderrEmpty = [string]::IsNullOrWhiteSpace($errorText)
}
$receiptJson = $receipt | ConvertTo-Json -Depth 8
Set-Content -LiteralPath (Join-Path $out 'receipt.json') -Value $receiptJson -Encoding utf8
Set-Content -LiteralPath (Join-Path $out ('receipt-' + $ExpectedMicrophoneState.ToLowerInvariant() + '.json')) -Value $receiptJson -Encoding utf8
Write-Output $receiptJson
if (!$pass) { throw 'Audio Phase 0 gate failed; see the metadata-only receipt above.' }

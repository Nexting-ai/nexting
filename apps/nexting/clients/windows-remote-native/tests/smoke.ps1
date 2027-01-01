param([string]$Executable = (Join-Path $PSScriptRoot '../out/nexting-remote-native.exe'))
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $Executable)) { throw 'Native worker executable is missing; real media proof is unavailable.' }
$output = & $Executable --loopback --timeout-ms 20000
if ($LASTEXITCODE -ne 0) { throw "Local media proof failed: $output" }
$receipt = ($output | Select-Object -Last 1) | ConvertFrom-Json
if ($receipt.version -ne 1 -or $receipt.type -ne 'loopbackResult' -or !$receipt.success) { throw 'Missing successful versioned loopback receipt.' }
if ($receipt.transportReady -ne $false) { throw 'Probe must never advertise production readiness.' }
if ($receipt.capturedFrames -lt 3 -or $receipt.decodedFrames -lt 3 -or $receipt.encodedFrames -lt 3) { throw 'Real capture/encode/decode counters are missing.' }
if ($receipt.codec -ne 'video/H264' -or $receipt.decodedCrc32 -notmatch '^[0-9a-f]{8}$') { throw 'H264 and decoded frame evidence are missing.' }
if ($receipt.controlReceived -lt 2 -or $receipt.motionReceived -lt 2) { throw 'Both channel directions must deliver.' }
if (!$receipt.cleanedUp) { throw 'Worker cleanup did not complete.' }
$receipt | ConvertTo-Json -Compress

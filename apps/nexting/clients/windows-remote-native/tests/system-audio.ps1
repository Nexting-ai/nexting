param([string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root 'out/system-audio-tests'
New-Item -ItemType Directory -Force $out | Out-Null
$exe = Join-Path $out 'system-audio-tests.exe'
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MD "$PSScriptRoot\system_audio.cpp" /Fo"$out\system_audio.obj" /Fe"$exe"
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'build.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'System audio test build failed.' }
& $exe --buffer
if ($LASTEXITCODE -ne 0) { throw 'Audio buffer tests failed.' }
& $exe --cancel
if ($LASTEXITCODE -ne 0) { throw 'Audio capture cancellation tests failed.' }
foreach ($mode in @('--process', '--endpoint')) {
  $capture = $null; $tone = $null
  try {
    $capture = Start-Process -FilePath $exe -ArgumentList $mode -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $out 'capture.json') -RedirectStandardError (Join-Path $out 'capture-error.txt')
    $tone = Start-Process -FilePath $exe -ArgumentList '--tone' -PassThru -WindowStyle Hidden
    if (!$capture.WaitForExit(12000)) { throw 'Loopback capture test timed out.' }
    $capture.Refresh()
    Get-Content -LiteralPath (Join-Path $out 'capture.json')
    Get-Content -LiteralPath (Join-Path $out 'capture-error.txt')
    if ($capture.ExitCode -ne 0) { throw 'Loopback capture test failed.' }
    if (!$tone.WaitForExit(3000)) { throw 'Generated tone playback timed out.' }
    $tone.Refresh()
    if ($tone.ExitCode -ne 0) { throw 'Generated tone playback failed.' }
  } finally {
    foreach ($child in @($capture, $tone)) {
      if ($null -ne $child) { if (!$child.HasExited) { $child.Kill(); $child.WaitForExit() }; $child.Dispose() }
    }
  }
}

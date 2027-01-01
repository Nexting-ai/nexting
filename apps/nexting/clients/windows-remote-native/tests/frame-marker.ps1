param([string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root 'out/frame-marker-tests'
New-Item -ItemType Directory -Force $out | Out-Null
if (!(Test-Path -LiteralPath $VcVars)) { throw 'MSVC environment script missing.' }
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MD /utf-8 "$PSScriptRoot\frame_marker.cpp" /Fo"$out\frame_marker.obj" /Fe"$out\frame-marker-tests.exe"
if errorlevel 1 exit /b 1
"$out\frame-marker-tests.exe"
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'test.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'frame_marker compile or tests failed.' }

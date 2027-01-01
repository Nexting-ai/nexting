param([string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root 'out/capture-recovery-tests'
New-Item -ItemType Directory -Force $out | Out-Null
if (!(Test-Path -LiteralPath $VcVars)) { throw 'MSVC environment script missing.' }
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MD /utf-8 "$PSScriptRoot\capture_recovery.cpp" /Fo"$out\capture_recovery.obj" /Fe"$out\capture-recovery-tests.exe"
if errorlevel 1 exit /b 1
"$out\capture-recovery-tests.exe"
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'test.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'capture_recovery compile or tests failed.' }

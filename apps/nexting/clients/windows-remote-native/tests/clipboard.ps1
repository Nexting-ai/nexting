param([string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
$out = Join-Path $root 'out/clipboard-tests'
New-Item -ItemType Directory -Force $out | Out-Null
if (!(Test-Path -LiteralPath (Join-Path $deps 'json.hpp'))) { throw 'Pinned JSON header missing. Run scripts/build.ps1 dependency setup first.' }
if (!(Test-Path -LiteralPath $VcVars)) { throw 'MSVC environment script missing.' }
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /utf-8 /MD /I"$deps" "$PSScriptRoot\clipboard.cpp" /Fo"$out\clipboard.obj" /Fe"$out\clipboard-tests.exe"
if errorlevel 1 exit /b 1
"$out\clipboard-tests.exe"
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'test.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'Clipboard protocol tests failed.' }

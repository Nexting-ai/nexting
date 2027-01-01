param([string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
$out = Join-Path $root 'out/display-switch-tests'
New-Item -ItemType Directory -Force $out | Out-Null
$header = Join-Path $deps 'json.hpp'
if (!(Test-Path -LiteralPath $header) -or (Get-FileHash -LiteralPath $header -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6') { throw 'Pinned JSON header missing or SHA256 mismatch. Run scripts/build.ps1 dependency setup first.' }
if (!(Test-Path -LiteralPath $VcVars)) { throw 'MSVC environment script missing.' }
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MD /utf-8 /I"$deps" "$PSScriptRoot\display_switch.cpp" /Fo"$out\display_switch.obj" /Fe"$out\display-switch-tests.exe"
if errorlevel 1 exit /b 1
"$out\display-switch-tests.exe"
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'test.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'display_switch compile or tests failed.' }

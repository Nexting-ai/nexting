param(
    [string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
$out = Join-Path $root 'out\tests'
New-Item -ItemType Directory -Force $out | Out-Null
$jsonHeader = Join-Path $deps 'json.hpp'
if (!(Test-Path -LiteralPath $jsonHeader -PathType Leaf)) {
    throw 'json.hpp missing in .deps of this folder; run scripts/build.ps1 first'
}
if (!(Test-Path -LiteralPath $VcVars -PathType Leaf)) {
    throw 'MSVC environment script missing.'
}
$exe = Join-Path $out 'virtual_mic_tests.exe'
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /utf-8 /std:c++17 /EHsc /W4 /WX /MT /I"$deps" "$PSScriptRoot\virtual_mic.cpp" /Fo"$out\virtual_mic.obj" /Fe"$exe"
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'build-virtual-mic.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'Virtual mic unit test build failed.' }
& $exe
if ($LASTEXITCODE -ne 0) { throw 'Virtual mic unit tests failed.' }

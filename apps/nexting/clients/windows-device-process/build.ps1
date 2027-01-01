param([string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $VcVars)) { throw 'Pass -VcVars with the x64 MSVC environment script path.' }
$out = Join-Path $PSScriptRoot 'out'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$source = Join-Path $PSScriptRoot 'src/main.cpp'
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MT /utf-8 "$source" /Fo"$out\main.obj" /Fe"$out\nexting-device-process.exe"
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'build.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'Windows process helper build failed.' }
Write-Output (Join-Path $out 'nexting-device-process.exe')

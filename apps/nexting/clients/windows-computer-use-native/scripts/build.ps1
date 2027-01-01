param(
  [string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat',
  [string]$JsonHeader
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root 'out'
if (!$JsonHeader) { $JsonHeader = Join-Path $root '../windows-remote-native/.deps/json.hpp' }
if (!(Test-Path -LiteralPath $JsonHeader)) { throw 'Build windows-remote-native dependencies first or provide -JsonHeader.' }
if ((Get-FileHash -LiteralPath $JsonHeader -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6') { throw 'Pinned JSON header SHA256 mismatch.' }
if (!(Test-Path -LiteralPath $VcVars)) { throw 'Pass -VcVars for the x64 MSVC environment.' }
New-Item -ItemType Directory -Force $out | Out-Null
$include = Split-Path (Resolve-Path -LiteralPath $JsonHeader) -Parent
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MT /utf-8 /I"$include" "$root\src\main.cpp" /Fo"$out\main.obj" /Fe"$out\nexting-computer-use.exe" /link user32.lib ole32.lib oleaut32.lib uiautomationcore.lib gdi32.lib windowscodecs.lib dwmapi.lib
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MT /utf-8 /I"$include" "$root\tests\fixture.cpp" /Fo"$out\fixture.obj" /Fe"$out\app-control-fixture.exe" /link user32.lib gdi32.lib comctl32.lib
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'build.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'Windows Computer Use MSVC build failed.' }
Write-Output (Join-Path $out 'nexting-computer-use.exe')

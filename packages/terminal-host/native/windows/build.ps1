param(
  [string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat',
  [string]$JsonHeader = ''
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (!$JsonHeader) { $JsonHeader = Join-Path $root '.deps/json.hpp' }
if (!(Test-Path $JsonHeader)) { throw "Save json.hpp from the nlohmann/json 3.11.3 release as $JsonHeader first." }
$include = Split-Path -Parent (Resolve-Path $JsonHeader)
if ((Get-FileHash $JsonHeader -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6') { throw 'Pinned JSON header mismatch.' }
New-Item -ItemType Directory -Force (Join-Path $root 'bin') | Out-Null
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /MT /D_WIN32_WINNT=0x0A00 /I"$include" "$root\helper.cpp" /Fo"$root\bin\helper.obj" /Fe"$root\bin\terminal-conpty.exe" /link advapi32.lib userenv.lib version.lib
exit /b %errorlevel%
"@
Set-Content (Join-Path $root 'bin/build.cmd') $batch -Encoding ascii
& $env:ComSpec /d /c (Join-Path $root 'bin/build.cmd')
if ($LASTEXITCODE -ne 0) { throw 'ConPTY helper MSVC build failed.' }

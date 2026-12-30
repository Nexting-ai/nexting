param([string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$native = Join-Path $root '../../../windows-remote-native'
$json = Join-Path $native '.deps/json.hpp'
if (!(Test-Path $json)) { throw 'Build windows-remote-native pinned dependencies first.' }
if ((Get-FileHash $json -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6') { throw 'Pinned JSON header mismatch.' }
New-Item -ItemType Directory -Force (Join-Path $root 'bin') | Out-Null
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /W4 /MT /D_WIN32_WINNT=0x0A00 /I"$native\.deps" "$root\helper.cpp" /Fo"$root\bin\helper.obj" /Fe"$root\bin\terminal-conpty.exe" /link advapi32.lib userenv.lib version.lib
exit /b %errorlevel%
"@
Set-Content (Join-Path $root 'bin/build.cmd') $batch -Encoding ascii
& $env:ComSpec /d /c (Join-Path $root 'bin/build.cmd')
if ($LASTEXITCODE -ne 0) { throw 'ConPTY helper MSVC build failed.' }

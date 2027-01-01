param(
    [string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat',
    [switch]$ProtocolOnly
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
node (Join-Path $root 'scripts/terminal-schema.mjs') --check
if ($LASTEXITCODE -ne 0) { throw 'Generated terminal schema drift' }
$out=Join-Path $root 'out/terminal-tests'
New-Item -ItemType Directory -Force $out | Out-Null
$batch=@"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /utf-8 /std:c++17 /EHsc /W4 /MD /I"$root\.deps" "$root\tests\terminal_protocol.cpp" /Fo"$out\protocol.obj" /Fe"$out\protocol.exe"
exit /b %errorlevel%
"@
Set-Content (Join-Path $out 'build.cmd') $batch -Encoding ascii
& $env:ComSpec /d /c (Join-Path $out 'build.cmd')
if ($LASTEXITCODE -ne 0) { throw 'Terminal codec compile failed' }
# The fixtures live at the repository root, wherever this folder sits below it.
$repository=$root
while ($repository -and !(Test-Path (Join-Path $repository 'shared/remote-terminal/fixtures'))) { $repository=Split-Path $repository -Parent }
if (!$repository) { throw 'shared/remote-terminal/fixtures not found' }
& (Join-Path $out 'protocol.exe') (Join-Path $repository 'shared/remote-terminal/fixtures')
if ($LASTEXITCODE -ne 0) { throw 'Terminal codec vectors failed' }
if (!$ProtocolOnly) {
    node --test (Join-Path $PSScriptRoot 'terminal-data-only.test.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Terminal data-only worker tests failed' }
}

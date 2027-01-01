param([Parameter(Mandatory=$true)][string]$VcVars)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'out/test-file-channel.exe'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $out) | Out-Null
$cmd = "`"$VcVars`" && cl /nologo /EHsc /std:c++17 /W4 /WX `"$PSScriptRoot\file_channel.cpp`" /Fe:`"$out`""
cmd /c $cmd
if ($LASTEXITCODE -ne 0) { throw 'file_channel compile failed' }
& $out
if ($LASTEXITCODE -ne 0) { throw 'file_channel test failed' }

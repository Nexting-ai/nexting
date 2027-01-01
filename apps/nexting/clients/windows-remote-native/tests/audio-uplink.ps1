param(
    [string]$VcVars = 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat',
    [string]$Archive = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
$sdk = Join-Path $deps 'libwebrtc-x64-release'
$out = Join-Path $root 'out\audio-uplink'
New-Item -ItemType Directory -Force $out | Out-Null

if (!(Test-Path -LiteralPath (Join-Path $sdk 'lib\libwebrtc.dll'))) {
    if (!$Archive) {
        $Archive = Join-Path $deps 'libwebrtc.m144.7559.09.no-audio-devices.1.zip'
    }
    if (!(Test-Path -LiteralPath $Archive)) {
        throw "Pinned no-audio-devices WebRTC archive missing: $Archive"
    }
    $expected = 'e492abd4c233ddd3cfd44eb13d66855d69737b9daa918b6055e8778135ef167f'
    if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
        throw 'Pinned WebRTC archive SHA256 mismatch.'
    }
    Expand-Archive -LiteralPath $Archive -DestinationPath $deps -Force
}

$jsonHeader = Join-Path $deps 'json.hpp'
if (!(Test-Path -LiteralPath $jsonHeader -PathType Leaf)) {
    Invoke-WebRequest 'https://raw.githubusercontent.com/nlohmann/json/v3.11.3/single_include/nlohmann/json.hpp' -OutFile $jsonHeader
}
if ((Get-FileHash -LiteralPath $jsonHeader -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6') {
    throw 'Pinned JSON header SHA256 mismatch.'
}
if (!(Test-Path -LiteralPath $VcVars -PathType Leaf)) {
    throw 'MSVC environment script missing.'
}

$exe = Join-Path $out 'audio_uplink.exe'
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /utf-8 /std:c++17 /EHsc /W4 /WX /MT /DWIN32 /D_WIN32_WINNT=0x0A00 /DLIB_WEBRTC_API_DLL /DRTC_DESKTOP_DEVICE /I"$sdk\include" /I"$deps" "$PSScriptRoot\audio_uplink.cpp" /Fo"$out\audio_uplink.obj" /Fe"$exe" /link "$sdk\lib\libwebrtc.dll.lib" ws2_32.lib
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'build.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'Phase 4.0 audio_uplink build failed.' }
Copy-Item -LiteralPath (Join-Path $sdk 'lib\libwebrtc.dll') -Destination $out -Force
& $exe
if ($LASTEXITCODE -ne 0) { throw 'Phase 4.0 audio_uplink loopback proof failed.' }

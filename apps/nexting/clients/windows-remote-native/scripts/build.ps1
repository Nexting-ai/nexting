param(
  [string]$Archive,
  [string]$ArchiveUrl = $env:NEXTING_WINDOWS_WEBRTC_URL,
  # Only for an SDK you rebuilt yourself, see third-party/README.md.
  [string]$ArchiveSha256 = 'e492abd4c233ddd3cfd44eb13d66855d69737b9daa918b6055e8778135ef167f',
  [string]$VcVars = $env:NEXTING_WINDOWS_VCVARS
)
$ErrorActionPreference = 'Stop'

function Resolve-VcVars {
  param([string]$Explicit)
  if ($Explicit) { return $Explicit }
  $programFilesX86 = ${env:ProgramFiles(x86)}
  if ($programFilesX86) {
    $vswhere = Join-Path $programFilesX86 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere) {
      # Select-Object -First stops a running program, so let vswhere finish before reading $LASTEXITCODE.
      $installation = ((& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath) | Select-Object -First 1)
      if ($LASTEXITCODE -eq 0 -and $installation) {
        $candidate = Join-Path $installation.Trim() 'VC\Auxiliary\Build\vcvars64.bat'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
      }
    }
  }
  $roots = @($env:ProgramFiles, $programFilesX86) | Where-Object { $_ }
  foreach ($rootDir in $roots) {
    foreach ($year in @('2022', '2019')) {
      foreach ($edition in @('BuildTools', 'Community', 'Professional', 'Enterprise')) {
        $candidate = Join-Path $rootDir "Microsoft Visual Studio\$year\$edition\VC\Auxiliary\Build\vcvars64.bat"
        if (Test-Path -LiteralPath $candidate) { return $candidate }
      }
    }
  }
  return $null
}

$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
$out = Join-Path $root 'out'
New-Item -ItemType Directory -Force $deps, $out | Out-Null
$expected = $ArchiveSha256.ToLowerInvariant()
if (!$Archive) {
  $Archive = Join-Path $deps 'libwebrtc.m144.7559.09.no-audio-devices.1.zip'
  if (!(Test-Path -LiteralPath $Archive)) {
    $tmpArchive = "$Archive.download"
    if (Test-Path -LiteralPath $tmpArchive) { Remove-Item -LiteralPath $tmpArchive -Force }
    if (!$ArchiveUrl) { throw 'Build the no-device SDK using third-party/README.md and pass -Archive and -ArchiveSha256, or supply a mirror with -ArchiveUrl.' }
    if ($ArchiveUrl -notmatch '^https://') { throw 'ArchiveUrl must use HTTPS.' }
    try { Invoke-WebRequest -UseBasicParsing -Uri $ArchiveUrl -OutFile $tmpArchive } catch {
      throw 'Could not download the pinned SDK. Pass -Archive, or -ArchiveUrl / NEXTING_WINDOWS_WEBRTC_URL.'
    }
    if ((Get-FileHash -LiteralPath $tmpArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
      Remove-Item -LiteralPath $tmpArchive -Force -ErrorAction SilentlyContinue
      throw 'Pinned WebRTC archive SHA256 mismatch.'
    }
    Move-Item -LiteralPath $tmpArchive -Destination $Archive -Force
  }
}
if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) { throw 'Pinned WebRTC archive SHA256 mismatch.' }
Expand-Archive -LiteralPath $Archive -DestinationPath $deps -Force
$sdk = Join-Path $deps 'libwebrtc-x64-release'
$jsonHeader = Join-Path $deps 'json.hpp'
if (!(Test-Path -LiteralPath $jsonHeader)) {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/nlohmann/json/v3.11.3/single_include/nlohmann/json.hpp' -OutFile $jsonHeader
}
if ((Get-FileHash -LiteralPath $jsonHeader -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6') { throw 'Pinned JSON header SHA256 mismatch.' }
$VcVars = Resolve-VcVars -Explicit $VcVars
if (!$VcVars -or !(Test-Path -LiteralPath $VcVars)) { throw 'Could not locate vcvars64.bat via vswhere or standard Visual Studio paths. Pass -VcVars or set NEXTING_WINDOWS_VCVARS.' }
# The desktop macro is an ABI requirement: it changes the factory vtable.
# /MT: a clean Windows install has no VC++ redistributable, and a dynamic CRT made the worker exit
# with STATUS_DLL_NOT_FOUND before any session (libwebrtc.dll already links its CRT statically).
$batch = @"
@echo off
call "$VcVars" >nul
if errorlevel 1 exit /b 1
cl.exe /nologo /utf-8 /std:c++17 /EHsc /W4 /WX /MT /DWIN32 /D_WIN32_WINNT=0x0A00 /DLIB_WEBRTC_API_DLL /DRTC_DESKTOP_DEVICE /I"$sdk\include" /I"$deps" "$root\src\main.cpp" /Fo"$out\main.obj" /Fe"$out\nexting-remote-native.exe" /link "$sdk\lib\libwebrtc.dll.lib" user32.lib ole32.lib mmdevapi.lib
exit /b %errorlevel%
"@
$batchPath = Join-Path $out 'build.cmd'
Set-Content -LiteralPath $batchPath -Value $batch -Encoding ascii
& $env:ComSpec /d /c $batchPath
if ($LASTEXITCODE -ne 0) { throw 'MSVC build failed.' }
Copy-Item -LiteralPath (Join-Path $sdk 'lib/libwebrtc.dll') -Destination $out -Force
$licenses = Join-Path $out 'licenses'
New-Item -ItemType Directory -Force $licenses | Out-Null
foreach ($name in @('LICENSE', 'NOTICE', 'LICENSE.md', 'WebRTC.PATENTS', 'nexting-provenance.json')) {
  Copy-Item -LiteralPath (Join-Path $sdk $name) -Destination $licenses -Force
}
Copy-Item -LiteralPath (Join-Path $root 'third-party/json.LICENSE') -Destination $licenses -Force
Write-Output (Join-Path $out 'nexting-remote-native.exe')

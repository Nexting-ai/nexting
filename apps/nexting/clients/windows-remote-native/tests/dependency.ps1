$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
New-Item -ItemType Directory -Force $deps | Out-Null
$badArchive = Join-Path $deps ('invalid-' + [guid]::NewGuid().ToString('N') + '.zip')
try {
  Set-Content -LiteralPath $badArchive -Value 'not the pinned WebRTC distribution' -Encoding ascii
  $rejected = $false
  try { & (Join-Path $root 'scripts/build.ps1') -Archive $badArchive }
  catch {
    if ($_.Exception.Message -ne 'Pinned WebRTC archive SHA256 mismatch.') { throw }
    $rejected = $true
  }
  if (!$rejected) { throw 'Untrusted dependency archive was accepted.' }
  Write-Output 'PASS: corrupt dependency rejected before extraction or compilation.'
} finally { Remove-Item -LiteralPath $badArchive -Force }

# Sign the Android release locally. No debug or unsigned output is copied to the delivery folder.
[CmdletBinding()]
param(
  [string]$Sdk = $env:ANDROID_HOME,
  [string]$SigningDir = (Join-Path $env:LOCALAPPDATA "Courier\signing"),
  [ValidatePattern('^[0-9a-fA-F]{64}$')]
  [string]$ExpectedCertificate = "5d85a9297e6cdfae6806f3342fd5da07c9c0e6a7db1c62601e5e0000b617a68d"
)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$version = (Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d{1,6}\.\d{1,6}\.\d{1,6}$') { throw "Invalid version" }
$source = Join-Path $root "android\app\build\outputs\apk\release\app-release-unsigned.apk"
$toolDir = Join-Path $Sdk "build-tools\35.0.0"
$signer = Join-Path $toolDir "apksigner.bat"
$keystore = Join-Path $SigningDir "Courier-Android.p12"
$passFile = Join-Path $SigningDir "Courier-Android.password.dpapi"
$secret = (Get-Content -LiteralPath $passFile -Raw).Trim() | ConvertTo-SecureString
$output = Join-Path $root "artifacts\release\v$version"
[void][IO.Directory]::CreateDirectory($output)
$target = Join-Path $output "Courier-Android-v$version.apk"
$partial = Join-Path $output (".signing-" + [guid]::NewGuid() + ".apk")
try {
  $previous = $env:COURIER_SIGN_PASS
  try {
    $env:COURIER_SIGN_PASS = ([pscredential]::new("courier",$secret)).GetNetworkCredential().Password
    & $signer sign --ks $keystore --ks-pass env:COURIER_SIGN_PASS --v4-signing-enabled false --out $partial $source
    if ($LASTEXITCODE) { throw "Release signing failed" }
  } finally {
    $env:COURIER_SIGN_PASS = $previous
    $secret.Dispose()
  }
  $certs = & $signer verify --verbose --print-certs $partial
  if ($LASTEXITCODE -or !($certs -match '^Number of signers: 1$') -or
      !($certs -match "^Signer #1 certificate SHA-256 digest: $ExpectedCertificate$")) {
    throw "Unexpected signing certificate"
  }
  $meta = & (Join-Path $toolDir "aapt.exe") dump badging $partial
  if ($LASTEXITCODE -or ($meta -match 'application-debuggable') -or
      !($meta -match ("^package: name='io\.courier\.mobile' versionCode='\d+' versionName='" + [regex]::Escape($version) + "'"))) {
    throw "Unexpected APK package, build type or version"
  }
  if (Test-Path -LiteralPath $target) {
    if ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $partial).Hash) {
      throw "A different release already exists. Increment the version first."
    }
  } else {
    [IO.File]::Move($partial,$target)
  }
  Get-FileHash -LiteralPath $target
} finally {
  if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial }
}

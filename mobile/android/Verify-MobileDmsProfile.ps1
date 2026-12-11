# Read-only reconciliation of the API profile against both retained signed APKs.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ApkDirectory,
    [string]$BuildTools = "$env:LOCALAPPDATA\Android\Sdk\build-tools\36.0.0"
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '..\..\src\server\mobile\android-builds.json') | ConvertFrom-Json
foreach ($channel in @('latestRelease', 'signedCandidate')) {
    $entry = $manifest.$channel
    $apk = Join-Path $ApkDirectory $entry.file
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $apk).Hash -ne $entry.sha256) {
        throw "$channel APK digest does not match the reviewed artifact."
    }
    $badging = (& (Join-Path $BuildTools 'aapt.exe') dump badging $apk) -join [Environment]::NewLine
    $package = [regex]::Escape($manifest.applicationId)
    $version = [regex]::Escape($entry.profile.versionName)
    if ($LASTEXITCODE -ne 0 -or $badging -cnotmatch "(?m)^package: name='$package' versionCode='$($entry.profile.versionCode)' versionName='$version'") {
        throw "$channel package or version does not match the ERP profile."
    }
    $signing = (& (Join-Path $BuildTools 'apksigner.bat') verify --verbose --print-certs $apk) -join [Environment]::NewLine
    if ($LASTEXITCODE -ne 0 -or $signing -notmatch "(?m)^Signer #1 certificate SHA-256 digest: $($manifest.certificateSha256)\s*$" -or
        $signing -notmatch '(?m)^Verified using v2 scheme .+: true' -or $signing -notmatch '(?m)^Verified using v3 scheme .+: true') {
        throw "$channel APK signature check failed."
    }
    [pscustomobject]@{Channel=$channel; Version=$entry.profile.versionName; Code=$entry.profile.versionCode; Verified=$true}
}

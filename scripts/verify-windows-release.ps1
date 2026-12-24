[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Preflight', 'File', 'Candidate', 'Installed')]
  [string]$Mode,
  [string]$SignTool = $env:AETHER_WIN_SIGNTOOL,
  [string]$ExpectedThumbprint = $env:AETHER_WIN_SIGN_THUMBPRINT,
  [string]$ExpectedSubject = $env:AETHER_WIN_SIGN_SUBJECT,
  [string]$Artifact,
  [string]$Manifest,
  [string]$InstallDirectory,
  [string]$ExpectedInstallerSha256,
  [string]$ExpectedManifestSha256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-ReleaseDigest($Value) {
  return ($Value -is [string] -and $Value -cmatch '\Asha256:[a-f0-9]{64}\z')
}

function Assert-Publisher($Certificate) {
  if ($null -eq $Certificate -or $Certificate.Thumbprint -isnot [string] -or
      $Certificate.Thumbprint -ine $ExpectedThumbprint -or $Certificate.Subject -isnot [string] -or
      $Certificate.Subject -cne $ExpectedSubject) {
    throw 'Signer does not match the approved release certificate and publisher.'
  }
}

function Assert-AuthenticodeEvidence($Signature, [string]$File) {
  if ($Signature.SignatureType -ne 'Authenticode' -or $Signature.Status -ne 'Valid') {
    throw "Expected a valid embedded Authenticode signature: $File ($($Signature.Status))"
  }
  Assert-Publisher $Signature.SignerCertificate
  if ($null -eq $Signature.TimeStamperCertificate) {
    throw "Missing Authenticode timestamp: $File"
  }
}

function Assert-Artifact([string]$File, [string]$Hash) {
  if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw "Missing executable: $File" }
  if ($Hash) {
    $actual = 'sha256:' + (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $Hash) { throw "Executable SHA-256 does not match the release manifest: $File" }
  }
  Assert-AuthenticodeEvidence (Get-AuthenticodeSignature -LiteralPath $File) $File
  $verification = & $SignTool verify /pa /all /v /tw $File
  if ($LASTEXITCODE -ne 0) {
    throw "SignTool verification failed for $File ($LASTEXITCODE):`n$($verification -join "`n")"
  }
}

$ExpectedThumbprint = ([string]$ExpectedThumbprint).Trim()
$ExpectedSubject = ([string]$ExpectedSubject).Trim()
$SignTool = ([string]$SignTool).Trim()
if ($ExpectedThumbprint -notmatch '\A[a-fA-F0-9]{40}\z' -or [string]::IsNullOrWhiteSpace($ExpectedSubject)) {
  throw 'Set the approved publisher and certificate thumbprint independently of the candidate manifest.'
}
if ([string]::IsNullOrWhiteSpace($SignTool) -or -not [IO.Path]::IsPathRooted($SignTool) -or
    [IO.Path]::GetFileName($SignTool) -ine 'signtool.exe' -or -not (Test-Path -LiteralPath $SignTool -PathType Leaf)) {
  throw 'Set AETHER_WIN_SIGNTOOL to the full path of the approved Windows SDK signtool.exe.'
}

switch ($Mode) {
  'Preflight' {
    $certificate = Get-Item -LiteralPath "Cert:\CurrentUser\My\$ExpectedThumbprint" -ErrorAction SilentlyContinue
    Assert-Publisher $certificate
    $now = Get-Date
    $usage = $certificate.Extensions['2.5.29.37']
    if (-not $certificate.HasPrivateKey -or $now -lt $certificate.NotBefore -or $now -gt $certificate.NotAfter -or
        $null -eq $usage -or '1.3.6.1.5.5.7.3.3' -notin @($usage.EnhancedKeyUsages | ForEach-Object { $_.Value })) {
      throw 'The approved certificate must be current, have Code Signing EKU, and be associated with the signing key.'
    }
    return
  }
  'File' {
    if ($PSBoundParameters.ContainsKey('ExpectedInstallerSha256') -and -not (Test-ReleaseDigest $ExpectedInstallerSha256)) {
      throw 'Invalid expected installer SHA-256.'
    }
    Assert-Artifact $Artifact $ExpectedInstallerSha256
    return
  }
}

if ($Mode -eq 'Installed' -and
    (-not (Test-ReleaseDigest $ExpectedInstallerSha256) -or -not (Test-ReleaseDigest $ExpectedManifestSha256))) {
  throw 'Installed verification requires independently approved installer and manifest SHA-256 values.'
}
if (-not $Manifest -or -not (Test-Path -LiteralPath $Manifest -PathType Leaf)) {
  throw 'Supply the Windows release manifest file.'
}
$manifestPath = (Get-Item -LiteralPath $Manifest).FullName
$bytes = [IO.File]::ReadAllBytes($manifestPath)
if ($Mode -eq 'Installed') {
  $stream = [IO.MemoryStream]::new($bytes, $false)
  try {
    $actual = 'sha256:' + (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash.ToLowerInvariant()
  } finally {
    $stream.Dispose()
  }
  if ($actual -cne $ExpectedManifestSha256) { throw 'Manifest SHA-256 does not match the approved digest.' }
}
$release = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
if ($release -isnot [pscustomobject] -or $release.schemaVersion -ne 1 -or $release.platform -cne 'win32-x64' -or
    $release.name -isnot [string] -or $release.name -cnotmatch '\A[a-z0-9][a-z0-9-]*\z' -or
    $release.version -isnot [string] -or $release.version -cnotmatch '\A\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\z' -or
    -not (Test-ReleaseDigest $release.engineBuildId)) {
  throw 'Invalid Windows release manifest.'
}
Assert-Publisher $release.publisher
foreach ($role in 'installer', 'application', 'uninstaller') {
  if (-not (Test-ReleaseDigest $release.sha256.$role)) { throw "Invalid SHA-256 entry: $role" }
}
$hasNativeHelpers = ($null -ne $release.PSObject.Properties['nativeHelpers'])
if ($hasNativeHelpers) {
  $nativeHelpers = $release.nativeHelpers
  if ($nativeHelpers -isnot [pscustomobject]) {
    throw 'Invalid nativeHelpers section in Windows release manifest.'
  }
  foreach ($helperRel in 'core/command-jobs/assets/command-supervisor.exe', 'core/command-jobs/assets/aether-sandbox-runner.exe', 'tools/desktop/assets/aether-desktop-cua.exe') {
    $prop = $nativeHelpers.PSObject.Properties[$helperRel]
    if ($null -eq $prop -or -not (Test-ReleaseDigest $prop.Value)) {
      throw "Invalid native helper SHA-256 entry: $helperRel"
    }
  }
}
if ($Mode -eq 'Installed' -and $ExpectedInstallerSha256 -cne $release.sha256.installer) {
  throw 'The VM manifest must match the independently approved installer SHA-256.'
}

$directory = Split-Path -LiteralPath $manifestPath
$setup = Join-Path $directory "$($release.name)-$($release.version)-setup.exe"
Assert-Artifact $setup $release.sha256.installer

if ($Mode -eq 'Installed') {
  if (-not $InstallDirectory -or -not (Test-Path -LiteralPath $InstallDirectory -PathType Container)) {
    throw 'Supply the real installation directory.'
  }
  $application = Join-Path $InstallDirectory "$($release.name).exe"
  $uninstaller = Join-Path $InstallDirectory "Uninstall $($release.name).exe"
  Assert-Artifact $application $release.sha256.application
  Assert-Artifact $uninstaller $release.sha256.uninstaller
  $receipt = [ordered]@{
    schemaVersion = 1
    check = 'installed-authenticode'
    version = $release.version
    engineBuildId = $release.engineBuildId
    publisher = $release.publisher
    sha256 = $release.sha256
    manifestSha256 = $ExpectedManifestSha256
    verifiedAtUtc = [DateTime]::UtcNow.ToString('o')
  }
  if ($hasNativeHelpers) {
    $receipt['nativeHelpers'] = $release.nativeHelpers
  }
  $receipt | ConvertTo-Json -Depth 4
} else {
  $application = Join-Path (Join-Path $directory 'win-unpacked') "$($release.name).exe"
  Assert-Artifact $application $release.sha256.application
}

# Run only on separate copies of lab fixtures. Never export, import or persist a key/certificate.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$location = Get-Location
if ($location.Path -notmatch '\\.e2e-tmp\\update-lab\\native-[a-zA-Z0-9]{6}\\signature-probe$') { throw 'Not an isolated signature probe' }
$rsa = [Security.Cryptography.RSACng]::new(2048)
try {
    if (-not $rsa.Key.IsEphemeral) { throw 'Requires ephemeral CNG key' }
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=Aether Lab Only ' + [guid]::NewGuid(), $rsa,
        [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $usage = [Security.Cryptography.OidCollection]::new()
    [void]$usage.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $true))
    $now = [DateTimeOffset]::UtcNow
    $certificate = $request.CreateSelfSigned($now.AddMinutes(-1), $now.AddMinutes(10))
    $files = foreach ($name in 'fixture-1.0.0.exe', 'fixture-2.0.0.exe') {
        $path = Join-Path $location.Path $name
        $signed = Set-AuthenticodeSignature -LiteralPath $path -Certificate $certificate -IncludeChain Signer -HashAlgorithm SHA256
        $checked = Get-AuthenticodeSignature -LiteralPath $path
        [pscustomobject]@{
            name=$name
            signing=$signed.Status.ToString()
            status=$checked.Status.ToString()
            detail=$checked.StatusMessage
            signerMatches=($checked.SignerCertificate.Thumbprint -eq $certificate.Thumbprint)
        }
    }
    ConvertTo-Json -InputObject $files -Compress
} catch {
    ConvertTo-Json -InputObject @{ unavailable=$_.Exception.GetType().FullName; code=$_.Exception.HResult } -Compress
} finally {
    if ($certificate) { $certificate.Dispose() }
    $rsa.Dispose()
}

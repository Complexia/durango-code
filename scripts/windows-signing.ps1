# Sign with the GitHub runner's federated Azure CLI login. Verify again on
# upload (including --resume-upload), which needs no signing credentials.
param([Parameter(Mandatory)][string]$FilePath, [switch]$Sign)
$ErrorActionPreference = 'Stop'

if ($Sign) {
    if ($env:WINDOWS_SIGNING_ENDPOINT -notmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$' -or
        !$env:WINDOWS_SIGNING_ACCOUNT -or !$env:WINDOWS_SIGNING_PROFILE -or !$env:WINDOWS_SIGNING_DLIB) {
        throw 'Missing or invalid Microsoft Artifact Signing configuration'
    }
    $tool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\signtool.exe" |
        Sort-Object { [version]$_.Directory.Parent.Name } -Descending |
        Select-Object -First 1
    if (!$tool) { throw 'Install the Windows SDK with x64 SignTool' }
    $metadata = New-TemporaryFile
    try {
        @{
            Endpoint = $env:WINDOWS_SIGNING_ENDPOINT
            CodeSigningAccountName = $env:WINDOWS_SIGNING_ACCOUNT
            CertificateProfileName = $env:WINDOWS_SIGNING_PROFILE
            ExcludeCredentials = @(
                'EnvironmentCredential', 'ManagedIdentityCredential', 'WorkloadIdentityCredential',
                'SharedTokenCacheCredential', 'VisualStudioCredential', 'VisualStudioCodeCredential',
                'AzurePowerShellCredential', 'AzureDeveloperCliCredential', 'InteractiveBrowserCredential'
            )
        } | ConvertTo-Json | Set-Content -LiteralPath $metadata.FullName -Encoding utf8NoBOM
        & $tool.FullName sign /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 `
            /dlib $env:WINDOWS_SIGNING_DLIB /dmdf $metadata.FullName $FilePath
        if ($LASTEXITCODE -ne 0) { throw "SignTool failed for $FilePath ($LASTEXITCODE)" }
    } finally {
        Remove-Item -LiteralPath $metadata.FullName -Force
    }
}

$signature = Get-AuthenticodeSignature -LiteralPath $FilePath
if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
    !$signature.TimeStamperCertificate -or !$env:WINDOWS_PUBLISHER -or
    $signature.SignerCertificate.Subject -cne $env:WINDOWS_PUBLISHER) {
    throw "Expected a valid, timestamped signature from $env:WINDOWS_PUBLISHER on $FilePath. Got $($signature.Status) from $($signature.SignerCertificate.Subject)"
}
Write-Host "Verified $FilePath signed by $($signature.SignerCertificate.Subject)"

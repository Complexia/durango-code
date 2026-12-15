# Windows release signing

Windows releases require a [Microsoft Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/quickstart)
Public Trust certificate profile. Complete organization validation and configure
the signing environment **before enabling this workflow**. A missing profile or
a failed verification stops Windows publication. Local `bun run make` builds
remain unsigned unless explicitly configured.

## GitHub Actions setup

1. Restrict the `windows-signing` environment to release tags (`v*`). Limit
   permission to push release tags to trusted maintainers.
2. Give a dedicated Microsoft Entra application the **Artifact Signing
   Certificate Profile Signer** role on just the release profile. Add a GitHub
   federated credential with issuer `https://token.actions.githubusercontent.com`
   and audience `api://AzureADTokenExchange`. Use the repository's OIDC subject
   prefix followed by `:environment:windows-signing`. Check the prefix with
   `gh api repos/{owner}/{repo}/actions/oidc/customization/sub` because GitHub
   can include immutable owner and repository IDs.
3. Set these environment variables under the GitHub environment's **Variables**.
   No signing key or Azure client secret is stored in GitHub.

| Variable | Value |
| --- | --- |
| `AZURE_CLIENT_ID` | Application (client) ID |
| `AZURE_TENANT_ID` | Directory ID |
| `AZURE_SUBSCRIPTION_ID` | Subscription containing the signing account |
| `WINDOWS_SIGNING_ENDPOINT` | Regional HTTPS endpoint from the signing account |
| `WINDOWS_SIGNING_ACCOUNT` | Signing account name |
| `WINDOWS_SIGNING_PROFILE` | Public Trust certificate profile name |
| `WINDOWS_PUBLISHER` | Exact certificate subject in Windows format, including CN and organization |

Obtain the subject from a known profile certificate on Windows with
`(Get-PfxCertificate -FilePath .\publisher.cer).Subject`. Keep this subject
stable across releases. The signed app uses it to check subsequent installer
downloads. Plan a compatible updater transition before changing the publisher.

## Verification

Test with a prerelease tag first. A prerelease uploads versioned files without
changing the stable feed. Run manual rebuilds from the matching tag. On a
clean Windows test machine verify the downloaded setup file, install it, and
verify the installed app and uninstaller. For each file run

```powershell
pwsh -NoProfile -File scripts/windows-signing.ps1 -FilePath '.\path to executable.exe'
```

Set `WINDOWS_PUBLISHER` first. Verification requires a trusted Authenticode
signature, a timestamp and the expected publisher. Test an update from the
previous release and between two signed builds before promoting a new signing
identity. Never overwrite an existing version to change its signature.

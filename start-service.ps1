param([string]$NodePath = 'node')
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

# Decrypt once in the launcher. Hidden Node children must not synchronously spawn
# PowerShell for DPAPI: inherited Windows pipe handles can leave spawnSync stuck.
# Secrets are inherited through process memory, never arguments or plaintext files.
Add-Type -AssemblyName System.Security
foreach ($credentialName in @('IMAP_APP_PASSWORD', 'QUEUE_ENCRYPTION_KEY', 'AI_API_KEY')) {
    $fileName = $credentialName.ToLowerInvariant().Replace('_', '-') + '.dpapi'
    $credentialPath = Join-Path $PSScriptRoot ('data\credentials\' + $fileName)
    if (Test-Path -LiteralPath $credentialPath) {
        $encrypted = [Convert]::FromBase64String([IO.File]::ReadAllText($credentialPath).Trim())
        $decrypted = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        $value = [Text.Encoding]::UTF8.GetString($decrypted).Trim()
        [Environment]::SetEnvironmentVariable($credentialName, $value, 'Process')
        [Array]::Clear($decrypted, 0, $decrypted.Length)
        $value = $null
    }
}
$env:CREDENTIALS_PRELOADED = 'true'
& $NodePath --use-system-ca (Join-Path $PSScriptRoot 'src\supervisor.js')
exit $LASTEXITCODE

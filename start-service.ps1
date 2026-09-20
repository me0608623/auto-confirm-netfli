param([string]$NodePath = 'node')
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

# Decrypt once in the launcher. Hidden Node children must not synchronously spawn
# PowerShell for DPAPI: inherited Windows pipe handles can leave spawnSync stuck.
# Secrets are inherited through process memory, never arguments or plaintext files.
function Write-StartupStatus([string]$Phase, [string]$Reason) {
    $logDirectory = Join-Path $PSScriptRoot 'logs'
    [IO.Directory]::CreateDirectory($logDirectory) | Out-Null
    $status = @{ phase = $Phase; reason = $Reason; at = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $logDirectory 'startup-status.json'), $status)
}
$stage = 'preflight-failed'
try {
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'src\startup-config.js') -PathType Leaf)) {
    $stage = 'missing-files: src/startup-config.js'
    throw 'Preflight entry missing'
}
$configText = & $NodePath --use-system-ca (Join-Path $PSScriptRoot 'src\startup-config.js')
if ($LASTEXITCODE -ne 0) { exit 78 }
$config = $configText | ConvertFrom-Json
$env:CREDENTIAL_DIR = $config.credentialDir
Add-Type -AssemblyName System.Security
foreach ($credentialName in @('IMAP_APP_PASSWORD', 'QUEUE_ENCRYPTION_KEY', 'AI_API_KEY')) {
    $fileName = $credentialName.ToLowerInvariant().Replace('_', '-') + '.dpapi'
    $credentialPath = Join-Path $env:CREDENTIAL_DIR $fileName
    if (Test-Path -LiteralPath $credentialPath) {
        $stage = 'credential-unreadable: ' + $credentialName
        $decrypted = $null
        try {
        $encrypted = [Convert]::FromBase64String([IO.File]::ReadAllText($credentialPath).Trim())
        $decrypted = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        $value = [Text.Encoding]::UTF8.GetString($decrypted).Trim()
        [Environment]::SetEnvironmentVariable($credentialName, $value, 'Process')
        } finally {
        if ($null -ne $decrypted) { [Array]::Clear($decrypted, 0, $decrypted.Length) }
        $value = $null
        }
        Write-Output ('[startup] ' + $credentialName + ' source=dpapi')
    }
}
$env:CREDENTIALS_PRELOADED = 'true'
$stage = 'supervisor-launch-failed'
Write-StartupStatus 'starting' 'credentials-preloaded'
& $NodePath --use-system-ca (Join-Path $PSScriptRoot 'src\supervisor.js')
exit $LASTEXITCODE
} catch {
    Write-StartupStatus 'blocked' $stage
    [Console]::Error.WriteLine('[startup:FATAL] ' + $stage + '; see logs/startup-status.json; manual repair required')
    exit 78
}

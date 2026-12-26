param(
    [string]$Url = 'http://127.0.0.1:13080',
    [string]$Token = '',
    [string]$ConfigPath = '',
    [switch]$SkipCheck
)
$ErrorActionPreference = 'Stop'

# Normalize URL and reject credentials/query/fragment in bridge origin.
$uri = $null
if (-not [Uri]::TryCreate($Url.Trim(), [UriKind]::Absolute, [ref]$uri) -or ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https')) {
    throw 'Url must be a valid http:// or https:// origin (e.g. http://127.0.0.1:13080).'
}
if ($uri.UserInfo -or $uri.Query -or $uri.Fragment) {
    throw 'Url must not contain username, password, query string, or fragment.'
}
$origin = $uri.GetLeftPart([UriPartial]::Authority)

if ([string]::IsNullOrWhiteSpace($Token)) {
    $sec = Read-Host -Prompt 'Enter DSHBOT_API_TOKEN from your cloud .env (input hidden)' -AsSecureString
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
        $Token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    }
}
$Token = $Token.Trim()
if ([string]::IsNullOrWhiteSpace($Token)) {
    throw 'Token cannot be empty.'
}

if (-not $SkipCheck) {
    Write-Host "[dshbot] Checking $origin/dshbot-health ..."
    $health = Invoke-RestMethod "$origin/dshbot-health" -TimeoutSec 10
    if ($health.plugin -ne 'dshbot') {
        throw "Unexpected service at $origin (expected plugin='dshbot')."
    }
    Write-Host "[dshbot] Health OK (version=$($health.version), ready=$($health.ready))."

    Write-Host "[dshbot] Verifying Bearer token against $origin/dshbot-api/state ..."
    $headers = @{ Authorization = "Bearer $Token" }
    $null = Invoke-RestMethod "$origin/dshbot-api/state" -Headers $headers -TimeoutSec 10
    Write-Host '[dshbot] Token accepted!'
}

if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    if (-not [string]::IsNullOrWhiteSpace($env:DSHBOT_CLOUD_CONFIG)) {
        $ConfigPath = $env:DSHBOT_CLOUD_CONFIG
    } else {
        $dshHome = if (-not [string]::IsNullOrWhiteSpace($env:DSH_HOME)) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
        $ConfigPath = Join-Path (Join-Path $dshHome 'dshbot') 'bridge.json'
    }
}

$dir = Split-Path -Parent $ConfigPath
if (-not (Test-Path $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
}

$payload = @{ url = $origin; token = $Token } | ConvertTo-Json
[System.IO.File]::WriteAllText($ConfigPath, $payload, [System.Text.UTF8Encoding]::new($false))

# Restrict file permissions to the current Windows user only.
try {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    icacls $ConfigPath /inheritance:r /grant:r "${identity}:(R,W)" | Out-Null
} catch {
    Write-Warning "Could not tighten ACL on $ConfigPath. Verify only your user can read it."
}

Write-Host "[dshbot] Saved bridge config to: $ConfigPath"
Write-Host '[dshbot] Done! Open DSH and click Retry on the DshbOT panel (no restart required).'

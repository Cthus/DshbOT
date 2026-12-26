param(
    [string]$Server = $env:DSHBOT_SSH_HOST,
    [int]$LocalPort = 13080,
    [int]$RemotePort = 13080,
    [string]$DshUrl = '',
    [switch]$Check
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Server)) {
    throw 'Pass -Server <ssh-config-alias> or set the DSHBOT_SSH_HOST environment variable.'
}
if ($Server -notmatch '^[A-Za-z0-9][a-zA-Z0-9_.-]*$') { throw 'Use an SSH config host alias.' }
if ($LocalPort -lt 1 -or $LocalPort -gt 65535 -or $RemotePort -lt 1 -or $RemotePort -gt 65535) {
    throw 'LocalPort and RemotePort must be between 1 and 65535.'
}
$ssh = (Get-Command ssh.exe -CommandType Application).Source
$options = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'StrictHostKeyChecking=yes')
$origin = "http://127.0.0.1:$LocalPort"

# The tunnel's local port must not collide with the local DSH Web port (or any
# other listener). If local DSH Web already uses 13080, pick another -LocalPort
# and point DSH's DSHBOT_CLOUD_URL at that same port.
if (Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue) {
    throw "Local port $LocalPort is already in use. It must not conflict with the local DSH Web port or another tunnel; pass -LocalPort <port> and set DSHBOT_CLOUD_URL=http://127.0.0.1:<port> in DSH."
}

# Only the cloud Dot API is tunneled. DSH itself runs locally and is never
# started, logged into or scraped through this tunnel.
$forward = $options + @('-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-N', '-L', "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}", $Server)
$tunnel = Start-Process -FilePath $ssh -ArgumentList $forward -WindowStyle Hidden -PassThru
try {
    for ($i = 0; $i -lt 24; $i++) {
        if ($tunnel.HasExited) { throw 'SSH forwarding failed. Check your SSH alias and host key.' }
        if (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $LocalPort -State Listen -OwningProcess $tunnel.Id -ErrorAction SilentlyContinue) { break }
        Start-Sleep -Milliseconds 500
    }
    if ($i -eq 24) { throw "Timed out waiting for the private DshbOT tunnel on local port $LocalPort." }
    try {
        $health = Invoke-RestMethod "$origin/dshbot-health" -TimeoutSec 10
    } catch {
        throw "Tunnel is up but the cloud Dot service did not answer $origin/dshbot-health. Check dshbot.service on $Server."
    }
    if ($health.plugin -ne 'dshbot') { throw 'Unexpected service behind the tunnel.' }
    Write-Host "Cloud Dot service $($health.version) is reachable through the private tunnel to $Server (local port $LocalPort)."
    Write-Host "The tunnel only forwards the cloud API. DSH runs locally; open your local DSH Web and go to the Dot page."
    Write-Host "In DSH set DSHBOT_CLOUD_URL=$origin and DSHBOT_CLOUD_TOKEN to the cloud's fixed DSHBOT_API_TOKEN, then sign in to DSH locally."
    Write-Host 'Closing this window or pressing Ctrl+C only disconnects access; cloud tasks and schedules keep running.'
    if ($tunnel.HasExited) { throw 'SSH tunnel closed.' }
    if ($Check) { return }
    if ($DshUrl -ne '') {
        if ($DshUrl -notmatch '^https?://') { throw 'DshUrl must start with http:// or https:// (use your local DSH Web address).' }
        Start-Process -FilePath $DshUrl
    } else {
        Write-Host 'Open your local DSH Web Dot page manually (passed -DshUrl was empty; this script no longer fetches any DSH login link from the server).'
    }
    while (-not $tunnel.HasExited) { Start-Sleep -Seconds 2 }
} finally {
    if (-not $tunnel.HasExited) { $tunnel.Kill() }
    $tunnel.Dispose()
}

param(
    [string]$Server = $env:DOTS_SSH_HOST,
    [switch]$Check
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Server)) {
    throw 'Pass -Server <ssh-config-alias> or set the DOTS_SSH_HOST environment variable.'
}
if ($Server -notmatch '^[A-Za-z0-9][a-zA-Z0-9_.-]*$') { throw 'Use an SSH config host alias.' }
$ssh = (Get-Command ssh.exe -CommandType Application).Source
$options = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'StrictHostKeyChecking=yes')
$origin = 'http://127.0.0.1:13080'
if (Get-NetTCPConnection -LocalPort 13080 -State Listen -ErrorAction SilentlyContinue) {
    throw 'Local port 13080 is already in use. Close the previous Dots tunnel first.'
}
$forward = $options + @('-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-N', '-L', '127.0.0.1:13080:127.0.0.1:13080', $Server)
$tunnel = Start-Process -FilePath $ssh -ArgumentList $forward -WindowStyle Hidden -PassThru
try {
    for ($i = 0; $i -lt 24; $i++) {
        if ($tunnel.HasExited) { throw 'SSH forwarding failed. Check your SSH alias and host key.' }
        if (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 13080 -State Listen -OwningProcess $tunnel.Id -ErrorAction SilentlyContinue) { break }
        Start-Sleep -Milliseconds 500
    }
    if ($i -eq 24) { throw 'Timed out waiting for the private Dots tunnel.' }
    $health = Invoke-RestMethod "$origin/dots-health" -TimeoutSec 10
    if ($health.plugin -ne 'dsh-dots') { throw 'Unexpected service.' }
    Write-Host "Connected to Dots $($health.version) on $Server"
    # Keep the DSH sign-in URL out of console output, files and command history.
    $line = & $ssh @options $Server 'grep -m1 ^dsh.web:.http://127.0.0.1:13080/ /run/dsh-dots/web.log'
    if ($LASTEXITCODE -or $line -notmatch '^dsh web: (http://127\.0\.0\.1:13080/\?token=[A-Za-z0-9_.~%=-]+)$') {
        throw 'No active DSH sign-in link. Check dsh-dots.service.'
    }
    if ($tunnel.HasExited) { throw 'SSH tunnel closed.' }
    if ($Check) { return }
    Start-Process -FilePath $Matches[1]
    Write-Host 'Leave this window open. Press Ctrl+C to disconnect. Server tasks continue.'
    while (-not $tunnel.HasExited) { Start-Sleep -Seconds 2 }
} finally {
    if (-not $tunnel.HasExited) { $tunnel.Kill() }
    $tunnel.Dispose()
}

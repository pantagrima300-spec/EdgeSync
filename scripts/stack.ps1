<#
.SYNOPSIS  Start, stop and check the EdgeSync stack (db + relay + web) with Podman or Docker.
.EXAMPLE   .\scripts\stack.ps1 up      # builds and starts; needs a filled-in .env (see .env.example)
           .\scripts\stack.ps1 smoke   # checks the running stack
           .\scripts\stack.ps1 logs
           .\scripts\stack.ps1 down    # stops; the database volume is kept (down -v would delete it)
#>
param([Parameter(Mandatory)][ValidateSet('up', 'down', 'logs', 'smoke')][string]$Action)

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# Prefer podman (the one this project was verified with), else docker.
$engine = if (Get-Command podman -ErrorAction SilentlyContinue) { 'podman' }
          elseif (Get-Command docker -ErrorAction SilentlyContinue) { 'docker' }
          else { throw 'Neither podman nor docker was found on PATH.' }

function Read-Port($name, $default) {
    # A variable in the shell wins over .env, like Compose itself.
    $fromEnv = [Environment]::GetEnvironmentVariable($name)
    if ($fromEnv -match '^\d+$') { return [int]$fromEnv }
    $line = if (Test-Path .env) { Select-String -Path .env -Pattern "^$name=(\d+)\s*$" | Select-Object -First 1 }
    if ($line) { [int]$line.Matches[0].Groups[1].Value } else { $default }
}

switch ($Action) {
    'up' {
        if (-not (Test-Path .env)) { throw 'No .env file. Copy .env.example to .env and fill it in (see README.md).' }
        & $engine compose up --build -d
    }
    'down' { & $engine compose down }
    'logs' { & $engine compose logs -f --tail 100 }
    'smoke' {
        $relay = Read-Port 'RELAY_PORT' 8080
        $web = Read-Port 'WEB_PORT' 8081
        $h = Invoke-RestMethod "http://127.0.0.1:$relay/healthz"
        Write-Host "relay: status=$($h.status) persistence=$($h.persistence) auth=$($h.auth)"
        $api = try { (Invoke-WebRequest "http://127.0.0.1:$relay/api/workspaces" -UseBasicParsing).StatusCode } catch { [int]$_.Exception.Response.StatusCode }
        Write-Host "GET /api/workspaces without a token -> $api (expected 401)"
        $w = (Invoke-WebRequest "http://127.0.0.1:$web/" -UseBasicParsing).StatusCode
        Write-Host "web: $w (expected 200)"
        if ($h.status -ne 'ok' -or $h.auth -ne 'on' -or $h.persistence -ne 'ok' -or $api -ne 401 -or $w -ne 200) { throw 'smoke check FAILED' }
        Write-Host 'smoke check passed'
    }
}

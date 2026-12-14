<#
.SYNOPSIS  Throwaway Postgres for the storage tests (Podman). Test credentials only; data lives in tmpfs.
.EXAMPLE   .\scripts\dev-db.ps1 start ; .\scripts\dev-db.ps1 env ; .\scripts\dev-db.ps1 stop
#>
param([Parameter(Mandatory)][ValidateSet('start', 'stop', 'env')][string]$Action)

$name = 'edgesync-test-pg'
$dsn  = 'postgres://postgres:edgesync_test@127.0.0.1:55432/edgesync_test?sslmode=disable'

switch ($Action) {
    'start' {
        # Needs a running Podman machine: `podman machine start` (a WSL VM) if `podman info` fails.
        $env:MSYS_NO_PATHCONV = '1'
        podman rm -f $name 2>$null | Out-Null
        podman run -d --name $name -p 127.0.0.1:55432:5432 `
            -e POSTGRES_PASSWORD=edgesync_test -e POSTGRES_DB=edgesync_test `
            --tmpfs /var/lib/postgresql/data docker.io/library/postgres:16-alpine
        for ($i = 0; $i -lt 30; $i++) {
            podman exec $name pg_isready -h 127.0.0.1 -U postgres -d edgesync_test 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { Write-Host 'ready'; return }
            Start-Sleep -Seconds 1
        }
        throw 'Postgres did not become ready in 30 s'
    }
    'stop' { podman rm -f $name }
    'env'  { Write-Host "`$env:EDGESYNC_TEST_DATABASE_URL = '$dsn'" }
}

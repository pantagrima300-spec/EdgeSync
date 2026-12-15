<#
.SYNOPSIS  Runs one load-test scenario against a freshly started relay and records the results.
.DESCRIPTION
  Builds the relay and the generator (server/cmd/loadtest) into a temp folder, starts the relay as its own
  process, runs the generator, samples the relay process (memory, CPU, threads) twice a second, then stops only
  the relay it started. Output goes to loadtest/results/<scenario>-run<N>.json (generator) and
  <scenario>-run<N>.relay.json (process samples). See loadtest/README.md for what each scenario means.
.EXAMPLE   .\scripts\loadtest.ps1 -Scenario A-100 -Run 1
           .\scripts\loadtest.ps1 -Scenario D-db-1000 -Run 1      # needs .\scripts\dev-db.ps1 start (throwaway DB only)
#>
param(
    [Parameter(Mandatory)][string]$Scenario,
    [int]$Run = 1,
    [int]$Port = 18081
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $env:TEMP 'edgesync-loadtest'
$results = Join-Path $root 'loadtest\results'
New-Item -ItemType Directory -Force $work, $results | Out-Null

# name = @{ gen = generator flags; relay = relay flags; db = needs the throwaway database }
$S = @{
  'floor-100'    = @{ gen = '-floor -rooms 1 -peers-per-room 100 -writers-per-room 1 -rate 20 -duration 20s' }
  'A-100'        = @{ gen = '-rooms 1 -peers-per-room 100 -writers-per-room 1 -rate 20 -duration 20s' }
  'A-400'        = @{ gen = '-rooms 1 -peers-per-room 400 -writers-per-room 1 -rate 20 -duration 20s'; relay = '-max-peers-per-room 500' }
  'B-500'        = @{ gen = '-rooms 100 -peers-per-room 5 -writers-per-room 1 -rate 10 -duration 20s' }
  'B-1000'       = @{ gen = '-rooms 200 -peers-per-room 5 -writers-per-room 1 -rate 10 -duration 20s' }
  'B-2000'       = @{ gen = '-rooms 400 -peers-per-room 5 -writers-per-room 1 -rate 10 -duration 20s' }
  'B-5000'       = @{ gen = '-rooms 1000 -peers-per-room 5 -writers-per-room 1 -rate 10 -duration 20s' }
  'C-writers'    = @{ gen = '-rooms 1 -peers-per-room 40 -writers-per-room 20 -rate 5 -duration 20s' }
  'D-db-1000'    = @{ gen = '-rooms 200 -peers-per-room 5 -writers-per-room 1 -rate 10 -duration 20s'; db = $true }
  'E-stall'      = @{ gen = '-rooms 1 -peers-per-room 50 -writers-per-room 1 -rate 200 -payload 2000 -stall 5 -duration 30s' }
  'E-control'    = @{ gen = '-rooms 1 -peers-per-room 50 -writers-per-room 1 -rate 200 -payload 2000 -duration 30s' }
  'B-10000'      = @{ gen = '-rooms 2000 -peers-per-room 5 -writers-per-room 1 -rate 10 -duration 20s' }
  'S-hot'        = @{ gen = '-rooms 20 -peers-per-room 25 -writers-per-room 5 -rate 50 -duration 20s' }
  'F-storm'      = @{ gen = '-rooms 20 -peers-per-room 25 -writers-per-room 1 -rate 10 -duration 25s -storm-at 8s -storm-frac 0.5' }
}
if (-not $S.ContainsKey($Scenario)) { throw "Unknown scenario '$Scenario'. Known: $($S.Keys -join ', ')" }
$sc = $S[$Scenario]

Write-Host "building..."
Push-Location (Join-Path $root 'server')
go build -o "$work\relay.exe" ./cmd/relay
go build -o "$work\loadtest.exe" ./cmd/loadtest
Pop-Location

$tag = "$Scenario-run$Run"
$roomsFile = $null
$dsn = 'postgres://postgres:edgesync_test@127.0.0.1:55432/edgesync_test?sslmode=disable'
$ids = @()
if ($sc.db) {
    # Workspaces must exist for a database-backed relay. Throwaway test DB only; removed again at the end.
    $env:MSYS_NO_PATHCONV = '1'
    $n = if ($sc.gen -match '-rooms (\d+)') { [int]$Matches[1] } else { 1 }
    $sql = "insert into workspaces (owner_id, title) select gen_random_uuid(), 'loadtest-$tag' from generate_series(1,$n) returning id"
    $ids = @(podman exec edgesync-test-pg psql -U postgres -d edgesync_test -tA -c $sql | Where-Object { $_ -match '^[0-9a-f-]{36}$' })
    if ($ids.Count -ne $n) { throw "could not seed $n workspaces (is .\scripts\dev-db.ps1 running?)" }
    $roomsFile = Join-Path $work "$tag.rooms.txt"
    $ids | Set-Content $roomsFile
}

$relayArgs = @('-addr', "127.0.0.1:$Port", '-log-level', 'warn')
if ($sc.relay) { $relayArgs += $sc.relay.Split(' ') }
if ($sc.db) { $env:EDGESYNC_DATABASE_URL = $dsn; $relayArgs += '-migrate' }
$relay = Start-Process -FilePath "$work\relay.exe" -ArgumentList $relayArgs -PassThru -NoNewWindow `
    -RedirectStandardOutput "$work\$tag.relay.out.log" -RedirectStandardError "$work\$tag.relay.err.log"
Remove-Item Env:EDGESYNC_DATABASE_URL -ErrorAction SilentlyContinue
try {
    for ($i = 0; $i -lt 30; $i++) {
        try { Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 2 | Out-Null; break } catch { Start-Sleep -Milliseconds 300 }
        if ($i -eq 29) { throw 'relay did not become healthy' }
    }
    $genArgs = $sc.gen.Split(' ') + @('-label', $tag, '-url', "ws://127.0.0.1:$Port", '-health', "http://127.0.0.1:$Port/healthz", '-out', "$results\$tag.json")
    if ($roomsFile) { $genArgs += @('-room-ids-file', $roomsFile) }
    $gen = Start-Process -FilePath "$work\loadtest.exe" -ArgumentList $genArgs -PassThru -NoNewWindow `
        -RedirectStandardOutput "$work\$tag.gen.out.log" -RedirectStandardError "$work\$tag.gen.err.log"

    $samples = New-Object System.Collections.Generic.List[object]
    $cpuPrev = $null; $tPrev = $null
    while (-not $gen.HasExited) {
        $p = Get-Process -Id $relay.Id -ErrorAction SilentlyContinue
        if ($p) {
            $now = [DateTime]::UtcNow; $cpu = $p.TotalProcessorTime.TotalSeconds
            $cores = if ($cpuPrev -ne $null) { ($cpu - $cpuPrev) / ($now - $tPrev).TotalSeconds } else { 0 }
            $samples.Add([pscustomobject]@{ t = $now.ToString('o'); working_set_mb = [math]::Round($p.WorkingSet64 / 1MB, 1)
                private_mb = [math]::Round($p.PrivateMemorySize64 / 1MB, 1); threads = $p.Threads.Count; handles = $p.HandleCount; cpu_cores = [math]::Round($cores, 2) })
            $cpuPrev = $cpu; $tPrev = $now
        }
        Start-Sleep -Milliseconds 500
    }
    Get-Content "$work\$tag.gen.out.log" | Select-Object -Last 14
    $ok = $samples | Where-Object { $_.cpu_cores -gt 0 }
    $summary = [pscustomobject]@{
        scenario = $Scenario; run = $Run; relay_args = $relayArgs
        relay_process = [pscustomobject]@{
            peak_working_set_mb = ($samples | Measure-Object working_set_mb -Maximum).Maximum
            peak_private_mb = ($samples | Measure-Object private_mb -Maximum).Maximum
            peak_threads = ($samples | Measure-Object threads -Maximum).Maximum
            peak_handles = ($samples | Measure-Object handles -Maximum).Maximum
            mean_cpu_cores_busy = if ($ok) { [math]::Round((($ok | Measure-Object cpu_cores -Average).Average), 2) } else { 0 }
            peak_cpu_cores_busy = ($samples | Measure-Object cpu_cores -Maximum).Maximum
            samples = $samples.Count
        }
        host = [pscustomobject]@{ cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name; logical_processors = [Environment]::ProcessorCount
                                   ram_gb = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1); os = [Environment]::OSVersion.VersionString }
    }
    $summary | ConvertTo-Json -Depth 5 | Set-Content "$results\$tag.relay.json"
    Write-Host ("relay process: peak {0} MB working set, {1} threads, mean {2} cores busy" -f $summary.relay_process.peak_working_set_mb, $summary.relay_process.peak_threads, $summary.relay_process.mean_cpu_cores_busy)
    # the expected 'no database configured' notice is not a problem; anything else the relay logged at warn+ is shown
    $noise = Get-Content "$work\$tag.relay.err.log" -ErrorAction SilentlyContinue | Where-Object { $_ -and $_ -notmatch 'no database configured' }
    if ($noise) { Write-Host 'relay logged warnings/errors:'; $noise | Select-Object -Last 5 }
}
finally {
    # stop only the relay this script started, after checking it is our binary
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($relay.Id)" -ErrorAction SilentlyContinue
    if ($p -and $p.ExecutablePath -eq "$work\relay.exe") { Stop-Process -Id $relay.Id -Force }
    if ($sc.db -and $ids.Count -gt 0) {
        $env:MSYS_NO_PATHCONV = '1'
        podman exec edgesync-test-pg psql -U postgres -d edgesync_test -tA -c "delete from workspaces where title = 'loadtest-$tag'" | Out-Null
    }
}

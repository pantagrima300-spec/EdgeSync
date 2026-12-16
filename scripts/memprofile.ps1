<#
.SYNOPSIS  Measures where a relay's memory goes at a steady number of connected peers (not a latency test).
.DESCRIPTION
  Starts a fresh relay with its loopback-only profiler (-pprof-addr), connects rooms x peers-per-room peers with
  the load generator, waits until they are all connected and a few seconds have passed, then records:
    1. the process's working set and private bytes (what the OS charges),
    2. runtime.MemStats before a forced garbage collection (HeapAlloc includes garbage not yet collected),
    3. the goroutine count,
    4. a heap profile taken WITH a forced collection (so it shows only live objects), then MemStats again,
    5. the working set again right after, and 5 seconds later (memory the runtime has not handed back yet).
  Optionally saves the heap profile and its top allocators as text. Nothing here is a latency number: the
  profiler perturbs timing, so use scripts\loadtest.ps1 for latency.
  Stops only the processes it started, after checking their executable path. Loopback only.
.EXAMPLE
  .\scripts\memprofile.ps1 -Label idle-5000 -Rooms 1000 -PeersPerRoom 5 -Rate 0.01 -Run 1
  .\scripts\memprofile.ps1 -Label zero -Rooms 0 -PeersPerRoom 0       # the empty relay: the intercept
  .\scripts\memprofile.ps1 -Label gogc50 -Rooms 1000 -PeersPerRoom 5 -Gogc 50 -HeapProfile
#>
param(
    [Parameter(Mandatory)][string]$Label,
    [int]$Rooms = 1000,
    [int]$PeersPerRoom = 5,
    [double]$Rate = 10,            # updates per second per writer; 0.01 is "idle" (one update every 100 s)
    [int]$Writers = 1,
    [int]$Payload = 100,
    [int]$Run = 1,
    [string]$Gogc = '',            # '' = Go's default (100)
    [string]$MemLimit = '',        # e.g. 400MiB; '' = none
    [int]$SendBuffer = 0,          # relay -send-buffer; 0 = relay default (256)
    [switch]$HeapProfile,
    [int]$Port = 18081,
    [int]$PprofPort = 16060
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $env:TEMP 'edgesync-memprofile'
$results = Join-Path $root 'loadtest\results'
New-Item -ItemType Directory -Force $work, $results | Out-Null
$tag = "mem-$Label-run$Run"
$expected = $Rooms * $PeersPerRoom
$base = "http://127.0.0.1:$PprofPort"

Write-Host "building..."
Push-Location (Join-Path $root 'server')
go build -o "$work\relay.exe" ./cmd/relay
go build -o "$work\loadtest.exe" ./cmd/loadtest
Pop-Location

function Get-Vars {
    $m = (Invoke-RestMethod "$base/debug/vars" -TimeoutSec 10).memstats
    [pscustomobject]@{
        heap_alloc_mb = [math]::Round($m.HeapAlloc / 1MB, 1); heap_inuse_mb = [math]::Round($m.HeapInuse / 1MB, 1)
        heap_idle_mb = [math]::Round($m.HeapIdle / 1MB, 1); heap_released_mb = [math]::Round($m.HeapReleased / 1MB, 1)
        heap_sys_mb = [math]::Round($m.HeapSys / 1MB, 1); stack_inuse_mb = [math]::Round($m.StackInuse / 1MB, 1)
        mspan_mcache_mb = [math]::Round(($m.MSpanInuse + $m.MCacheInuse) / 1MB, 1); gc_sys_mb = [math]::Round($m.GCSys / 1MB, 1)
        other_sys_mb = [math]::Round($m.OtherSys / 1MB, 1); sys_mb = [math]::Round($m.Sys / 1MB, 1)
        heap_objects = $m.HeapObjects; num_gc = $m.NumGC; total_alloc_mb = [math]::Round($m.TotalAlloc / 1MB, 1)
    }
}
function Get-Proc($p) {
    $p.Refresh()
    [pscustomobject]@{ working_set_mb = [math]::Round($p.WorkingSet64 / 1MB, 1); private_mb = [math]::Round($p.PrivateMemorySize64 / 1MB, 1); threads = $p.Threads.Count }
}
function Get-Goroutines {
    $first = (Invoke-WebRequest "$base/debug/pprof/goroutine?debug=1" -UseBasicParsing -TimeoutSec 20).Content -split "`n" | Select-Object -First 1
    if ($first -match 'total (\d+)') { [int]$Matches[1] } else { -1 }
}

# GOGC / GOMEMLIMIT reach the relay through its environment only; removed again right after the start.
if ($Gogc) { $env:GOGC = $Gogc }
if ($MemLimit) { $env:GOMEMLIMIT = $MemLimit }
$relay = Start-Process -FilePath "$work\relay.exe" -ArgumentList (@('-addr', "127.0.0.1:$Port", '-log-level', 'warn', '-pprof-addr', "127.0.0.1:$PprofPort") + $(if ($SendBuffer -gt 0) { @('-send-buffer', "$SendBuffer") } else { @() })) `
    -PassThru -NoNewWindow -RedirectStandardOutput "$work\$tag.relay.out.log" -RedirectStandardError "$work\$tag.relay.err.log"
Remove-Item Env:GOGC, Env:GOMEMLIMIT -ErrorAction SilentlyContinue
$gen = $null
try {
    for ($i = 0; $i -lt 40; $i++) {
        try { Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 2 | Out-Null; Get-Vars | Out-Null; break } catch { Start-Sleep -Milliseconds 300 }
        if ($i -eq 39) { throw 'relay or its profiler did not come up' }
    }
    $peak = 0
    if ($expected -gt 0) {
        $genArgs = @('-label', $tag, '-url', "ws://127.0.0.1:$Port", '-rooms', $Rooms, '-peers-per-room', $PeersPerRoom, '-writers-per-room', $Writers,
                     '-rate', $Rate, '-payload', $Payload, '-warmup', '3s', '-duration', '300s', '-health', "http://127.0.0.1:$Port/healthz")
        $gen = Start-Process -FilePath "$work\loadtest.exe" -ArgumentList $genArgs -PassThru -NoNewWindow `
            -RedirectStandardOutput "$work\$tag.gen.out.log" -RedirectStandardError "$work\$tag.gen.err.log"
        $deadline = [DateTime]::UtcNow.AddSeconds(240)
        while ($true) {
            if ($gen.HasExited) { throw "the generator exited early: $(Get-Content "$work\$tag.gen.err.log" -ErrorAction SilentlyContinue | Select-Object -Last 3)" }
            $h = Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 5
            $peak = [math]::Max($peak, (Get-Proc $relay).working_set_mb)
            if ($h.peers -ge $expected) { break }
            if ([DateTime]::UtcNow -gt $deadline) { throw "only $($h.peers) of $expected peers connected" }
            Start-Sleep -Milliseconds 500
        }
    }
    Start-Sleep -Seconds 10   # steady state: connections settled, first writes done
    $h = Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 5

    $before = [pscustomobject]@{ process = Get-Proc $relay; memstats = Get-Vars; goroutines = Get-Goroutines }
    $heapFile = "$work\$tag.heap.pb"
    Invoke-WebRequest "$base/debug/pprof/heap?gc=1" -UseBasicParsing -OutFile $heapFile -TimeoutSec 60
    $afterGc = [pscustomobject]@{ process = Get-Proc $relay; memstats = Get-Vars }
    Start-Sleep -Seconds 5
    $later = [pscustomobject]@{ process = Get-Proc $relay; memstats = Get-Vars }

    if ($HeapProfile) {
        # The profile tool writes progress to stderr; with ErrorActionPreference=Stop that would abort, so relax it here only.
        $ErrorActionPreference = 'Continue'
        try {
            foreach ($idx in 'inuse_space', 'alloc_space') {
                go tool pprof "-sample_index=$idx" -top -nodecount=30 "$work\relay.exe" $heapFile 2>$null | Set-Content "$results\$tag.$idx.top.txt"
            }
            go tool pprof '-sample_index=inuse_space' -top -cum -nodecount=30 "$work\relay.exe" $heapFile 2>$null | Set-Content "$results\$tag.inuse_space.cum.txt"
            Invoke-WebRequest "$base/debug/pprof/goroutine?debug=1" -UseBasicParsing -OutFile "$results\$tag.goroutines.txt" -TimeoutSec 20
        } finally { $ErrorActionPreference = 'Stop' }
    }

    $out = [pscustomobject]@{
        label = $Label; run = $Run; peers_expected = $expected; peers_connected = $h.peers; rooms = $h.rooms
        rooms_param = $Rooms; peers_per_room = $PeersPerRoom; writers_per_room = $Writers; rate = $Rate; payload = $Payload
        gogc = $(if ($Gogc) { $Gogc } else { 'default(100)' }); gomemlimit = $(if ($MemLimit) { $MemLimit } else { 'none' }); send_buffer = $(if ($SendBuffer -gt 0) { $SendBuffer } else { 'default(256)' })
        peak_working_set_during_ramp_mb = $peak
        before_gc = $before; after_forced_gc = $afterGc; five_seconds_later = $later
        host = [pscustomobject]@{ cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name; logical_processors = [Environment]::ProcessorCount
                                   os = [Environment]::OSVersion.VersionString; go = (go version) }
    }
    $out | ConvertTo-Json -Depth 6 | Set-Content "$results\$tag.json"
    Write-Host ("{0}: {1} peers, {2} rooms | working set {3} MB -> after forced GC {4} MB -> +5 s {5} MB | HeapAlloc {6} -> {7} MB, HeapInuse {8}, stacks {9} MB, goroutines {10}" -f `
        $Label, $h.peers, $h.rooms, $before.process.working_set_mb, $afterGc.process.working_set_mb, $later.process.working_set_mb,
        $before.memstats.heap_alloc_mb, $afterGc.memstats.heap_alloc_mb, $before.memstats.heap_inuse_mb, $before.memstats.stack_inuse_mb, $before.goroutines)
}
finally {
    foreach ($proc in @($gen, $relay)) {
        if ($proc) {
            $ci = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.Id)" -ErrorAction SilentlyContinue
            if ($ci -and ($ci.ExecutablePath -eq "$work\relay.exe" -or $ci.ExecutablePath -eq "$work\loadtest.exe")) { Stop-Process -Id $proc.Id -Force }
        }
    }
}

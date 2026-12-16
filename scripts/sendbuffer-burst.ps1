<#
.SYNOPSIS
  The cost side of a smaller -send-buffer: how many healthy peers does the relay kick (close 1013) when writers
  burst, and does a peer that stops reading still get kicked?
.DESCRIPTION
  For each send-buffer size x writer rate x run: start a fresh relay, run the load generator against it
  (20 rooms x 5 peers, 2 writers per room, readers read normally), and record the relay's `kicks` counter
  from /healthz before and after. Healthy readers should never be kicked, so any kick here is a false positive.
  Then one run per size with a peer that stops reading (-stall 1), recording how its socket ended.
  Results: loadtest/results/burst-sb<N>-r<rate>-run<K>.json (one line each) and burst-summary printed at the end.
  The relay is started and stopped by this script only (stopped by process id).
#>
param(
    [int[]]$Buffers = @(256, 64, 32, 16),
    [int[]]$Rates = @(50, 200, 1000),
    [int]$Runs = 3,
    [int]$Port = 18083,
    [int]$Rooms = 20,            # 1000 x 5 peers = the 5000-peer scale test
    [int]$Writers = 2,
    [string]$Prefix = 'burst',   # result file prefix
    [switch]$SkipStall
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $env:TEMP 'edgesync-memprofile'
$results = Join-Path $root 'loadtest\results'
New-Item -ItemType Directory -Force $work, $results | Out-Null
Push-Location (Join-Path $root 'server')
try { go build -o "$work\relay.exe" ./cmd/relay; go build -o "$work\loadtest.exe" ./cmd/loadtest } finally { Pop-Location }

function Invoke-One($sb, $rate, $stall, $tag) {
    $relay = Start-Process -FilePath "$work\relay.exe" -ArgumentList @('-addr', "127.0.0.1:$Port", '-log-level', 'warn', '-send-buffer', "$sb") `
        -PassThru -NoNewWindow -RedirectStandardOutput "$work\$tag.relay.out.log" -RedirectStandardError "$work\$tag.relay.err.log"
    try {
        for ($i = 0; $i -lt 40; $i++) { try { Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 2 | Out-Null; break } catch { Start-Sleep -Milliseconds 300 } }
        $out = "$work\$tag.gen.json"
        $a = @('-label', $tag, '-url', "ws://127.0.0.1:$Port", '-rooms', $Rooms, '-peers-per-room', 5, '-writers-per-room', $Writers, '-rate', $rate,
               '-warmup', '3s', '-duration', '10s', '-health', "http://127.0.0.1:$Port/healthz", '-out', $out)
        if ($stall) { $a += @('-stall', 1) }
        $g = Start-Process -FilePath "$work\loadtest.exe" -ArgumentList $a -PassThru -NoNewWindow -Wait `
            -RedirectStandardOutput "$work\$tag.gen.out.log" -RedirectStandardError "$work\$tag.gen.err.log"
        $j = Get-Content $out -Raw | ConvertFrom-Json
        return $j
    } finally {
        if ($relay -and -not $relay.HasExited) {
            if ((Get-Process -Id $relay.Id).Path -eq "$work\relay.exe") { Stop-Process -Id $relay.Id -Force }
        }
    }
}

$rows = @()
foreach ($sb in $Buffers) {
    foreach ($rate in $Rates) {
        foreach ($k in 1..$Runs) {
            $tag = "$Prefix-sb$sb-r$rate-run$k"
            $j = Invoke-One $sb $rate $false $tag
            Copy-Item "$work\$tag.gen.json" "$results\$tag.json" -Force
            $rows += [pscustomobject]@{ buffer = $sb; rate = $rate; stall = $false; run = $k; file = "$tag.json" }
            "$tag done"
        }
    }
    if (-not $SkipStall) { foreach ($k in 1..$Runs) {
        $tag = "$Prefix-sb$sb-stall-run$k"
        $null = Invoke-One $sb 200 $true $tag
        Copy-Item "$work\$tag.gen.json" "$results\$tag.json" -Force
        "$tag done"
    } }
}
"DONE"

# Load tests and benchmarks (M5)

What one EdgeSync relay did under synthetic load on **one Windows laptop**, with the exact commands, so you can
repeat it. Raw results are in `results/` (one JSON per run, plus `SUMMARY.md` and `benchmarks.txt`).

## Read this first: what the numbers are and are not

- **Same machine for everything.** Generator, relay and (scenario D) Postgres in Podman all shared one
  AMD Ryzen 7 7435HS (16 logical processors, 15.8 GB RAM, Windows 11). Loopback has no network delay, and the
  generator competes with the relay for CPU. Treat latencies as "relay plus local OS stack on an idle fast laptop",
  not as what users on a network would see.
- **Synthetic messages.** Peers send well-formed sync Update frames whose payload is not a real Yjs update. The
  relay never reads update bytes, so this exercises everything the relay does (parse, log, fan out, persist), but
  no real client would accept them: nothing here says anything about browser merge or render cost.
- **Latency** is receive time minus send time on one monotonic clock inside the generator. Only updates sent
  inside the 20-30 s window count, after a 5 s warm-up. Percentiles come from a log-scaled histogram (within 2% of
  exact; unit-tested against exact sorting).
- **Runs.** Each scenario ran 3 times against a freshly started relay; tables show the median with (min-max).
  B-10000 and S-hot are single exploratory runs. Three runs show spread, not statistical confidence.
- **No limit was found.** Delivery was 100% in every scenario except the deliberate reconnect storm. "No failure
  observed up to X" is all these runs support; they do not prove a ceiling or a safe maximum.

## How the generator was checked (a generator you have not checked is not evidence)

1. **Delivery accounting reconciles.** For every run, deliveries received equal updates sent times receivers per
   room (exactly, e.g. B-5000: 800,168 of 800,168). The relay's own `/healthz` counters agree with the generator
   (small run: 200 updates in; 1,820 frames out = 200 x 9 receivers + 2 join frames x 10 peers).
2. **Clock.** A first calibration run reported p50 = 0.00 ms: Go's monotonic clock on Windows ticks coarsely
   (about 0.5-1 ms), so most samples fell inside one tick. The generator now uses `QueryPerformanceCounter`, and
   `clock_test.go` fails if the clock cannot resolve microseconds.
3. **Floor.** `floor-100` runs the same scenario against a naive in-process broadcaster (no relay): the latency
   the generator and WebSocket library cost by themselves. See the comparison below.
4. **Control.** E-control is E-stall without the stalled peers, to show the difference the stalled peers make.

Not checked: a known injected delay (e.g. through a delaying proxy) to confirm absolute latency calibration; the
checks above make large errors unlikely, not impossible.

## Scenarios and results

Latency in ms. Table copied from `results/SUMMARY.md` (relay memory is the relay process's peak working set;
"cores" is the relay's mean CPU use in cores, sampled twice a second).

| scenario | what it is | peers | p50 | p95 | p99 | max | deliveries/s | relay peak MB | relay cores |
|---|---|---|---|---|---|---|---|---|---|
| floor-100 | naive broadcaster, 1 room | 100 | 1.09 | 2.22 | 3.43 | 6.9 | 1,980 | n/a (not the relay) | n/a |
| A-100 | 1 room, 1 writer at 20/s (the default room cap) | 100 | 1.38 | 2.55 | 3.64 | 13.7 | 1,980 | 24 | 0.26 |
| A-400 | same, `-max-peers-per-room 500` (non-default) | 400 | 2.81 | 4.99 | 7.13 | 15.9 | 7,979 | 51 | 0.29 |
| B-500 | 100 rooms x 5, 1 writer each at 10/s | 500 | 0.23 | 0.38 | 0.55 | 5.3 | 4,000 | 78 | 0.37 |
| B-1000 | 200 rooms x 5 | 1,000 | 0.23 | 0.37 | 0.55 | 6.3 | 8,000 | 144 | 0.73 |
| B-2000 | 400 rooms x 5 | 2,000 | 0.22 | 0.36 | 0.53 | 7.9 | 16,000 | 271 | 1.2 |
| B-5000 | 1,000 rooms x 5 | 5,000 | 0.28 | 0.50 | 0.95 | 19.4 | 40,000 | 676 | 3.0 |
| C-writers | 1 room, 20 of 40 peers write at 5/s | 40 | 0.70 | 1.52 | 2.22 | 5.3 | 3,900 | 21 | 0.27 |
| D-db-1000 | B-1000 with Postgres persistence (throwaway container DB) | 1,000 | 0.28 | 0.42 | 0.59 | 6.3 | 8,000 | 158 | 1.6 |
| E-control | 1 room, 50 peers, 200 updates/s of 2 KB | 50 | 0.72 | 1.49 | 2.09 | 4.2 | 9,801 | 46 | 0.55 |
| E-stall | E-control + 5 peers that stop reading | 50 | 0.66 | 1.35 | 1.78 | 3.4 | 8,800 | 46 | 0.51 |
| F-storm | 500 peers; half dropped and rejoined at once | 500 | 0.54 | 0.96 | 1.35 | 25.4 | 4,798 | 66 | 0.41 |
| B-10000 (1 run) | 2,000 rooms x 5 | 10,000 | 0.64 | 35.4 | 78.3 | 261 | 80,004 | 1,304 | 5.1 |
| S-hot (1 run) | 20 rooms x 25, 5 writers each at 50/s | 500 | 0.59 | 2.76 | 7.13 | 84 | 119,999 | 202 | 5.9 |

What they show, and what they do not:

- **Fan-out cost grows with room size, as expected.** One room: p50 1.4 ms at 100 peers, 2.8 ms at 400. Against the
  floor (1.09 ms at 100) the relay adds roughly 0.3 ms at the same size on this machine. Small rooms are much
  faster (0.2 ms) because a message goes to 4 receivers, not 99.
- **Many small rooms scale well up to 5,000 peers here**: 40,000 deliveries/s with p99 under 1 ms, using about
  3 cores. Memory is roughly 130 KB per connected peer (676 MB at 5,000; 1.3 GB at 10,000). I did not profile why it
  is that high (compression is off), so treat it as a measured fact with an unexplained cause, and a follow-up.
- **The first sign of strain is the tail, not failures.** At 10,000 peers and 80,000 deliveries/s every update was
  still delivered, but p95 rose to 35 ms and p99 to 78 ms while the relay used about 5 of 16 cores. The generator
  was also busy, so I cannot say how much of that tail is the relay and how much is CPU contention in the test.
  The same caveat applies to S-hot (120,000 deliveries/s, p99 7 ms).
- **A stalled reader did not hurt anyone else.** In E-stall the relay kicked the 5 peers that stopped reading
  (`kicks +5` in all three runs) and the other 44 receivers had latency like the control (p50 0.66 vs 0.72 ms, p99
  1.78 vs 2.09). The stalled sockets ended as EOF, not as a close frame the client could read, so I cannot show
  that code 1013 was delivered to them; the relay's counter and the unit tests cover the kick itself.
- **Persistence did not add visible latency.** D-db-1000 vs B-1000: p50 0.28 vs 0.23 ms, same delivery, and about
  50,000 updates written with `persist_errors +0` and nothing pending afterwards. The relay used about twice the
  CPU (1.6 vs 0.7 cores). This is a throwaway Postgres in a container on the same laptop, so it says nothing about
  a hosted database.
- **Reconnect storm.** 250 of 500 peers dropped at once; all 250 rejoined (rejoin to first frame p50 4.7 ms, p95
  22.5 ms, max 36.6 ms in run 1). Delivery was 99.98% (the peers that were offline missed a few updates, which is
  expected: the delivery denominator assumes everyone is connected). Each rejoining peer was replayed the room's
  log (32,518 frames, 3.2 MiB across all rejoiners in run 1; replays are excluded from the latency numbers).
- **Not tested:** more than 100 peers in a room with the default cap (A-400 raised the cap to find the shape),
  large payloads beyond 2 KB, WAN latency, TLS, authenticated connections (the relay ran without auth on loopback
  in these tests), compaction under load, and a real Supabase-backed deployment.

Small anomalies in the raw results, so nothing is hidden: in 3 of 33 runs the generator logged one failed write
and in 2 it skipped one writer tick; B-5000 run 2 and B-10000 run 1 each logged one peer error ("use of closed
network connection"). All happened with 100% delivery and no relay kicks; they appear to be generator shutdown
effects but I did not verify each one individually.

## Go micro-benchmarks

`results/benchmarks.txt` (3 runs each). These measure CPU cost in isolation and do not include the network.

| benchmark | result (median of 3) |
|---|---|
| `protocol.Parse` of an Update frame (100 B / 1 KB / 100 KB) | about 14-16 ns, 0 allocations (the payload is sliced, not copied; the MB/s column for large frames is therefore meaningless) |
| `Frame.Encode` (100 B / 1 KB / 100 KB) | about 80 ns / 0.5 µs / 31 µs, one allocation |
| hub room fan-out, per delivery (2 / 10 / 50 / 100 peers) | about 1,780 / 530 / 300 / 294 ns |

The hub benchmark uses in-memory connections, so it shows the room actor and queueing cost without a socket. It is
about 0.3 µs per delivery at 100 peers, far below the ~1 ms end-to-end figure: nearly all of the measured latency
is the WebSocket/kernel path and goroutine scheduling, not the room logic.

## Repeat it

Prerequisites: Go, Podman only for D (`.\scripts\dev-db.ps1 start`; the script seeds and removes its own
workspaces in the throwaway database).

```powershell
.\scripts\loadtest.ps1 -Scenario A-100 -Run 1          # builds, starts a relay, runs, samples, stops the relay
node loadtest\summarize.js > loadtest\results\SUMMARY.md
cd server; go test ./internal/protocol ./internal/hub -run '^$' -bench . -benchmem -count 3
```

Scenario names: `floor-100 A-100 A-400 B-500 B-1000 B-2000 B-5000 C-writers D-db-1000 E-control E-stall F-storm B-10000 S-hot`
(parameters are in the table at the top of `scripts/loadtest.ps1`). The generator itself
(`server/cmd/loadtest`) can be pointed at any relay: `go run ./cmd/loadtest -help`.
Run on a quiet machine: other load will distort the tail latencies first.

## Memory per peer

See [MEMORY.md](MEMORY.md): where the relay's memory goes at 1000-10000 peers (idle vs loaded, room size, GC
settings), measured with the opt-in loopback-only `-pprof-addr` profiler and `scripts/memprofile.ps1`.

See also [SEND-BUFFER.md](SEND-BUFFER.md): A/B of the `-send-buffer` size (memory saved vs false kicks).

# Where the relay's memory goes (per-peer profiling)

**Status: measured on one laptop; one process; one workload shape. Nothing in the relay was changed to
produce these numbers.** Candidate optimisations are listed at the end and are *not applied*.

Machine: Ryzen 7 7435HS (16 logical CPUs), 15.8 GB RAM, Windows 11, Go 1.27.1. The load generator ran on the
same machine, so CPU contention exists, but memory numbers are for the relay process only.

## Why this was done

The M5 load test showed ~676 MB peak working set at 5000 peers (about 130 KB/peer). That number mixes
live data, garbage waiting for the GC, goroutine stacks and the baseline. The question was: **which part is
which, and does it scale linearly?**

## Method (reproducible)

- Relay started with the opt-in profiler `-pprof-addr 127.0.0.1:16060` (see "The profiler" below).
- `scripts/memprofile.ps1` builds the relay and generator, starts both, waits until `/healthz` shows all
  peers connected, sleeps 10 s, then records: OS working set / private bytes / threads, `runtime.MemStats`
  from `/debug/vars`, goroutine count, a heap profile fetched with `?gc=1` (forced GC), MemStats again after
  that GC, and again 5 s later.
- Matrix: 16 labels x 3 runs = **48 runs, 0 failures** (`loadtest/results/mem-<label>-run<N>.json`).
  Idle = 0.01 updates/s per writer; loaded = 1 writer per room at 10 updates/s; 5 peers per room unless stated.
- `node loadtest/memsummary.js` regenerates every table (`loadtest/results/MEMORY-SUMMARY.md`). Values below
  are medians of 3; the ranges are in that file.

Re-run one point:

```powershell
.\scripts\memprofile.ps1 -Label load-5000 -Rooms 1000 -PeersPerRoom 5 -Rate 10 -Writers 1 -Run 1 -HeapProfile
```

## Results

| peers | idle working set (MB) | idle live heap after GC (MB) | loaded working set (MB) | loaded live heap (MB) | stacks (MB) | goroutines |
|---|---|---|---|---|---|---|
| 0 | 11.5 | 1.5 | | | 0.3 | 8 |
| 1000 | 71.7 | 26.6 | 107.5 | 39.3 | 33.2 | 3209 |
| 2000 | 128.1 | 51.6 | 207.6 | 76.7 | 66.0 | 6409 |
| 5000 | 299.3 | 126.5 | 498.1 | 194.4 | 164.4 | 16009 |
| 10000 | 585.0 | 251.4 | 974.6 | 427.2 | 328.5 | 32009 |

Linear fits over those four sizes (R² 0.99+):

| | idle | loaded |
|---|---|---|
| working set | **58 KB/peer** (+14 MB base) | **98 KB/peer** (+14 MB base) |
| live heap | 25.6 KB/peer | 44.3 KB/peer |
| goroutine stacks | 33.6 KB/peer | 33.6 KB/peer |

So memory is linear in peers in this range; I did not measure above 10 000 peers or with large documents.

## Where the idle bytes are (5000 peers, in-use heap profile, 137 MB total)

| allocation site | MB | per peer | what it is |
|---|---|---|---|
| `hub.newPeer` | 31.7 | ~6.3 KB | the 256-slot `send` channel (256 x 24-byte slice headers = 6 KB) |
| `bufio.NewReaderSize` | 20.6 | ~4.1 KB | per-connection HTTP/WebSocket read buffer |
| `bufio.NewWriterSize` | 18.1 | ~3.6 KB | per-connection write buffer |
| `hub.newRoom` | 10.6 | ~10 KB per room | per-room state (1000 rooms) |
| context / `propagateCancel` | ~8 | ~1.6 KB | per-connection cancel contexts |
| `websocket.newConn`, `newMu` | ~7 | ~1.4 KB | library per-connection state |

Everything else is below 3 MB each. Live heap slope (25.6 KB/peer) and profile total (137 MB / 5000 = 27 KB)
agree.

**Idle closes almost exactly:** HeapInuse 135.1 + StackInuse 164.4 = 299.5 MB against a measured 299.3 MB
working set. At idle, working set is simply heap in use plus goroutine stacks.

## Under load (5000 peers)

- `io.ReadAll` becomes the largest in-use item: 44.5 MB (25%), ≈ message buffers still referenced from
  per-peer send queues when the profile was taken. `room.handleUpdate` adds 9.5 MB.
- By *allocation volume* (`alloc_space`, 562 MB sampled) the top items are not data but per-operation
  machinery: `context.AfterFunc`/`WithDeadlineCause`/`propagateCancel`/`time.newTimer` account for roughly
  half (~320 of 562 MB, cumulative figures that may overlap). I did not read the call graph to confirm the caller;
  my reading is that this is a deadline context and timer created per write, i.e. garbage rather than data,
  which would explain GC headroom growing under load.
- Loaded: HeapInuse 259.4 + StackInuse 164.4 = 423.8 MB vs working set 498.1 MB, so **about 74 MB (15%) is
  not explained by in-use heap + stacks**; it is heap that Go has taken from the OS and not given back (idle
  spans / headroom). I did not break that figure down further.

## Hypotheses: verdicts

- **H1 "a large part of the 130 KB/peer is GC headroom, not live data" — partly supported.** At 5000 loaded
  peers, live heap after GC is ~194 MB in every GC configuration except the memory-limit one (207 MB), while
  the working set moved with the GC setting:

  | setting | working set steady | +5 s | GC cycles |
  |---|---|---|---|
  | default (GOGC=100) | 498 MB | 582 MB | 10 |
  | GOGC=50 | 434 MB | 492 MB | 24 |
  | GOGC=200 | 629 MB | 587 MB | 5 |
  | GOMEMLIMIT=300MiB | 368 MB | 419 MB | ~259 |

  Contradicting detail: the "+5 s" column is higher than "steady" for three of four settings, so a single
  reading of the working set is noisy by tens of MB; treat differences below ~15% as not established.
  Also GOMEMLIMIT here is *below* the live+stack total, so the runtime was GC-thrashing (259 cycles); I did
  not measure the CPU cost of that, so this table is not a recommendation to set it.
- **H2 "idle peers cost much less than loaded peers" — supported.** 58 vs 98 KB/peer working set, 25.6 vs 44.3
  KB/peer live heap. The difference is message buffers in flight plus GC garbage, not anything per-connection.
- The old "~130 KB/peer" figure was a **peak under load including ramp-up**, and the baseline was
  not constant: an earlier pilot of an *empty* relay read 57 MB while this batch read 11.3–11.6 MB. I did not
  find out why (different build/time/OS state are all possible), so absolute MB below ~50 should not be trusted.
  Slopes are less sensitive to that than totals.
- Room size matters little: 5000 peers as 1000x5 / 100x50 / 50x100 gave 299 / 285 / 284 MB idle and
  498 / 433 / 428 MB loaded. Small rooms cost ~5–15% more (per-room state is ~10 KB; I did not test other explanations).

## Goroutines

3.2 goroutines per peer (3 per connection + 1 per room; the per-room one is the actor). Stacks are
**33.6 KB/peer, a third to a half of the whole working set** at idle (164 of 299 MB at 5000). I measured the
total (`StackInuse`) but did *not* attribute it per goroutine, so "which of the three goroutines has the big
stack" is unknown. The stack of the reader goroutine is deep (26 frames through net/http and the websocket
library), which makes it the likely largest, but that is a guess.

## What is not explained / not measured

- The ~74 MB loaded gap above; the cause of the 11 MB vs 57 MB empty-relay difference.
- Whether `StackInuse` is all resident (it is reserved address space; I did not check committed pages).
- Documents larger than the test payload (small updates only), Postgres-backed persistence being on (the runs
  used no database), TLS (adds per-connection state), real browsers, real network latency.
- Windows only. Linux/containers report different RSS for the same Go heap.

## Candidate optimisations (NOT applied; each needs an A/B run with the same matrix before it counts)

1. **Smaller or lazily-allocated send buffer** (`SendBuffer` 256 -> e.g. 64 for idle rooms): saves up to
   ~4.5 KB/peer (~15% of idle live heap). Trade-off: slow clients get kicked (1013) sooner; the kick rate must be
   measured.
2. **Avoid the per-write deadline context/timer** (and per-connection ping goroutine -> one shared ticker):
   would cut allocation churn and ~1 goroutine/peer (~10 KB stack, ≈30% of stack cost if stacks are equal).
   Touches timeouts, so the slow-peer tests must still pass.
3. **Avoid `io.ReadAll` per message** (bounded reusable/pooled buffer, still honouring the size limit).
4. **GC tuning** (GOGC / GOMEMLIMIT): lowers the working set but costs CPU; only worth it with a measured
   CPU figure and a memory limit that is above live+stacks.

## The profiler (`-pprof-addr`)

Off by default. When set (flag or `EDGESYNC_PPROF_ADDR`), the relay serves `/debug/pprof/` and `/debug/vars`
on a **separate listener that must be loopback** (`127.0.0.1:6060`, `[::1]:6060`, `localhost:6060`); anything
else, including a bare `:6060`, is refused at startup. It is never mounted on the public relay port. Heap and
goroutine profiles can contain tokens and document content, so do not expose it, tunnel it, or attach
profiles to issues.

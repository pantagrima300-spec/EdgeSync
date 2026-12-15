// Command loadtest drives a running EdgeSync relay with synthetic peers and reports what it measured.
// See loadtest/README.md for the scenarios, the exact commands, and what the numbers do and do not mean.
//
// What a run does: connect rooms x peers WebSocket peers; some of them ("writers") send a unique, well-formed
// sync Update frame at a fixed rate; every other peer in the room timestamps what it receives. Latency is
// receive time minus send time on ONE monotonic clock (the generator process), so there is no cross-machine
// clock error. Only messages SENT inside the measurement window count, after a warm-up.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

type params struct {
	Label          string        `json:"label"`
	URL            string        `json:"url"`
	Rooms          int           `json:"rooms"`
	PeersPerRoom   int           `json:"peers_per_room"`
	WritersPerRoom int           `json:"writers_per_room"`
	Rate           float64       `json:"rate_per_writer_per_s"`
	PayloadBytes   int           `json:"payload_bytes"`
	Warmup         time.Duration `json:"warmup_ns"`
	Duration       time.Duration `json:"window_ns"`
	ConnectConc    int           `json:"connect_concurrency"`
	Stall          int           `json:"stalled_peers_in_room0"`
	StormAt        time.Duration `json:"storm_at_ns"`
	StormFrac      float64       `json:"storm_fraction"`
	Health         string        `json:"health_url"`
	Floor          bool          `json:"floor"`
}

type runner struct {
	p     params
	t0    time.Time
	base  int64 // clockNS at start: all times are offsets from it
	rooms []string

	windowStart atomic.Int64
	windowEnd   atomic.Int64

	lat    hist
	rejoin hist
	conn   hist

	connOK, connFail     atomic.Int64
	rejoinOK, rejoinFail atomic.Int64
	sentWin              []atomic.Int64 // per room
	recvWin              atomic.Int64
	writeErrs, skipped   atomic.Int64
	replayFrames         atomic.Int64
	replayBytes          atomic.Int64
	otherFrames          atomic.Int64
	bytesIn              atomic.Int64
	stormKilled          atomic.Int64
	stalledCount         int

	mu          sync.Mutex
	disconnects map[string]int // close status or error class -> count
	stallResult map[string]int

	stallRelease chan struct{}
}

type peer struct {
	id      uint32
	room    int
	writer  bool
	stalled bool

	mu    sync.Mutex
	c     *websocket.Conn
	storm atomic.Bool
}

func (p *peer) set(c *websocket.Conn) { p.mu.Lock(); p.c = c; p.mu.Unlock() }
func (p *peer) get() *websocket.Conn  { p.mu.Lock(); defer p.mu.Unlock(); return p.c }

func (r *runner) now() int64 { return clockNS() - r.base }

func (r *runner) bump(m map[string]int, k string) { r.mu.Lock(); m[k]++; r.mu.Unlock() }

func classify(err error) string {
	if err == nil {
		return "none"
	}
	if s := websocket.CloseStatus(err); s != -1 {
		return fmt.Sprintf("close %d", int(s))
	}
	var ne interface{ Timeout() bool }
	if errors.As(err, &ne) && ne.Timeout() {
		return "timeout"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	if errors.Is(err, io.EOF) {
		return "eof"
	}
	return "other: " + trim(err.Error(), 60)
}

func trim(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

func (r *runner) dial(ctx context.Context, p *peer) (*websocket.Conn, error) {
	dctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(dctx, fmt.Sprintf("%s/ws/%s", r.p.URL, r.rooms[p.room]), nil)
	if err != nil {
		return nil, err
	}
	c.SetReadLimit(4 << 20)
	return c, nil
}

func (r *runner) runPeer(ctx context.Context, p *peer, sem chan struct{}, joined *sync.WaitGroup) {
	first := true
	for {
		start := r.now()
		if first {
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				joined.Done()
				return
			}
		}
		c, err := r.dial(ctx, p)
		if err != nil {
			if first {
				<-sem
				r.connFail.Add(1)
				r.bump(r.disconnects, "dial: "+classify(err))
				joined.Done()
			} else {
				r.rejoinFail.Add(1)
			}
			return
		}
		p.set(c)
		joinNS := r.now()
		firstSeen := false
		var rerr error
		onFirst := func() {
			if firstSeen {
				return
			}
			firstSeen = true
			d := r.now() - start
			if first {
				r.conn.add(d)
				r.connOK.Add(1)
				<-sem
				joined.Done()
			} else {
				r.rejoin.add(d)
				r.rejoinOK.Add(1)
			}
		}
		if p.stalled {
			rerr = r.stallLoop(ctx, c, onFirst)
		} else {
			rerr = r.readLoop(ctx, c, joinNS, onFirst)
		}
		p.set(nil)
		if !firstSeen && first { // connected but never got a first frame
			<-sem
			r.connFail.Add(1)
			joined.Done()
		}
		c.CloseNow()
		if ctx.Err() != nil {
			return
		}
		if p.storm.CompareAndSwap(true, false) {
			first = false
			continue
		}
		if p.stalled {
			return
		}
		r.bump(r.disconnects, classify(rerr))
		return
	}
}

func (r *runner) readLoop(ctx context.Context, c *websocket.Conn, joinNS int64, onFirst func()) error {
	for {
		_, msg, err := c.Read(ctx)
		if err != nil {
			return err
		}
		recvNS := r.now()
		onFirst()
		r.bytesIn.Add(int64(len(msg)))
		m, ok := decodeLoad(msg)
		if !ok {
			r.otherFrames.Add(1)
			continue
		}
		if m.sentNS < joinNS { // replayed from the room's log on join: not a live delivery
			r.replayFrames.Add(1)
			r.replayBytes.Add(int64(len(msg)))
			continue
		}
		if m.sentNS >= r.windowStart.Load() && m.sentNS < r.windowEnd.Load() {
			r.lat.add(recvNS - m.sentNS)
			r.recvWin.Add(1)
		}
	}
}

// stallLoop reads ONE frame (so the join is observed), then stops reading until the run ends. A relay that
// protects itself must kick a peer whose queue fills; afterwards we read once to learn how the socket ended.
func (r *runner) stallLoop(ctx context.Context, c *websocket.Conn, onFirst func()) error {
	if _, _, err := c.Read(ctx); err != nil {
		return err
	}
	onFirst()
	select {
	case <-r.stallRelease:
	case <-ctx.Done():
		return ctx.Err()
	}
	for { // drain whatever was queued, then see how it ended
		rctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		_, _, err := c.Read(rctx)
		cancel()
		if err != nil {
			r.bump(r.stallResult, classify(err))
			return err
		}
	}
}

func (r *runner) writer(ctx context.Context, p *peer) {
	interval := time.Duration(float64(time.Second) / r.p.Rate)
	next := time.Now().Add(time.Duration(rand.Float64() * float64(interval))) // de-synchronise writers
	var seq uint64
	for ctx.Err() == nil {
		if d := time.Until(next); d > 0 {
			t := time.NewTimer(d)
			select {
			case <-ctx.Done():
				t.Stop()
				return
			case <-t.C:
			}
		}
		next = next.Add(interval)
		if time.Until(next) < -time.Second { // far behind (machine stalled): do not fire a burst of catch-up sends
			next = time.Now().Add(interval)
		}
		c := p.get()
		if c == nil {
			r.skipped.Add(1)
			continue
		}
		seq++
		sent := r.now()
		frame := encodeLoad(loadMsg{peer: p.id, seq: seq, sentNS: sent}, r.p.PayloadBytes)
		wctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		err := c.Write(wctx, websocket.MessageBinary, frame)
		cancel()
		if err != nil {
			r.writeErrs.Add(1)
			continue
		}
		if sent >= r.windowStart.Load() && sent < r.windowEnd.Load() {
			r.sentWin[p.room].Add(1)
		}
	}
}

// ---- health counters ----

func fetchHealth(url string) map[string]float64 {
	if url == "" {
		return nil
	}
	cl := http.Client{Timeout: 5 * time.Second}
	resp, err := cl.Get(url)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var raw map[string]any
	if json.NewDecoder(resp.Body).Decode(&raw) != nil {
		return nil
	}
	out := map[string]float64{}
	for k, v := range raw {
		if f, ok := v.(float64); ok {
			out[k] = f
		}
	}
	return out
}

// ---- results ----

type ms = float64

type latencyMS struct {
	Count int64 `json:"count"`
	Mean  ms    `json:"mean"`
	P50   ms    `json:"p50"`
	P90   ms    `json:"p90"`
	P95   ms    `json:"p95"`
	P99   ms    `json:"p99"`
	Max   ms    `json:"max"`
}

func summarize(h *hist) latencyMS {
	f := func(ns float64) ms { return math.Round(ns/1e3) / 1000 } // ns -> ms, 3 decimals (microseconds)
	return latencyMS{
		Count: h.n.Load(), Mean: f(h.mean()), P50: f(h.quantile(0.50)), P90: f(h.quantile(0.90)),
		P95: f(h.quantile(0.95)), P99: f(h.quantile(0.99)), Max: f(float64(h.max.Load())),
	}
}

type result struct {
	Params  params `json:"params"`
	Machine struct {
		OS, Arch  string
		NumCPU    int
		GoVersion string
	} `json:"generator_machine"`
	Peers struct {
		Target      int            `json:"target"`
		Connected   int64          `json:"connected"`
		ConnectFail int64          `json:"connect_failed"`
		ConnectMS   latencyMS      `json:"connect_to_first_frame_ms"`
		Disconnects map[string]int `json:"unexpected_disconnects"`
	} `json:"peers"`
	WindowSeconds float64   `json:"window_seconds"`
	Sent          int64     `json:"updates_sent_in_window"`
	Expected      int64     `json:"deliveries_expected"`
	Received      int64     `json:"deliveries_received"`
	DeliveryRatio float64   `json:"delivery_ratio"`
	SendRate      float64   `json:"updates_sent_per_s"`
	DeliveryRate  float64   `json:"deliveries_per_s"`
	LatencyMS     latencyMS `json:"latency_ms"`
	NegativeLat   int64     `json:"negative_latency_samples"`
	WriteErrors   int64     `json:"write_errors"`
	SkippedTicks  int64     `json:"writer_ticks_skipped_no_connection"`
	Replay        struct {
		Frames int64 `json:"frames"`
		Bytes  int64 `json:"bytes"`
	} `json:"join_replay_not_counted"`
	Stall *struct {
		Peers   int            `json:"peers"`
		Outcome map[string]int `json:"how_they_ended"`
	} `json:"stalled_peers,omitempty"`
	Storm *struct {
		Killed     int64     `json:"connections_killed"`
		Rejoined   int64     `json:"rejoined"`
		Failed     int64     `json:"rejoin_failed"`
		RejoinMS   latencyMS `json:"rejoin_to_first_frame_ms"`
		Unreliable string    `json:"note"`
	} `json:"reconnect_storm,omitempty"`
	RelayHealth struct {
		Before map[string]float64 `json:"before,omitempty"`
		After  map[string]float64 `json:"after,omitempty"`
		Delta  map[string]float64 `json:"delta,omitempty"`
	} `json:"relay_healthz"`
}

func main() {
	var p params
	var roomsFile, out string
	flag.StringVar(&p.Label, "label", "run", "name for this run (goes into the result)")
	flag.StringVar(&p.URL, "url", "ws://127.0.0.1:18081", "relay base URL (ws://host:port, no path)")
	flag.IntVar(&p.Rooms, "rooms", 1, "number of rooms")
	flag.IntVar(&p.PeersPerRoom, "peers-per-room", 10, "peers per room (including writers and stalled peers)")
	flag.IntVar(&p.WritersPerRoom, "writers-per-room", 1, "peers per room that send updates")
	flag.Float64Var(&p.Rate, "rate", 10, "updates per second per writer")
	flag.IntVar(&p.PayloadBytes, "payload", 100, "update payload bytes (min 24)")
	flag.DurationVar(&p.Warmup, "warmup", 5*time.Second, "writers run this long before measuring")
	flag.DurationVar(&p.Duration, "duration", 20*time.Second, "measurement window")
	flag.IntVar(&p.ConnectConc, "connect-conc", 64, "concurrent connection attempts while ramping up")
	flag.IntVar(&p.Stall, "stall", 0, "peers in room 0 that stop reading (they should be kicked, not slow everyone)")
	flag.DurationVar(&p.StormAt, "storm-at", 0, "reconnect storm this long after the window starts (0 = none)")
	flag.Float64Var(&p.StormFrac, "storm-frac", 0.5, "fraction of peers dropped by the storm")
	flag.StringVar(&p.Health, "health", "", "relay /healthz URL: counters before/after are recorded")
	flag.BoolVar(&p.Floor, "floor", false, "run against an in-process naive broadcaster (calibration), ignoring -url")
	flag.StringVar(&roomsFile, "room-ids-file", "", "file with one room id per line (needed for a database-backed relay); default load-<n>")
	flag.StringVar(&out, "out", "", "write the JSON result here")
	flag.Parse()

	if p.Rooms < 1 || p.PeersPerRoom < 2 || p.WritersPerRoom < 1 || p.WritersPerRoom+p.Stall > p.PeersPerRoom || p.Rate <= 0 || p.Duration <= 0 {
		fatal("invalid sizes: need rooms>=1, peers-per-room>=2, 1<=writers, writers+stall<=peers-per-room, rate>0, duration>0")
	}
	if p.Stall > 0 && p.WritersPerRoom+p.Stall >= p.PeersPerRoom {
		fatal("stalled peers need at least one live reader in room 0 (writers+stall < peers-per-room)")
	}
	if p.PayloadBytes < minPayloadSize {
		p.PayloadBytes = minPayloadSize
	}
	if p.Floor {
		u, stop, err := startFloor()
		if err != nil {
			fatal(err.Error())
		}
		defer stop()
		p.URL, p.Health = u, ""
	}

	r := &runner{p: p, t0: time.Now(), base: clockNS(), disconnects: map[string]int{}, stallResult: map[string]int{}, stallRelease: make(chan struct{})}
	r.windowStart.Store(math.MaxInt64)
	r.windowEnd.Store(math.MaxInt64)
	r.sentWin = make([]atomic.Int64, p.Rooms)
	r.rooms = make([]string, p.Rooms)
	for i := range r.rooms {
		r.rooms[i] = fmt.Sprintf("load-%d", i)
	}
	if roomsFile != "" {
		ids := readLines(roomsFile)
		if len(ids) < p.Rooms {
			fatal(fmt.Sprintf("%s has %d ids, need %d", roomsFile, len(ids), p.Rooms))
		}
		copy(r.rooms, ids)
	}

	before := fetchHealth(p.Health)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	writerCtx, stopWriters := context.WithCancel(ctx)

	var peers []*peer
	var id uint32
	for room := 0; room < p.Rooms; room++ {
		for i := 0; i < p.PeersPerRoom; i++ {
			id++
			pr := &peer{id: id, room: room}
			switch {
			case i < p.WritersPerRoom:
				pr.writer = true
			case room == 0 && i >= p.PeersPerRoom-p.Stall:
				pr.stalled = true
				r.stalledCount++
			}
			peers = append(peers, pr)
		}
	}
	fmt.Printf("[%s] connecting %d peers (%d rooms x %d, %d writers/room at %.1f/s, payload %dB) -> %s\n",
		p.Label, len(peers), p.Rooms, p.PeersPerRoom, p.WritersPerRoom, p.Rate, p.PayloadBytes, p.URL)

	var all, joined sync.WaitGroup
	sem := make(chan struct{}, p.ConnectConc)
	joined.Add(len(peers))
	for _, pr := range peers {
		all.Add(1)
		go func() { defer all.Done(); r.runPeer(ctx, pr, sem, &joined) }()
	}
	done := make(chan struct{})
	go func() { joined.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(90 * time.Second):
		fmt.Println("WARNING: connect phase did not finish in 90s; continuing with who is connected")
	}
	fmt.Printf("[%s] connected %d, failed %d (connect phase %.1fs)\n", p.Label, r.connOK.Load(), r.connFail.Load(), time.Since(r.t0).Seconds())

	var wwg sync.WaitGroup
	for _, pr := range peers {
		if pr.writer {
			wwg.Add(1)
			go func() { defer wwg.Done(); r.writer(writerCtx, pr) }()
		}
	}
	time.Sleep(p.Warmup)
	startNS := r.now()
	r.windowStart.Store(startNS)
	fmt.Printf("[%s] measuring for %s\n", p.Label, p.Duration)
	if p.StormAt > 0 {
		go func() {
			time.Sleep(p.StormAt)
			var cand []*peer
			for _, pr := range peers {
				if !pr.stalled && pr.get() != nil {
					cand = append(cand, pr)
				}
			}
			rand.Shuffle(len(cand), func(i, j int) { cand[i], cand[j] = cand[j], cand[i] })
			k := int(float64(len(cand)) * p.StormFrac)
			for _, pr := range cand[:k] {
				pr.storm.Store(true)
				if c := pr.get(); c != nil {
					r.stormKilled.Add(1)
					c.CloseNow()
				}
			}
			fmt.Printf("[%s] storm: dropped %d connections at once\n", p.Label, k)
		}()
	}
	time.Sleep(p.Duration)
	endNS := r.now()
	r.windowEnd.Store(endNS)
	stopWriters()
	wwg.Wait()
	time.Sleep(1500 * time.Millisecond) // let in-flight deliveries land
	close(r.stallRelease)
	if p.Stall > 0 {
		time.Sleep(3 * time.Second) // stalled peers read once and record how their socket ended
	}
	after := fetchHealth(p.Health)
	cancel()
	waitTimeout(&all, 10*time.Second)

	// ---- assemble ----
	var res result
	res.Params = p
	res.Machine.OS, res.Machine.Arch, res.Machine.NumCPU, res.Machine.GoVersion = runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), runtime.Version()
	res.Peers.Target = len(peers)
	res.Peers.Connected, res.Peers.ConnectFail = r.connOK.Load(), r.connFail.Load()
	res.Peers.ConnectMS = summarize(&r.conn)
	res.Peers.Disconnects = r.disconnects
	res.WindowSeconds = float64(endNS-startNS) / 1e9
	for room := range r.sentWin {
		s := r.sentWin[room].Load()
		res.Sent += s
		receivers := int64(p.PeersPerRoom - 1)
		if room == 0 {
			receivers -= int64(p.Stall)
		}
		res.Expected += s * receivers
	}
	res.Received = r.recvWin.Load()
	if res.Expected > 0 {
		res.DeliveryRatio = math.Round(float64(res.Received)/float64(res.Expected)*10000) / 10000
	}
	res.SendRate = math.Round(float64(res.Sent)/res.WindowSeconds*10) / 10
	res.DeliveryRate = math.Round(float64(res.Received)/res.WindowSeconds*10) / 10
	res.LatencyMS = summarize(&r.lat)
	res.NegativeLat = r.lat.neg.Load()
	res.WriteErrors, res.SkippedTicks = r.writeErrs.Load(), r.skipped.Load()
	res.Replay.Frames, res.Replay.Bytes = r.replayFrames.Load(), r.replayBytes.Load()
	if p.Stall > 0 {
		res.Stall = &struct {
			Peers   int            `json:"peers"`
			Outcome map[string]int `json:"how_they_ended"`
		}{p.Stall, r.stallResult}
	}
	if p.StormAt > 0 {
		res.Storm = &struct {
			Killed     int64     `json:"connections_killed"`
			Rejoined   int64     `json:"rejoined"`
			Failed     int64     `json:"rejoin_failed"`
			RejoinMS   latencyMS `json:"rejoin_to_first_frame_ms"`
			Unreliable string    `json:"note"`
		}{r.stormKilled.Load(), r.rejoinOK.Load(), r.rejoinFail.Load(), summarize(&r.rejoin),
			"delivery_ratio is an upper-bound comparison during a storm: peers that were disconnected could not receive"}
	}
	res.RelayHealth.Before, res.RelayHealth.After = before, after
	if before != nil && after != nil {
		res.RelayHealth.Delta = map[string]float64{}
		keys := make([]string, 0)
		for k := range after {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			res.RelayHealth.Delta[k] = after[k] - before[k]
		}
	}
	printSummary(res)
	if out != "" {
		b, _ := json.MarshalIndent(res, "", "  ")
		if err := os.WriteFile(out, b, 0o644); err != nil {
			fatal(err.Error())
		}
		fmt.Println("result written to", out)
	}
}

func printSummary(r result) {
	l := r.LatencyMS
	fmt.Printf("\n== %s ==\n", r.Params.Label)
	fmt.Printf("peers        connected %d/%d (failed %d), connect->first frame p50 %.1f ms p95 %.1f ms\n",
		r.Peers.Connected, r.Peers.Target, r.Peers.ConnectFail, r.Peers.ConnectMS.P50, r.Peers.ConnectMS.P95)
	if len(r.Peers.Disconnects) > 0 {
		fmt.Printf("disconnects  %v\n", r.Peers.Disconnects)
	}
	fmt.Printf("throughput   %.0f updates/s sent, %.0f deliveries/s over %.1fs\n", r.SendRate, r.DeliveryRate, r.WindowSeconds)
	fmt.Printf("delivery     %d of %d expected (%.3f%%)\n", r.Received, r.Expected, r.DeliveryRatio*100)
	fmt.Printf("latency ms   p50 %.3f  p90 %.3f  p95 %.3f  p99 %.3f  max %.3f  (n=%d)\n", l.P50, l.P90, l.P95, l.P99, l.Max, l.Count)
	if r.WriteErrors+r.SkippedTicks > 0 {
		fmt.Printf("generator    write errors %d, skipped ticks %d\n", r.WriteErrors, r.SkippedTicks)
	}
	if r.Stall != nil {
		fmt.Printf("stalled      %d peers, ended: %v\n", r.Stall.Peers, r.Stall.Outcome)
	}
	if r.Storm != nil {
		fmt.Printf("storm        killed %d, rejoined %d, failed %d, rejoin p50 %.1f ms p95 %.1f ms max %.1f ms\n",
			r.Storm.Killed, r.Storm.Rejoined, r.Storm.Failed, r.Storm.RejoinMS.P50, r.Storm.RejoinMS.P95, r.Storm.RejoinMS.Max)
	}
	if d := r.RelayHealth.Delta; d != nil {
		fmt.Printf("relay        frames_in +%.0f frames_out +%.0f kicks +%.0f rejected +%.0f duplicates +%.0f persisted +%.0f persist_errors +%.0f pending(after) %.0f\n",
			d["frames_in"], d["frames_out"], d["kicks"], d["rejected"], d["duplicates"], d["persisted_updates"], d["persist_errors"], r.RelayHealth.After["pending_updates"])
	}
}

func readLines(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		fatal(err.Error())
	}
	defer f.Close()
	var out []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if s := strings.TrimSpace(sc.Text()); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func waitTimeout(wg *sync.WaitGroup, d time.Duration) {
	c := make(chan struct{})
	go func() { wg.Wait(); close(c) }()
	select {
	case <-c:
	case <-time.After(d):
	}
}

func fatal(msg string) {
	fmt.Fprintln(os.Stderr, "loadtest:", msg)
	os.Exit(2)
}

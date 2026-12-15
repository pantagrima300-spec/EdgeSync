// Command relay is the EdgeSync WebSocket sync relay.
//
//	relay [flags]            every flag also reads an EDGESYNC_* environment variable
//	                         (flag > environment > default); see parseConfig.
//
// Until JWT auth lands (M4) the relay is unauthenticated, so it listens on loopback only
// by default and warns if told otherwise.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"edgesync/server/internal/server"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	err := run(ctx, os.Args[1:], os.Getenv, os.Stderr, nil)
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "relay:", err)
		os.Exit(1)
	}
}

// run is main without process globals, so tests can drive it. onListen, if non-nil, is
// called with the bound address once the listener is up (useful with --addr :0).
func run(ctx context.Context, args []string, getenv func(string) string, logOut io.Writer, onListen func(net.Addr)) error {
	opts, err := parseConfig(args, getenv, logOut)
	if err != nil {
		return err
	}
	cfg := opts.Server
	logger := slog.New(slog.NewTextHandler(logOut, &slog.HandlerOptions{Level: opts.Level}))

	if opts.DatabaseURL != "" {
		store, err := openStore(ctx, opts.DatabaseURL, opts.Migrate)
		if err != nil {
			return err
		}
		// Closed only after srv.Run returns: shutdown flushes pending updates through it first.
		defer store.Close()
		cfg.Hub.Store = hubStore{s: store}
		if opts.PurgeInterval > 0 {
			purgeCtx, stopPurge := context.WithCancel(ctx)
			purged := make(chan struct{})
			go func() {
				defer close(purged)
				purgeLoop(purgeCtx, store, opts.PurgeInterval, opts.RetainRetired, logger)
			}()
			// Registered after store.Close, so it runs BEFORE it: the loop never uses a closed pool.
			defer func() { stopPurge(); <-purged }()
		}
		logger.Info("persistence enabled (Postgres)", "migrated", opts.Migrate, "compaction", cfg.Hub.CompactEnabled)
		if cfg.Hub.CompactEnabled {
			logger.Warn("compaction is on and the relay has no authentication yet: any client that is asked for a snapshot can replace the workspace snapshot; retired rows are kept for " + opts.RetainRetired.String())
		}
	} else {
		logger.Warn("no database configured: rooms live in memory only and are lost when they empty or the relay restarts")
	}

	srv, err := server.New(cfg, logger)
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", cfg.Addr, err)
	}
	if !isLoopback(ln.Addr()) {
		logger.Warn("listening on a non-loopback address; the relay has NO authentication yet (JWT arrives in M4)",
			"addr", ln.Addr().String())
	}
	logger.Info("relay listening",
		"addr", ln.Addr().String(),
		"allowed_origins", strings.Join(cfg.AllowedOrigins, ","),
		"max_peers_per_room", cfg.Hub.MaxPeersPerRoom,
		"max_frame_bytes", cfg.Hub.MaxFrameBytes)
	if onListen != nil {
		onListen(ln.Addr())
	}
	return srv.Run(ctx, ln)
}

func isLoopback(a net.Addr) bool {
	tcp, ok := a.(*net.TCPAddr)
	return ok && tcp.IP.IsLoopback()
}

// parseConfig builds the configuration from defaults, then EDGESYNC_* environment
// variables, then flags (later sources win).
func parseConfig(args []string, getenv func(string) string, out io.Writer) (options, error) {
	cfg := server.DefaultConfig()
	logLevel := "info"
	var databaseURL string
	var migrate bool
	var retain, purgeEvery time.Duration

	fs := flag.NewFlagSet("relay", flag.ContinueOnError)
	fs.SetOutput(out)
	fs.StringVar(&cfg.Addr, "addr", cfg.Addr, "listen address (loopback by default: the relay has no auth yet)")
	fs.Func("allowed-origins", "comma-separated browser origin hosts allowed to connect, e.g. localhost:5173", func(v string) error {
		cfg.AllowedOrigins = splitList(v)
		return nil
	})
	fs.IntVar(&cfg.Hub.MaxPeersPerRoom, "max-peers-per-room", cfg.Hub.MaxPeersPerRoom, "peers allowed per workspace room")
	fs.IntVar(&cfg.Hub.MaxRooms, "max-rooms", cfg.Hub.MaxRooms, "rooms allowed at once")
	fs.IntVar(&cfg.Hub.MaxFrameBytes, "max-frame-bytes", cfg.Hub.MaxFrameBytes, "largest accepted message in bytes")
	fs.IntVar(&cfg.Hub.MaxLogBytes, "max-log-bytes", cfg.Hub.MaxLogBytes, "per-room in-memory update log cap in bytes")
	fs.IntVar(&cfg.Hub.SendBuffer, "send-buffer", cfg.Hub.SendBuffer, "frames queued per peer before it is dropped as too slow")
	fs.DurationVar(&cfg.Hub.WriteTimeout, "write-timeout", cfg.Hub.WriteTimeout, "per-write deadline")
	fs.DurationVar(&cfg.PingInterval, "ping-interval", cfg.PingInterval, "liveness ping interval")
	fs.DurationVar(&cfg.PongTimeout, "pong-timeout", cfg.PongTimeout, "time to wait for a pong")
	fs.DurationVar(&cfg.ShutdownTimeout, "shutdown-timeout", cfg.ShutdownTimeout, "graceful shutdown bound")
	fs.StringVar(&logLevel, "log-level", logLevel, "debug | info | warn | error")
	fs.StringVar(&databaseURL, "database-url", "", "Postgres URL; empty = in-memory only. Prefer EDGESYNC_DATABASE_URL: a flag is visible in the process list")
	fs.BoolVar(&migrate, "migrate", false, "apply the embedded schema migrations at startup")
	fs.IntVar(&cfg.Hub.MaxPendingBytes, "max-pending-bytes", cfg.Hub.MaxPendingBytes, "per-room bytes waiting to be saved before the sender is refused")
	fs.DurationVar(&cfg.Hub.LoadTimeout, "load-timeout", cfg.Hub.LoadTimeout, "time allowed to load a room from the database")
	fs.BoolVar(&cfg.Hub.CompactEnabled, "enable-compaction", false, "ask clients for snapshots and accept uploads (needs a database; UNAUTHENTICATED until M4d, use on trusted networks only)")
	fs.IntVar(&cfg.Hub.CompactMinUpdates, "compact-min-updates", cfg.Hub.CompactMinUpdates, "request a snapshot once this many log entries follow the last one")
	fs.IntVar(&cfg.Hub.CompactMinBytes, "compact-min-bytes", cfg.Hub.CompactMinBytes, "... or this many bytes")
	fs.DurationVar(&cfg.Hub.CompactMinInterval, "compact-min-interval", cfg.Hub.CompactMinInterval, "at most one snapshot request per room per interval")
	fs.IntVar(&cfg.Hub.MaxSnapshotBytes, "max-snapshot-bytes", cfg.Hub.MaxSnapshotBytes, "largest accepted snapshot upload in bytes")
	fs.DurationVar(&retain, "retain-retired", 24*time.Hour, "how long compacted log rows are kept before they are purged")
	fs.DurationVar(&purgeEvery, "purge-interval", time.Hour, "how often retired rows are purged (0 disables)")

	// Environment first, so explicit flags override it.
	var envErr error
	fs.VisitAll(func(f *flag.Flag) {
		name := "EDGESYNC_" + strings.ToUpper(strings.ReplaceAll(f.Name, "-", "_"))
		if v := getenv(name); v != "" && envErr == nil {
			if err := fs.Set(f.Name, v); err != nil {
				envErr = fmt.Errorf("%s=%q: %w", name, v, err)
			}
		}
	})
	if envErr != nil {
		return options{}, envErr
	}
	if err := fs.Parse(args); err != nil {
		return options{}, err
	}

	var level slog.Level
	if err := level.UnmarshalText([]byte(logLevel)); err != nil {
		return options{}, fmt.Errorf("invalid --log-level %q", logLevel)
	}
	if migrate && databaseURL == "" {
		return options{}, errors.New("--migrate needs a database URL")
	}
	if cfg.Hub.CompactEnabled && databaseURL == "" {
		return options{}, errors.New("--enable-compaction needs a database URL")
	}
	if retain <= 0 || purgeEvery < 0 {
		return options{}, errors.New("--retain-retired must be positive and --purge-interval not negative")
	}
	if err := cfg.Validate(); err != nil {
		return options{}, err
	}
	return options{Server: cfg, Level: level, DatabaseURL: databaseURL, Migrate: migrate, RetainRetired: retain, PurgeInterval: purgeEvery}, nil
}

// options is everything parseConfig produces.
type options struct {
	Server      server.Config
	Level       slog.Level
	DatabaseURL string // a secret: never log it
	Migrate     bool

	RetainRetired time.Duration
	PurgeInterval time.Duration
}

func splitList(v string) []string {
	var out []string
	for _, part := range strings.Split(v, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}

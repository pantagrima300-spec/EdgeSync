package server

import (
	"fmt"
	"path"
	"time"

	"edgesync/server/internal/auth"
	"edgesync/server/internal/hub"
)

// Config is the relay's runtime configuration.
type Config struct {
	// Addr is the listen address. Default is loopback-only because the relay has no
	// authentication until M4.
	Addr string

	// AllowedOrigins are host patterns (path.Match syntax, matched case-insensitively
	// against the browser's Origin host, port included) allowed to open cross-origin
	// WebSockets. A request with NO Origin header (non-browser clients) is always allowed,
	// and so is an origin equal to the request's own host.
	AllowedOrigins []string

	PingInterval    time.Duration // how often to ping each peer
	PongTimeout     time.Duration // how long to wait for the pong before dropping the peer
	CloseTimeout    time.Duration // bound on the WebSocket close handshake
	ShutdownTimeout time.Duration // bound on graceful shutdown

	// Auth, when set, turns authentication on: every WebSocket and /api request needs a valid token and
	// the caller must be a member of the workspace. It needs Directory and a persistent hub store
	// (membership lives in the database). Nil keeps the local, unauthenticated mode.
	Auth      *auth.Verifier
	Directory Directory
	// Sharing, when set (it needs Auth), adds the member and invite routes and claims invites at sign-in.
	Sharing Sharing
	// SweepInterval is how often the relay re-checks the roles of everyone connected and closes connections
	// whose access is gone or changed (a backstop for changes made outside the API and for races). 0 = off.
	// Needs Directory to implement RoleLister.
	SweepInterval time.Duration

	Hub hub.Config
}

// DefaultConfig returns the documented defaults.
func DefaultConfig() Config {
	return Config{
		Addr:            "127.0.0.1:8080",
		AllowedOrigins:  []string{"localhost:5173", "127.0.0.1:5173"},
		PingInterval:    30 * time.Second,
		PongTimeout:     10 * time.Second,
		CloseTimeout:    2 * time.Second,
		ShutdownTimeout: 10 * time.Second,
		Hub:             hub.DefaultConfig(),
	}
}

// Validate normalizes the config and reports the first problem.
func (c *Config) Validate() error {
	if c.Addr == "" {
		return fmt.Errorf("addr must not be empty")
	}
	for _, p := range c.AllowedOrigins {
		if _, err := path.Match(p, ""); err != nil {
			return fmt.Errorf("allowed origin pattern %q is invalid: %w", p, err)
		}
		if p == "*" {
			return fmt.Errorf(`allowed origin "*" would let any website connect; list explicit hosts`)
		}
	}
	for name, d := range map[string]time.Duration{
		"ping-interval":    c.PingInterval,
		"pong-timeout":     c.PongTimeout,
		"close-timeout":    c.CloseTimeout,
		"shutdown-timeout": c.ShutdownTimeout,
	} {
		if d <= 0 {
			return fmt.Errorf("%s must be positive", name)
		}
	}
	if c.Auth != nil && c.Directory == nil {
		return fmt.Errorf("authentication needs a directory of workspace members")
	}
	if c.SweepInterval < 0 {
		return fmt.Errorf("revoke-sweep must not be negative")
	}
	if c.Sharing != nil && c.Auth == nil {
		return fmt.Errorf("sharing needs authentication")
	}
	if c.Auth != nil && c.Hub.Store == nil {
		return fmt.Errorf("authentication needs persistence: membership lives in the database")
	}
	c.Hub = c.Hub.WithDefaults()
	return nil
}

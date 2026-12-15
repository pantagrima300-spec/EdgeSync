// Package hub is the room manager of the EdgeSync relay.
//
// Architecture (see ARCHITECTURE.md and docs/protocol.md):
//
//	Hub        registry of rooms (mutex-protected, tiny critical sections)
//	room       ONE goroutine that exclusively owns the room's peers, update log and
//	           awareness cache. Everything else talks to it through a channel, so room
//	           state needs no locks (the "actor" pattern).
//	peer       two goroutines per connection: a reader (parse, forward to the room) and
//	           a writer (drain the peer's send channel to the socket).
//
// The hub knows nothing about HTTP or WebSocket libraries: it works with the small Conn
// interface, so it is fully testable with in-memory fakes. M3c adapts coder/websocket.
package hub

import (
	"context"
	"errors"
	"fmt"
)

// Conn is one WebSocket-like connection carrying whole binary messages.
type Conn interface {
	// Read blocks for the next message. The returned slice is OWNED by the caller (the
	// implementation must not reuse its buffer): the hub retains payloads in the room log.
	// Read must return promptly when ctx is cancelled.
	Read(ctx context.Context) ([]byte, error)
	// Write sends one binary message, honouring ctx cancellation and deadline.
	Write(ctx context.Context, msg []byte) error
	// Close ends the connection with a WebSocket close code and reason. The hub calls it
	// exactly once per connection, after its goroutines have stopped.
	Close(code int, reason string) error
}

// WebSocket close codes the hub uses (RFC 6455 section 7.4).
const (
	CloseNormal          = 1000
	CloseGoingAway       = 1001
	CloseUnsupportedData = 1003
	ClosePolicyViolation = 1008
	// CloseTokenExpired is in the 4400-4499 range y-websocket treats as "do not reconnect blindly":
	// the client must obtain a fresh token first.
	CloseTokenExpired = 4401
	// CloseRoleChanged: the person's role in the workspace changed while connected. The client asks the
	// relay for its role again and reconnects (4400-4499 is never retried blindly).
	CloseRoleChanged = 4402
	// CloseAccessRemoved: the person was removed from the workspace. Terminal: reconnecting would be refused.
	CloseAccessRemoved = 4403
	CloseMessageTooBig = 1009
	CloseTryAgainLater = 1013
)

var (
	// ErrUnsupportedData may be returned by Conn.Read when the peer sent a message the
	// protocol does not allow (e.g. a WebSocket text frame). The hub then closes the
	// connection with 1003 instead of treating it as an ordinary disconnect.
	ErrUnsupportedData = errors.New("hub: unsupported data frame type")

	ErrShuttingDown = errors.New("hub: shutting down")
	ErrRoomFull     = errors.New("hub: room is full")
	ErrTooManyRooms = errors.New("hub: too many rooms")
)

// CloseError is returned by Serve when the hub itself ended the connection on policy
// grounds (slow consumer, malformed frame, log full, shutdown...). A peer that simply
// disconnected yields a nil error.
type CloseError struct {
	Code   int
	Reason string
}

func (e *CloseError) Error() string {
	return fmt.Sprintf("hub: closing connection (%d): %s", e.Code, e.Reason)
}

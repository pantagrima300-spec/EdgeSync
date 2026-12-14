package server

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/coder/websocket"

	"edgesync/server/internal/hub"
)

// wsConn adapts a coder/websocket connection to hub.Conn.
//
// Cancellation caveat that shapes this file: coder/websocket treats a cancelled context
// passed to Read or Write as fatal and DROPS THE TCP CONNECTION without a close frame. The
// hub cancels a peer's context to kick it (shutdown, slow consumer, policy), so passing that
// context straight through would make every kick look like an abrupt disconnect to the
// client instead of delivering the intended close code (1001, 1013, ...). Read therefore
// uses a never-cancelled context and starts the close handshake itself when the hub's
// context ends, using the CloseError the hub attached as the cancellation cause.
type wsConn struct {
	c            *websocket.Conn
	closeTimeout time.Duration

	closeOnce sync.Once
	closeErr  error
}

// Read returns the next binary message. coder's Read allocates a fresh buffer per call
// (io.ReadAll), so the hub may keep the bytes. Text frames are a protocol violation: the
// hub turns hub.ErrUnsupportedData into close code 1003.
func (w *wsConn) Read(ctx context.Context) ([]byte, error) {
	stop := context.AfterFunc(ctx, func() {
		code, reason := closeInfo(ctx)
		_ = w.Close(code, reason) // unblocks the Read below once the peer answers (or we time out)
	})
	defer stop()

	typ, b, err := w.c.Read(context.Background())
	if err != nil {
		return nil, err
	}
	if typ != websocket.MessageBinary {
		return nil, hub.ErrUnsupportedData
	}
	return b, nil
}

func (w *wsConn) Write(ctx context.Context, msg []byte) error {
	return w.c.Write(ctx, websocket.MessageBinary, msg)
}

// Close performs the close handshake exactly once (later calls return the first result),
// bounded by closeTimeout: the library would otherwise wait up to 5 s to write the close
// frame and 5 s for the peer's reply, which multiplied across peers would stall shutdown.
func (w *wsConn) Close(code int, reason string) error {
	w.closeOnce.Do(func() {
		done := make(chan error, 1)
		go func() { done <- w.c.Close(websocket.StatusCode(code), reason) }()
		timer := time.NewTimer(w.closeTimeout)
		defer timer.Stop()
		select {
		case w.closeErr = <-done:
		case <-timer.C:
			_ = w.c.CloseNow() // drops the TCP connection, which unblocks the goroutine above
			<-done
			w.closeErr = context.DeadlineExceeded
		}
	})
	return w.closeErr
}

// closeInfo extracts the close code the hub chose, defaulting to a normal closure.
func closeInfo(ctx context.Context) (int, string) {
	var ce *hub.CloseError
	if errors.As(context.Cause(ctx), &ce) {
		return ce.Code, ce.Reason
	}
	return hub.CloseNormal, ""
}

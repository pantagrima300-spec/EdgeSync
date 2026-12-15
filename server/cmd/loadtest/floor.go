package main

import (
	"context"
	"net"
	"net/http"
	"strings"
	"sync"

	"github.com/coder/websocket"
)

// startFloor runs the simplest possible room broadcaster (no parsing, no log, no limits, one mutex) on a
// loopback port. Running the same scenario against it shows how much latency comes from the generator and the
// WebSocket stack themselves, i.e. the floor below which no relay can measure. It is NOT a relay.
func startFloor() (url string, stop func(), err error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", nil, err
	}
	var mu sync.Mutex
	rooms := map[string]map[*websocket.Conn]chan []byte{}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		room := strings.TrimPrefix(r.URL.Path, "/ws/")
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		c.SetReadLimit(1 << 20)
		out := make(chan []byte, 256)
		mu.Lock()
		if rooms[room] == nil {
			rooms[room] = map[*websocket.Conn]chan []byte{}
		}
		rooms[room][c] = out
		mu.Unlock()
		ctx, cancel := context.WithCancel(r.Context())
		defer func() {
			cancel()
			mu.Lock()
			delete(rooms[room], c)
			mu.Unlock()
			c.CloseNow()
		}()
		go func() { // writer
			for {
				select {
				case <-ctx.Done():
					return
				case m := <-out:
					if c.Write(ctx, websocket.MessageBinary, m) != nil {
						cancel()
						return
					}
				}
			}
		}()
		// A relay sends something on join; do the same so "joined" detection works identically.
		select {
		case out <- []byte{0, 0, 1, 0}:
		default:
		}
		for {
			_, msg, err := c.Read(ctx)
			if err != nil {
				return
			}
			mu.Lock()
			for peer, ch := range rooms[room] {
				if peer == c {
					continue
				}
				select {
				case ch <- msg:
				default: // slow: drop (the floor has no policy)
				}
			}
			mu.Unlock()
		}
	})}
	go srv.Serve(ln)
	return "ws://" + ln.Addr().String(), func() { srv.Close() }, nil
}

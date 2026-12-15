package server

import (
	"bytes"
	"net/http"
	"testing"
)

func postSnapshot(t *testing.T, base, ws, origin string, body []byte) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, base+"/api/workspaces/"+ws+"/snapshot", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "text/plain")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func validBody() []byte {
	b := make([]byte, 16)           // token
	b = append(b, 1, 0x07)          // vector: length 1, one byte
	return append(b, 0xAA, 0xBB, 1) // state
}

func TestSnapshotRouteExistsOnlyWhenCompactionIsEnabled(t *testing.T) {
	st := &stubStore{known: map[string]bool{knownWS: true}}
	_, off := newTestServer(t, func(c *Config) { c.Hub.Store = st })
	if got := postSnapshot(t, off.URL, knownWS, "", validBody()).StatusCode; got != http.StatusNotFound && got != http.StatusMethodNotAllowed {
		t.Fatalf("compaction off: status %d, want 404/405", got)
	}
	_, on := newTestServer(t, func(c *Config) { c.Hub.Store = st; c.Hub.CompactEnabled = true })
	// No barrier was ever issued, so a well-formed upload is a conflict, not an error in the request.
	if got := postSnapshot(t, on.URL, knownWS, "", validBody()).StatusCode; got != http.StatusConflict {
		t.Fatalf("compaction on, no barrier: status %d, want 409", got)
	}
}

func TestSnapshotUploadRefusesBadRequests(t *testing.T) {
	st := &stubStore{known: map[string]bool{knownWS: true}}
	_, ts := newTestServer(t, func(c *Config) {
		c.Hub.Store = st
		c.Hub.CompactEnabled = true
		c.Hub.MaxSnapshotBytes = 1024
		c.AllowedOrigins = []string{"localhost:5173"}
	})

	cases := []struct {
		name   string
		ws     string
		origin string
		body   []byte
		want   int
	}{
		{"not a uuid", "local-workspace", "", validBody(), http.StatusBadRequest},
		{"empty body", knownWS, "", nil, http.StatusBadRequest},
		{"token only", knownWS, "", make([]byte, 16), http.StatusBadRequest},
		{"vector longer than body", knownWS, "", append(make([]byte, 16), 50, 1, 2), http.StatusBadRequest},
		{"zero-length vector", knownWS, "", append(make([]byte, 16), 0, 1, 2), http.StatusBadRequest},
		{"no state after the vector", knownWS, "", append(make([]byte, 16), 1, 7), http.StatusBadRequest},
		{"body over the limit", knownWS, "", make([]byte, 4096), http.StatusRequestEntityTooLarge},
		{"foreign origin", knownWS, "http://evil.example", validBody(), http.StatusForbidden},
	}
	for _, tc := range cases {
		if got := postSnapshot(t, ts.URL, tc.ws, tc.origin, tc.body).StatusCode; got != tc.want {
			t.Errorf("%s: status %d, want %d", tc.name, got, tc.want)
		}
	}

	// An allowed origin passes the policy and is echoed so the browser may read the answer.
	resp := postSnapshot(t, ts.URL, knownWS, "http://localhost:5173", validBody())
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("allowed origin: status %d, want 409 (valid request, no barrier)", resp.StatusCode)
	}
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "http://localhost:5173" {
		t.Fatalf("Access-Control-Allow-Origin = %q", got)
	}
}

func TestSplitSnapshotBody(t *testing.T) {
	token, vector, state, ok := splitSnapshotBody(validBody())
	if !ok || len(token) != 16 || !bytes.Equal(vector, []byte{0x07}) || !bytes.Equal(state, []byte{0xAA, 0xBB, 1}) {
		t.Fatalf("got ok=%v token=%d vector=% x state=% x", ok, len(token), vector, state)
	}
	// A two-byte varuint length (200 bytes of vector).
	b := append(make([]byte, 16), 0xC8, 0x01)
	b = append(b, make([]byte, 200)...)
	b = append(b, 9)
	_, vector, state, ok = splitSnapshotBody(b)
	if !ok || len(vector) != 200 || !bytes.Equal(state, []byte{9}) {
		t.Fatalf("multi-byte length: ok=%v vector=%d state=% x", ok, len(vector), state)
	}
}

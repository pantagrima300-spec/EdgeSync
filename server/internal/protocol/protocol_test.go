package protocol

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"testing"
)

// ---- varint ---------------------------------------------------------------

func TestVarUintRoundTrip(t *testing.T) {
	values := []uint64{0, 1, 127, 128, 300, 16383, 16384, 1<<32 - 1, 1 << 32, 1<<53 - 1, math.MaxUint64}
	for _, v := range values {
		enc := AppendVarUint(nil, v)
		got, n, err := ReadVarUint(enc)
		if err != nil || got != v || n != len(enc) {
			t.Errorf("round trip %d: got %d n=%d err=%v (enc % x)", v, got, n, err, enc)
		}
	}
}

func TestVarUintKnownEncodings(t *testing.T) {
	// Hand-checked: 7 bits per byte, low bits first, high bit = "more".
	cases := map[uint64]string{0: "00", 127: "7f", 128: "8001", 300: "ac02", 5000: "8827"}
	for v, want := range cases {
		if got := hex.EncodeToString(AppendVarUint(nil, v)); got != want {
			t.Errorf("encode %d = %s, want %s", v, got, want)
		}
	}
}

func TestVarUintErrors(t *testing.T) {
	overlong := bytes.Repeat([]byte{0x80}, 11) // continuation bit set on every byte
	overflow10 := append(bytes.Repeat([]byte{0xff}, 9), 0x02)
	cases := []struct {
		name string
		in   []byte
		want error
	}{
		{"empty", nil, ErrTruncated},
		{"continuation then end", []byte{0x80}, ErrTruncated},
		{"overlong", overlong, ErrVarintOverflow},
		{"10th byte too large", overflow10, ErrVarintOverflow},
	}
	for _, c := range cases {
		if _, _, err := ReadVarUint(c.in); !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", c.name, err, c.want)
		}
	}
	// Max uint64 is exactly 10 bytes and must still decode.
	if v, n, err := ReadVarUint(AppendVarUint(nil, math.MaxUint64)); err != nil || v != math.MaxUint64 || n != 10 {
		t.Errorf("max uint64: v=%d n=%d err=%v", v, n, err)
	}
}

// ---- golden vectors produced by the real Yjs / y-protocols (see testdata/gen-vectors.mjs)

type vectorFile struct {
	EmptyUpdateHex      string `json:"emptyUpdateHex"`
	EmptyStateVectorHex string `json:"emptyStateVectorHex"`
	Vectors             []struct {
		Name       string `json:"name"`
		FrameHex   string `json:"frameHex"`
		Type       int    `json:"type"`
		Sync       *int   `json:"sync"`
		PayloadHex string `json:"payloadHex"`
	} `json:"vectors"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vf vectorFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	if len(vf.Vectors) == 0 {
		t.Fatal("no vectors loaded")
	}
	return vf
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex %q: %v", s, err)
	}
	return b
}

func TestGoldenVectorsFromRealYjs(t *testing.T) {
	vf := loadVectors(t)
	for _, v := range vf.Vectors {
		t.Run(v.Name, func(t *testing.T) {
			wire := mustHex(t, v.FrameHex)
			f, err := Parse(wire)
			if err != nil {
				t.Fatalf("Parse: %v", err)
			}
			if int(f.Type) != v.Type {
				t.Errorf("type = %d, want %d", f.Type, v.Type)
			}
			if v.Sync != nil && int(f.Sync) != *v.Sync {
				t.Errorf("sync = %d, want %d", f.Sync, *v.Sync)
			}
			if want := mustHex(t, v.PayloadHex); !bytes.Equal(f.Payload, want) {
				t.Errorf("payload mismatch (%d bytes vs %d)", len(f.Payload), len(want))
			}
			// Our encoder must reproduce Yjs's bytes exactly: the relay will forward and
			// synthesize frames that real clients must accept.
			if got := f.Encode(); !bytes.Equal(got, wire) {
				t.Errorf("Encode differs from Yjs bytes:\n got % x\nwant % x", head(got), head(wire))
			}
		})
	}
}

func head(b []byte) []byte {
	if len(b) > 24 {
		return b[:24]
	}
	return b
}

func TestEmptyConstantsMatchYjs(t *testing.T) {
	vf := loadVectors(t)
	if got := hex.EncodeToString(EmptyUpdate); got != vf.EmptyUpdateHex {
		t.Errorf("EmptyUpdate = %s, Yjs says %s", got, vf.EmptyUpdateHex)
	}
	if got := hex.EncodeToString(EmptyStateVector); got != vf.EmptyStateVectorHex {
		t.Errorf("EmptyStateVector = %s, Yjs says %s", got, vf.EmptyStateVectorHex)
	}
}

// ---- rejection of malformed frames -------------------------------------------

func TestParseErrors(t *testing.T) {
	cases := []struct {
		name string
		in   []byte
		want error
	}{
		{"empty", nil, ErrEmpty},
		{"unknown type", []byte{0x09}, ErrUnknownType},
		{"multi-byte type rejected", []byte{0x80, 0x00}, ErrUnknownType},
		{"sync without subtype", []byte{0x00}, ErrTruncated},
		{"unknown sync subtype", []byte{0x00, 0x05, 0x00}, ErrUnknownSyncType},
		{"sync missing length", []byte{0x00, 0x02}, ErrTruncated},
		{"length longer than data", []byte{0x00, 0x02, 0x05, 0x01, 0x02}, ErrTruncated},
		{"length shorter than data", []byte{0x00, 0x02, 0x01, 0xaa, 0xbb}, ErrTrailingData},
		{"huge declared length, no data", append([]byte{0x00, 0x02}, AppendVarUint(nil, math.MaxUint64)...), ErrTruncated},
		{"awareness truncated", []byte{0x01, 0x03, 0x01}, ErrTruncated},
		{"awareness trailing", []byte{0x01, 0x00, 0xff}, ErrTrailingData},
		{"query with body", []byte{0x03, 0x00}, ErrTrailingData},
		{"bad varint length", []byte{0x01, 0x80}, ErrTruncated},
	}
	for _, c := range cases {
		if _, err := Parse(c.in); !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", c.name, err, c.want)
		}
	}
}

func TestAuthFramesAreAcceptedAndOpaque(t *testing.T) {
	f, err := Parse([]byte{0x02, 0x00, 0x03, 'n', 'o', 'p'})
	if err != nil || f.Type != TypeAuth {
		t.Fatalf("auth frame: %+v err=%v", f, err)
	}
}

func TestParseDoesNotCopy(t *testing.T) {
	wire := NewSync(SyncUpdate, []byte{1, 2, 3}).Encode()
	f, err := Parse(wire)
	if err != nil {
		t.Fatal(err)
	}
	wire[len(wire)-1] = 99 // payload aliases the input
	if f.Payload[2] != 99 {
		t.Error("expected Payload to alias the input buffer; documented behaviour changed")
	}
}

func TestEncodeParseRoundTrip(t *testing.T) {
	frames := []Frame{
		NewSync(SyncStep1, EmptyStateVector),
		NewSync(SyncStep2, EmptyUpdate),
		NewSync(SyncUpdate, bytes.Repeat([]byte{7}, 70000)), // 3-byte length prefix
		NewSync(SyncUpdate, nil),
		NewAwareness([]byte{1, 2, 3}),
		{Type: TypeQueryAwareness},
	}
	for _, f := range frames {
		got, err := Parse(f.Encode())
		if err != nil {
			t.Fatalf("%+v: %v", f.Type, err)
		}
		if got.Type != f.Type || got.Sync != f.Sync || !bytes.Equal(got.Payload, f.Payload) {
			t.Errorf("round trip changed frame: type=%d sync=%d", f.Type, f.Sync)
		}
	}
}

// ---- fuzzing -----------------------------------------------------------------

// FuzzParse feeds arbitrary bytes to Parse. Properties: it never panics, the payload is
// always inside the input, and anything it accepts re-encodes to a frame that parses to
// the same thing.
func FuzzParse(f *testing.F) {
	vf := loadVectorsForFuzz()
	for _, v := range vf {
		f.Add(v)
	}
	f.Add([]byte{})
	f.Add([]byte{0x00, 0x02, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01})
	f.Add([]byte{0x01, 0x80, 0x80, 0x80})

	f.Fuzz(func(t *testing.T, in []byte) {
		frame, err := Parse(in)
		if err != nil {
			return
		}
		if len(frame.Payload) > len(in) {
			t.Fatalf("payload (%d) longer than input (%d)", len(frame.Payload), len(in))
		}
		again, err := Parse(frame.Encode())
		if err != nil {
			t.Fatalf("re-parse of Encode() failed: %v", err)
		}
		if again.Type != frame.Type || again.Sync != frame.Sync || !bytes.Equal(again.Payload, frame.Payload) {
			t.Fatalf("round trip mismatch")
		}
	})
}

func loadVectorsForFuzz() [][]byte {
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		return nil
	}
	var vf vectorFile
	if json.Unmarshal(raw, &vf) != nil {
		return nil
	}
	var out [][]byte
	for _, v := range vf.Vectors {
		if b, err := hex.DecodeString(v.FrameHex); err == nil {
			out = append(out, b)
		}
	}
	return out
}

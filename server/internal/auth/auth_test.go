package auth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

var secret = []byte("test-secret-test-secret-0123456789")

// clock is a settable time source.
type clock struct{ t atomic.Int64 }

func newClock() *clock {
	c := &clock{}
	c.t.Store(time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC).UnixNano())
	return c
}
func (c *clock) Now() time.Time          { return time.Unix(0, c.t.Load()).UTC() }
func (c *clock) Advance(d time.Duration) { c.t.Add(int64(d)) }

func claims(c *clock, mut func(jwt.MapClaims)) jwt.MapClaims {
	m := jwt.MapClaims{
		"sub": "11111111-1111-4111-8111-111111111111",
		"aud": "authenticated",
		"exp": c.Now().Add(time.Hour).Unix(),
	}
	if mut != nil {
		mut(m)
	}
	return m
}

func signHS(t *testing.T, key []byte, m jwt.MapClaims) string {
	t.Helper()
	s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, m).SignedString(key)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func mustVerifier(t *testing.T, cfg Config) *Verifier {
	t.Helper()
	v, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func verify(v *Verifier, tok string) error {
	_, err := v.Verify(context.Background(), tok)
	return err
}

func TestAValidSharedSecretTokenYieldsItsSubjectAndExpiry(t *testing.T) {
	c := newClock()
	v := mustVerifier(t, Config{Secret: secret, Now: c.Now})
	got, err := v.Verify(context.Background(), signHS(t, secret, claims(c, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if got.Subject != "11111111-1111-4111-8111-111111111111" || !got.Expires.Equal(c.Now().Add(time.Hour).Truncate(time.Second)) {
		t.Fatalf("claims = %+v", got)
	}
}

func TestTokensThatMustBeRefused(t *testing.T) {
	c := newClock()
	v := mustVerifier(t, Config{Secret: secret, Issuer: "https://proj.supabase.co/auth/v1", Now: c.Now})
	iss := func(m jwt.MapClaims) { m["iss"] = "https://proj.supabase.co/auth/v1" }
	good := signHS(t, secret, claims(c, iss))
	if err := verify(v, good); err != nil {
		t.Fatalf("control token refused: %v", err)
	}

	none, _ := jwt.NewWithClaims(jwt.SigningMethodNone, claims(c, iss)).SignedString(jwt.UnsafeAllowNoneSignatureType)
	parts := strings.Split(good, ".")
	tampered := parts[0] + "." + parts[1] + "." + strings.Repeat("A", len(parts[2]))

	cases := map[string]string{
		"empty":          "",
		"garbage":        "not.a.jwt",
		"alg none":       none,
		"bad signature":  tampered,
		"wrong secret":   signHS(t, []byte("another-secret-another-secret-123"), claims(c, iss)),
		"expired":        signHS(t, secret, claims(c, func(m jwt.MapClaims) { iss(m); m["exp"] = c.Now().Add(-time.Minute).Unix() })),
		"no exp":         signHS(t, secret, claims(c, func(m jwt.MapClaims) { iss(m); delete(m, "exp") })),
		"wrong audience": signHS(t, secret, claims(c, func(m jwt.MapClaims) { iss(m); m["aud"] = "anon" })),
		"no audience":    signHS(t, secret, claims(c, func(m jwt.MapClaims) { iss(m); delete(m, "aud") })),
		"wrong issuer":   signHS(t, secret, claims(c, func(m jwt.MapClaims) { m["iss"] = "https://evil.example" })),
		"no issuer":      signHS(t, secret, claims(c, nil)),
		"no subject":     signHS(t, secret, claims(c, func(m jwt.MapClaims) { iss(m); delete(m, "sub") })),
		"oversize":       good + strings.Repeat("a", 9<<10),
		"HS512 not on the list": func() string {
			s, _ := jwt.NewWithClaims(jwt.SigningMethodHS512, claims(c, iss)).SignedString(secret)
			return s
		}(),
	}
	for name, tok := range cases {
		if err := verify(v, tok); !errors.Is(err, ErrInvalidToken) {
			t.Errorf("%s: err = %v, want ErrInvalidToken", name, err)
		}
	}
}

func TestLeewayAcceptsSmallClockSkewOnly(t *testing.T) {
	c := newClock()
	v := mustVerifier(t, Config{Secret: secret, Now: c.Now, Leeway: 5 * time.Second})
	recent := signHS(t, secret, claims(c, func(m jwt.MapClaims) { m["exp"] = c.Now().Add(-3 * time.Second).Unix() }))
	old := signHS(t, secret, claims(c, func(m jwt.MapClaims) { m["exp"] = c.Now().Add(-10 * time.Second).Unix() }))
	if err := verify(v, recent); err != nil {
		t.Fatalf("3 s past exp with 5 s leeway: %v", err)
	}
	if err := verify(v, old); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("10 s past exp: %v", err)
	}
}

func TestConfigurationIsValidated(t *testing.T) {
	for name, cfg := range map[string]Config{
		"nothing configured":     {},
		"secret too short":       {Secret: []byte("short")},
		"http jwks off loopback": {JWKSURL: "http://keys.example.com/jwks"},
		"not a url":              {JWKSURL: "::::"},
	} {
		if _, err := New(cfg); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := New(Config{JWKSURL: "http://127.0.0.1:1/jwks"}); err != nil {
		t.Fatalf("loopback http JWKS must be allowed for tests: %v", err)
	}
}

func TestErrorsNeverContainTheSecret(t *testing.T) {
	c := newClock()
	v := mustVerifier(t, Config{Secret: secret, Now: c.Now})
	for _, tok := range []string{"x", signHS(t, []byte("other-other-other-other-other"), claims(c, nil))} {
		if err := verify(v, tok); err == nil || strings.Contains(err.Error(), string(secret)) {
			t.Fatalf("err = %v", err)
		}
	}
}

// ---- asymmetric keys (JWKS) ----

type jwksServer struct {
	*httptest.Server
	mu    sync.Mutex
	keys  []map[string]string
	down  bool
	fetch atomic.Int32
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func rsaJWK(kid string, k *rsa.PublicKey) map[string]string {
	return map[string]string{"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256",
		"n": b64(k.N.Bytes()), "e": b64(big.NewInt(int64(k.E)).Bytes())}
}
func ecJWK(kid string, k *ecdsa.PublicKey) map[string]string {
	return map[string]string{"kty": "EC", "kid": kid, "use": "sig", "alg": "ES256", "crv": "P-256",
		"x": b64(k.X.FillBytes(make([]byte, 32))), "y": b64(k.Y.FillBytes(make([]byte, 32)))}
}

func newJWKS(t *testing.T, keys ...map[string]string) *jwksServer {
	t.Helper()
	s := &jwksServer{keys: keys}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.fetch.Add(1)
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.down {
			http.Error(w, "down", http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": s.keys})
	}))
	t.Cleanup(s.Close)
	return s
}
func (s *jwksServer) set(f func(*jwksServer)) { s.mu.Lock(); defer s.mu.Unlock(); f(s) }

func signWith(t *testing.T, m jwt.SigningMethod, kid string, key any, cl jwt.MapClaims) string {
	t.Helper()
	tok := jwt.NewWithClaims(m, cl)
	tok.Header["kid"] = kid
	s, err := tok.SignedString(key)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestRS256AndES256TokensVerifyThroughTheJWKS(t *testing.T) {
	rk, _ := rsa.GenerateKey(rand.Reader, 2048)
	ek, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	srv := newJWKS(t, rsaJWK("rsa-1", &rk.PublicKey), ecJWK("ec-1", &ek.PublicKey))
	c := newClock()
	v := mustVerifier(t, Config{JWKSURL: srv.URL, Now: c.Now})

	if err := verify(v, signWith(t, jwt.SigningMethodRS256, "rsa-1", rk, claims(c, nil))); err != nil {
		t.Fatalf("RS256: %v", err)
	}
	if err := verify(v, signWith(t, jwt.SigningMethodES256, "ec-1", ek, claims(c, nil))); err != nil {
		t.Fatalf("ES256: %v", err)
	}
	// A key of one type never verifies the other algorithm, even with a valid signature for its own type.
	if err := verify(v, signWith(t, jwt.SigningMethodES256, "rsa-1", ek, claims(c, nil))); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("ES256 token naming an RSA key: %v", err)
	}
	if err := verify(v, signWith(t, jwt.SigningMethodRS256, "ec-1", rk, claims(c, nil))); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("RS256 token naming an EC key: %v", err)
	}
	// Signed by a different key under a known kid.
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	if err := verify(v, signWith(t, jwt.SigningMethodRS256, "rsa-1", other, claims(c, nil))); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("wrong key: %v", err)
	}
	// HS256 is not accepted when only a JWKS is configured.
	if err := verify(v, signHS(t, secret, claims(c, nil))); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("HS256 without a secret configured: %v", err)
	}
}

func TestHS256KeyConfusionWithThePublicKeyIsRefused(t *testing.T) {
	rk, _ := rsa.GenerateKey(rand.Reader, 2048)
	der, _ := x509.MarshalPKIXPublicKey(&rk.PublicKey)
	pemKey := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	srv := newJWKS(t, rsaJWK("rsa-1", &rk.PublicKey))
	c := newClock()
	// The classic attack: sign HS256 using the PUBLIC key as the HMAC secret and hope the verifier uses it.
	forged := signHS(t, pemKey, claims(c, nil))

	for name, cfg := range map[string]Config{
		"JWKS only":       {JWKSURL: srv.URL, Now: c.Now},
		"secret and JWKS": {Secret: secret, JWKSURL: srv.URL, Now: c.Now},
		"secret only":     {Secret: secret, Now: c.Now},
	} {
		if err := verify(mustVerifier(t, cfg), forged); !errors.Is(err, ErrInvalidToken) {
			t.Errorf("%s: forged token accepted or wrong error: %v", name, err)
		}
	}
	// With both configured, genuine tokens of both kinds work.
	v := mustVerifier(t, Config{Secret: secret, JWKSURL: srv.URL, Now: c.Now})
	if err := verify(v, signHS(t, secret, claims(c, nil))); err != nil {
		t.Fatalf("HS256: %v", err)
	}
	if err := verify(v, signWith(t, jwt.SigningMethodRS256, "rsa-1", rk, claims(c, nil))); err != nil {
		t.Fatalf("RS256: %v", err)
	}
}

func TestUnknownKeyIDsAreRateLimitedAndRotationIsPickedUp(t *testing.T) {
	k1, _ := rsa.GenerateKey(rand.Reader, 2048)
	k2, _ := rsa.GenerateKey(rand.Reader, 2048)
	srv := newJWKS(t, rsaJWK("k1", &k1.PublicKey))
	c := newClock()
	v := mustVerifier(t, Config{JWKSURL: srv.URL, Now: c.Now, KeyRefreshMin: 30 * time.Second, KeyTTL: time.Hour})

	if err := verify(v, signWith(t, jwt.SigningMethodRS256, "k1", k1, claims(c, nil))); err != nil {
		t.Fatal(err)
	}
	base := srv.fetch.Load()
	// A flood of tokens with an invented kid must not become a flood of fetches.
	for i := 0; i < 50; i++ {
		_ = verify(v, signWith(t, jwt.SigningMethodRS256, "invented", k1, claims(c, nil)))
	}
	if n := srv.fetch.Load() - base; n > 1 {
		t.Fatalf("%d JWKS fetches for 50 unknown-kid tokens inside the refresh gap, want at most 1", n)
	}

	// The identity provider rotates: k2 appears. After the gap the relay finds it by itself.
	srv.set(func(s *jwksServer) {
		s.keys = []map[string]string{rsaJWK("k1", &k1.PublicKey), rsaJWK("k2", &k2.PublicKey)}
	})
	tok := signWith(t, jwt.SigningMethodRS256, "k2", k2, claims(c, nil))
	c.Advance(31 * time.Second)
	if err := verify(v, tok); err != nil {
		t.Fatalf("rotated key not picked up: %v", err)
	}
}

func TestAnUnreachableJWKSIsReportedDistinctlyAndLastGoodKeysKeepWorking(t *testing.T) {
	k1, _ := rsa.GenerateKey(rand.Reader, 2048)
	srv := newJWKS(t, rsaJWK("k1", &k1.PublicKey))
	srv.set(func(s *jwksServer) { s.down = true })
	c := newClock()
	v := mustVerifier(t, Config{JWKSURL: srv.URL, Now: c.Now, KeyRefreshMin: time.Second, KeyTTL: time.Minute})
	tok := signWith(t, jwt.SigningMethodRS256, "k1", k1, claims(c, nil))

	if err := verify(v, tok); !errors.Is(err, ErrKeysUnavailable) {
		t.Fatalf("keys never loaded: %v, want ErrKeysUnavailable (not 'invalid token')", err)
	}
	srv.set(func(s *jwksServer) { s.down = false })
	c.Advance(2 * time.Second)
	if err := verify(v, tok); err != nil {
		t.Fatal(err)
	}
	// Outage after a successful load: stale keys are still used rather than locking everyone out.
	srv.set(func(s *jwksServer) { s.down = true })
	c.Advance(10 * time.Minute)
	if err := verify(v, signWith(t, jwt.SigningMethodRS256, "k1", k1, claims(c, nil))); err != nil {
		t.Fatalf("outage after load: %v", err)
	}
}

func TestConfiguredAudienceIsRequiredExactly(t *testing.T) {
	c := newClock()
	v := mustVerifier(t, Config{Secret: secret, Audience: "edgesync-web", Now: c.Now})
	with := func(aud any) string {
		return signHS(t, secret, claims(c, func(m jwt.MapClaims) {
			if aud == nil {
				delete(m, "aud")
			} else {
				m["aud"] = aud
			}
		}))
	}
	if err := verify(v, with("edgesync-web")); err != nil {
		t.Fatalf("token for the configured audience refused: %v", err)
	}
	// Once an audience is configured, the Supabase default must no longer be accepted, and a token meant for
	// another application at the same issuer must not work here.
	for name, tok := range map[string]string{
		"supabase default":  with("authenticated"),
		"another client id": with("some-other-app"),
		"prefix of ours":    with("edgesync"),
		"no audience":       with(nil),
	} {
		if err := verify(v, tok); !errors.Is(err, ErrInvalidToken) {
			t.Errorf("%s: err = %v, want ErrInvalidToken", name, err)
		}
	}
}

func TestSubjectsThatAreNotUUIDsBecomeStableIssuerScopedUUIDs(t *testing.T) {
	const iss = "http://localhost:5556/dex"
	const opaque = "CiQwOGE4Njg0Yi1kYjg4LTRiNzMtOTBhOS0zY2QxNjYxZjU0NjYSBWxvY2Fs" // what Dex sends as `sub`

	got := canonicalSubject(iss, opaque)
	// Expected value computed independently (node:crypto SHA-1 over namespace|issuer|0|sub, version 5).
	if want := "98f073bf-2d51-52a5-b1bd-16d188ea7ee3"; got != want {
		t.Fatalf("canonicalSubject = %s, want %s", got, want)
	}
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(got) {
		t.Fatalf("%q is not a lowercase UUIDv5", got)
	}
	if canonicalSubject(iss, opaque) != got {
		t.Error("not deterministic: a person would lose their workspaces between logins")
	}
	if canonicalSubject("https://other.example/dex", opaque) == got {
		t.Error("two issuers produced the same user for the same subject")
	}
	if canonicalSubject(iss, opaque+"x") == got {
		t.Error("two subjects produced the same user")
	}
	// NUL separates issuer from subject, so shifting a character between them changes the result.
	if canonicalSubject("ab", "c") == canonicalSubject("a", "bc") {
		t.Error("issuer/subject boundary is ambiguous")
	}
}

func TestUUIDSubjectsPassThroughUnchanged(t *testing.T) {
	for _, s := range []string{
		"11111111-1111-4111-8111-111111111111",
		"AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE", // case is the database's business, not ours
	} {
		if got := canonicalSubject("https://proj.supabase.co/auth/v1", s); got != s {
			t.Errorf("canonicalSubject(%q) = %q, want it unchanged", s, got)
		}
	}
}

func TestVerifyReturnsTheMappedSubject(t *testing.T) {
	c := newClock()
	const iss = "https://idp.example/dex"
	v := mustVerifier(t, Config{Secret: secret, Audience: "edgesync-web", Issuer: iss, Now: c.Now})
	tok := signHS(t, secret, claims(c, func(m jwt.MapClaims) { m["iss"] = iss; m["aud"] = "edgesync-web"; m["sub"] = "opaque-subject" }))
	got, err := v.Verify(context.Background(), tok)
	if err != nil {
		t.Fatal(err)
	}
	if got.Subject != canonicalSubject(iss, "opaque-subject") || got.Subject == "opaque-subject" {
		t.Fatalf("Subject = %q", got.Subject)
	}
}

func TestMappedSubjectsAreAlwaysWellFormedUUIDv5(t *testing.T) {
	shape := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	for i := 0; i < 300; i++ {
		s := canonicalSubject("https://idp.example", fmt.Sprintf("subject-%d", i))
		if !shape.MatchString(s) {
			t.Fatalf("subject-%d -> %q is not a UUIDv5 (version or variant bits wrong; Postgres and the relay's id check need this shape)", i, s)
		}
	}
}

package auth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// keySet is a cached JWKS. Lookups never fetch more often than KeyRefreshMin, so a stream of tokens
// with made-up `kid`s cannot turn the relay into a request generator against the identity provider.
type keySet struct {
	url     string
	ttl     time.Duration
	minGap  time.Duration
	now     func() time.Time
	client  *http.Client
	mu      sync.Mutex
	keys    map[string]any // kid -> *rsa.PublicKey | *ecdsa.PublicKey
	fetched time.Time      // last fetch attempt (successful or not)
	loaded  time.Time      // last successful fetch
}

func newKeySet(cfg Config) (*keySet, error) {
	u, err := url.Parse(cfg.JWKSURL)
	if err != nil || u.Host == "" {
		return nil, errors.New("auth: JWKS URL is not a valid URL")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopbackHost(u.Hostname())) {
		return nil, errors.New("auth: JWKS URL must be https (http is allowed only for localhost)")
	}
	ttl, gap := cfg.KeyTTL, cfg.KeyRefreshMin
	if ttl <= 0 {
		ttl = 10 * time.Minute
	}
	if gap <= 0 {
		gap = 30 * time.Second
	}
	return &keySet{
		url: cfg.JWKSURL, ttl: ttl, minGap: gap, now: cfg.Now,
		client: &http.Client{Timeout: 5 * time.Second},
		keys:   map[string]any{},
	}, nil
}

func isLoopbackHost(h string) bool {
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// lookup returns the key for kid, refreshing the set when it is stale or the kid is unknown (rate
// limited). The key's type must match alg: an RSA key never verifies ES256 and vice versa.
func (k *keySet) lookup(ctx context.Context, kid, alg string) (any, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	now := k.now()
	key, known := k.keys[kid]
	stale := k.loaded.IsZero() || now.Sub(k.loaded) > k.ttl
	if (!known || stale) && (k.fetched.IsZero() || now.Sub(k.fetched) >= k.minGap) {
		k.fetched = now
		fresh, err := k.fetch(ctx)
		if err != nil {
			if k.loaded.IsZero() {
				return nil, ErrKeysUnavailable
			}
			// Keep serving from the last good set; a missing kid is then simply invalid.
		} else {
			k.keys, k.loaded = fresh, now
			key, known = k.keys[kid]
		}
	}
	if !known {
		if k.loaded.IsZero() {
			return nil, ErrKeysUnavailable
		}
		return nil, errors.New("unknown key id")
	}
	switch key.(type) {
	case *rsa.PublicKey:
		if alg != "RS256" {
			return nil, errors.New("key type does not match algorithm")
		}
	case *ecdsa.PublicKey:
		if alg != "ES256" {
			return nil, errors.New("key type does not match algorithm")
		}
	}
	return key, nil
}

type jwk struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	N   string `json:"n"`
	E   string `json:"e"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

func (k *keySet) fetch(ctx context.Context) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, k.url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := k.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("jwks: status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	var doc struct {
		Keys []jwk `json:"keys"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("jwks: %w", err)
	}
	out := make(map[string]any, len(doc.Keys))
	for _, j := range doc.Keys {
		if j.Kid == "" || (j.Use != "" && j.Use != "sig") {
			continue
		}
		switch j.Kty {
		case "RSA":
			n, e, ok := b64Int(j.N), b64Int(j.E), true
			if n == nil || e == nil || !e.IsInt64() || e.Int64() < 3 || n.BitLen() < 2048 {
				ok = false
			}
			if ok {
				out[j.Kid] = &rsa.PublicKey{N: n, E: int(e.Int64())}
			}
		case "EC":
			if j.Crv != "P-256" {
				continue
			}
			x, y := b64Int(j.X), b64Int(j.Y)
			if x == nil || y == nil || !elliptic.P256().IsOnCurve(x, y) {
				continue
			}
			out[j.Kid] = &ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}
		}
	}
	if len(out) == 0 {
		return nil, errors.New("jwks: no usable keys")
	}
	return out, nil
}

func b64Int(s string) *big.Int {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(b) == 0 {
		return nil
	}
	return new(big.Int).SetBytes(b)
}

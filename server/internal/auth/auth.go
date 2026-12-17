// Package auth verifies Supabase-style access tokens (JWTs) and nothing else: it does not know about
// workspaces, roles or HTTP. The server asks "who is this?"; membership is decided elsewhere.
//
// Rules that matter (each has a test):
//   - The accepted algorithms are an allow-list chosen by the OPERATOR's configuration, never by the
//     token. HS256 is accepted only when a shared secret is configured and then verifies ONLY with that
//     secret; RS256/ES256 only when a JWKS URL is configured and then verify ONLY with a key of the
//     matching type from that set. This closes "alg: none" and the HS-vs-RS key-confusion attack.
//   - exp is required, aud must be "authenticated", iss must match when configured, sub must be present.
//   - Secrets never appear in errors or logs. Callers get a small set of sentinel errors.
package auth

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// Audience is what Supabase puts in `aud` for a signed-in user, and the default when Config.Audience is empty.
// A standard OIDC provider (Dex, Keycloak) sets `aud` to the client id instead: configure it explicitly.
const Audience = "authenticated"

var (
	// ErrInvalidToken covers every reason a token is not acceptable (malformed, bad signature,
	// expired, wrong audience or issuer, unsupported algorithm). The reason is deliberately not
	// exposed to the caller: it helps an attacker more than a legitimate client.
	ErrInvalidToken = errors.New("auth: invalid token")
	// ErrKeysUnavailable means a token could not be checked because the JWKS could not be fetched.
	ErrKeysUnavailable = errors.New("auth: signing keys unavailable")
)

// Config selects what the Verifier accepts. At least one of Secret and JWKSURL is required.
type Config struct {
	// Secret is the HS256 shared secret (Supabase "JWT secret"). Never logged.
	Secret []byte
	// JWKSURL serves the public keys for RS256/ES256 tokens. https, or http on a loopback host (tests).
	JWKSURL string
	// Audience is the required `aud` value. Empty means "authenticated" (Supabase). It is never optional:
	// a token for another application at the same issuer must not be accepted.
	Audience string
	// Issuer, when non-empty, must equal the token's `iss`.
	Issuer string
	// Leeway tolerates small clock differences between the issuer and this relay. Default 5 s.
	Leeway time.Duration
	// Now is replaceable in tests.
	Now func() time.Time
	// KeyRefreshMin bounds how often an unknown `kid` may trigger a JWKS fetch. Default 30 s.
	KeyRefreshMin time.Duration
	// KeyTTL is how long a fetched key set is trusted without a refresh. Default 10 min.
	KeyTTL time.Duration
}

// Claims is what the server needs from a verified token.
type Claims struct {
	Subject string    // the user id (auth.users.id)
	Expires time.Time // when the token stops being valid

	// Email is the token's email claim, lower-cased and trimmed, and only when the issuer says it is
	// VERIFIED (top-level email_verified or user_metadata.email_verified is true). Otherwise it is
	// empty: an unverified address must never grant access.
	Email string
}

// tokenClaims adds the optional email claims to the registered ones. Types are loose on purpose: a
// provider sending email_verified as a string must not make the whole token unreadable.
type tokenClaims struct {
	jwt.RegisteredClaims
	Email         string         `json:"email"`
	EmailVerified any            `json:"email_verified"`
	UserMetadata  map[string]any `json:"user_metadata"`
}

func isTrue(v any) bool { b, ok := v.(bool); return ok && b }

func (c *tokenClaims) verifiedEmail() string {
	if c.Email == "" || !(isTrue(c.EmailVerified) || isTrue(c.UserMetadata["email_verified"])) {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(c.Email))
}

// Verifier checks tokens. It is safe for concurrent use.
type Verifier struct {
	cfg    Config
	parser *jwt.Parser
	keys   *keySet // nil when no JWKS is configured
}

// New validates cfg and builds a Verifier.
func New(cfg Config) (*Verifier, error) {
	if len(cfg.Secret) == 0 && cfg.JWKSURL == "" {
		return nil, errors.New("auth: configure a JWT secret or a JWKS URL")
	}
	if len(cfg.Secret) > 0 && len(cfg.Secret) < 16 {
		return nil, errors.New("auth: JWT secret is too short to be safe (need at least 16 bytes)")
	}
	if cfg.Audience == "" {
		cfg.Audience = Audience
	}
	if cfg.Leeway <= 0 {
		cfg.Leeway = 5 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	var methods []string
	if len(cfg.Secret) > 0 {
		methods = append(methods, "HS256")
	}
	v := &Verifier{cfg: cfg}
	if cfg.JWKSURL != "" {
		ks, err := newKeySet(cfg)
		if err != nil {
			return nil, err
		}
		v.keys = ks
		methods = append(methods, "RS256", "ES256")
	}
	opts := []jwt.ParserOption{
		jwt.WithValidMethods(methods),
		jwt.WithAudience(cfg.Audience),
		jwt.WithExpirationRequired(),
		jwt.WithLeeway(cfg.Leeway),
		jwt.WithTimeFunc(cfg.Now),
	}
	if cfg.Issuer != "" {
		opts = append(opts, jwt.WithIssuer(cfg.Issuer))
	}
	v.parser = jwt.NewParser(opts...)
	return v, nil
}

// Verify checks token and returns who it belongs to. ctx bounds a JWKS fetch, if one is needed.
func (v *Verifier) Verify(ctx context.Context, token string) (Claims, error) {
	token = strings.TrimSpace(token)
	if token == "" || len(token) > 8<<10 {
		return Claims{}, ErrInvalidToken
	}
	var keyErr error
	parsed, err := v.parser.ParseWithClaims(token, &tokenClaims{}, func(t *jwt.Token) (any, error) {
		switch t.Method.Alg() {
		case "HS256":
			if len(v.cfg.Secret) == 0 {
				return nil, errors.New("hs256 not configured")
			}
			return v.cfg.Secret, nil // ONLY the secret: never a public key
		case "RS256", "ES256":
			if v.keys == nil {
				return nil, errors.New("asymmetric keys not configured")
			}
			kid, _ := t.Header["kid"].(string)
			key, err := v.keys.lookup(ctx, kid, t.Method.Alg())
			if err != nil {
				keyErr = err
				return nil, err
			}
			return key, nil
		default:
			return nil, fmt.Errorf("algorithm %q not accepted", t.Method.Alg())
		}
	})
	if err != nil {
		if errors.Is(keyErr, ErrKeysUnavailable) {
			return Claims{}, ErrKeysUnavailable
		}
		return Claims{}, ErrInvalidToken
	}
	rc, ok := parsed.Claims.(*tokenClaims)
	if !ok || !parsed.Valid || rc.Subject == "" || rc.ExpiresAt == nil {
		return Claims{}, ErrInvalidToken
	}
	return Claims{Subject: canonicalSubject(rc.Issuer, rc.Subject), Expires: rc.ExpiresAt.Time, Email: rc.verifiedEmail()}, nil
}

// subjectNamespace is the fixed UUIDv5 namespace for identities from issuers whose subjects are not UUIDs.
// Never change it: every stored user id derived from such a subject would change with it.
var subjectNamespace = [16]byte{0x6f, 0x1e, 0x3a, 0x52, 0x8c, 0x47, 0x4d, 0x2b, 0x9a, 0x5e, 0x0b, 0x7c, 0x1d, 0x9e, 0x4f, 0x10}

var uuidShape = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// canonicalSubject turns a token subject into the UUID the database uses as a user id.
//
// Supabase subjects already are UUIDs and pass through untouched. A standard OpenID Connect provider (Dex,
// Keycloak, ...) uses an opaque string, so it is mapped to a UUIDv5 over "issuer NUL subject". The issuer is
// part of the name so that two providers can never produce the same user, and the mapping is deterministic so
// a person keeps their workspaces across logins and relay restarts.
func canonicalSubject(issuer, sub string) string {
	if uuidShape.MatchString(sub) {
		return sub
	}
	h := sha1.New()
	h.Write(subjectNamespace[:])
	h.Write([]byte(issuer))
	h.Write([]byte{0})
	h.Write([]byte(sub))
	sum := h.Sum(nil)[:16]
	sum[6] = sum[6]&0x0f | 0x50 // version 5
	sum[8] = sum[8]&0x3f | 0x80 // RFC 4122 variant
	s := hex.EncodeToString(sum)
	return s[0:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:32]
}

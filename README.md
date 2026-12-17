# EdgeSync

An offline-first collaborative workspace (a Kanban board and shared notes) built as a learning project.
Everything you type is saved on your device first; a Go relay then shares changes with other people.

```
 browser (React + Yjs + IndexedDB)  <-- WebSocket -->  Go relay  <-->  Postgres
        |   works offline, edits merge as CRDTs          |            (update log + snapshots)
        +-- sign-in via Supabase Auth  ------ JWT ------>+ checks the token, the role, then relays
```

- **Local-first.** The document is a Yjs CRDT stored in IndexedDB. The app works with no network; changes merge when a connection returns. See `CRDT_DESIGN.md`.
- **Relay.** A Go WebSocket hub with one goroutine-per-room actor. It relays Yjs messages without interpreting them, stores them in Postgres, and compacts the log with client-supplied snapshots. See `docs/protocol.md`.
- **Auth.** Supabase-issued JWTs, checked by the relay before a WebSocket opens. Roles: owner, editor, viewer. See `docs/auth.md`.
- **Architecture, decisions and status:** `ARCHITECTURE.md`.

## Status (read this before relying on it)

Built milestone by milestone; each is tested as described below. **Not verified:** sign-in against a real Supabase
project (tests use locally signed tokens and a fake provider), Docker itself (containers were built and run with
Podman, with Docker Compose v5.8.1 as the compose provider), load beyond one laptop (see `loadtest/README.md` for what was measured and how far it can be trusted), and behaviour behind HTTPS.

## Quickstart 1: local only (no accounts, no Docker)

Needs Node 24 and, for the relay, Go 1.27.

```powershell
cd client
npm install
npm run dev          # http://localhost:5173, works offline; data stays in this browser
```

The header has a **Theme** menu: Match system, Light, Dark or Neon. The choice is stored on this device only. Every
text and background colour pair is checked for WCAG AA contrast by `client/src/theme.contrast.test.ts`.


Production builds are installable and open offline (service worker, manifest, update banner): see [docs/pwa.md](docs/pwa.md).

Putting it on a public HTTPS address: see [docs/deployment.md](docs/deployment.md) (`compose.prod.yaml` adds a Caddy TLS front door).

A Windows desktop build (Tauri) is described in [docs/desktop.md](docs/desktop.md).

Phone layout, share-to-EdgeSync and the reconnect merge summary: [docs/mobile.md](docs/mobile.md).

An Android debug APK (Capacitor) is described in [docs/android.md](docs/android.md). Sign-up, sign-in and Google with your own server (Keycloak) for all of them: [docs/auth.md](docs/auth.md#your-own-sign-in-server-openid-connect-keycloak).
To also sync two tabs, run the relay in another terminal (in-memory, no database, loopback only):

```powershell
cd server
go run ./cmd/relay    # listens on 127.0.0.1:8080
```

## Quickstart 2: the whole stack in containers (database + relay + web)

Needs Podman or Docker with Compose, and a Supabase project (see `docs/auth.md` for the setup and which values you need).

```powershell
Copy-Item .env.example .env     # then edit .env: names are listed, values are yours; never commit it
.\scripts\stack.ps1 up          # builds and starts db, relay, web (Podman, else Docker)
.\scripts\stack.ps1 smoke       # checks health, that an unauthenticated call gets 401, and that the page loads
```

Open `http://localhost:8081`. Stop with `.\scripts\stack.ps1 down` (the database volume is kept).
Without a valid `EDGESYNC_JWT_SECRET` or `EDGESYNC_JWKS_URL` the relay **refuses to start** on purpose: a
database-backed relay on `0.0.0.0` never runs unauthenticated.

Defaults are conservative: Postgres has no published port, the relay and web app bind `127.0.0.1`, containers run as
non-root with a read-only filesystem and no Linux capabilities. Nothing terminates TLS; put a TLS proxy in front
before anyone else uses it (an `https://` page needs `wss://`).

## Tests

| Command | What it proves | Needs |
| --- | --- | --- |
| `cd client; npm test` | CRDT logic, persistence, sync client, auth/REST client, UI (jsdom, fake relay, fake sign-in) | Node |
| `cd server; go test ./... -race` | hub, protocol, auth, server, storage | Go + a C compiler for `-race`; DB tests skip without a database |
| `.\scripts\dev-db.ps1 start` then set the printed variable | throwaway Postgres for the database tests | Podman |
| `.\scripts\loadtest.ps1 -Scenario B-1000 -Run 1` | load scenarios against a real relay (results in `loadtest/`) | Go |
| `cd client; npm run test:e2e` | real relay binary + real Postgres + real clients: sync, persistence, compaction, auth, token refresh | Go, the throwaway DB |

Database tests are skipped, not failed, without `EDGESYNC_TEST_DATABASE_URL`; set `EDGESYNC_REQUIRE_DB=1` to make a skip an error.

## Layout

```
client/    React + TypeScript + Vite app (src/crdt, src/auth, src/api, src/components, src/e2e)
server/    Go relay (cmd/relay, internal/{hub,protocol,auth,server,storage}, migrations)
docs/      protocol.md (wire protocol, limits, auth), auth.md (sign-in, Supabase hookup)
scripts/   dev-db.ps1 (test database), stack.ps1 (containers), seed-workspace.ps1 (no-auth local use)
compose.yaml, .env.example
```

## Known limits

No rate limiting; one relay process per database; removal and role changes close open connections at once (one relay process; the account itself is not revoked); no
email for invites (the owner tells people to sign in with that address); load numbers come from one laptop with synthetic messages. The full list is in `docs/protocol.md`
and `docs/auth.md`.

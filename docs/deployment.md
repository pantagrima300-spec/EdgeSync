# Deploying EdgeSync

How to take EdgeSync from a laptop to a public HTTPS address (which a phone needs in order to install the PWA).
Read "What is and is not solved" first: one important piece, a real sign-in provider, is outside what this repo verifies.

## What is and is not solved

| Topic | State |
|---|---|
| TLS, routing, one public name | Solved here: Caddy in front (`compose.prod.yaml`, `deploy/Caddyfile`). Verified locally, see below. |
| Database, relay, web app as containers | Solved here, verified with **Podman** (not Docker itself). |
| **Sign-in (identity provider)** | **Not solved.** The relay verifies JWTs from a provider you configure (HS256 secret or JWKS URL, `docs/auth.md`). No real provider was tested end to end in this project. Until you have one, nobody can sign in to a deployed copy. |
| More than one relay instance | **Not supported.** Rooms live in one process's memory. Two relays would split a workspace's live peers. Run exactly one. |
| Public-domain deploy, real certificate | **Not tested** (only possible with a real domain and a reachable server). The Caddy config is the standard automatic-HTTPS form. |
| Phones (Android Chrome, iOS Safari) | Not tested. |

## Shape of the deployment

```
browser ──https/wss──▶ Caddy :443 ──▶ web (nginx, static files)        for everything except the paths below
                          │
                          └────────▶ relay (Go) ──▶ Postgres           for /api/*, /healthz, /ws, /ws/*
```

One public name serves both the app and the relay, so the page's `https://` pairs with `wss://` on the same host and
the client derives its REST base from the WebSocket URL (`wss://host/ws` -> `https://host`). Only Caddy is reachable
from the internet; Postgres has no published port, and the relay and web ports in `compose.yaml` are bound to the
host's loopback only.

## What you need

- A server that can run containers (Docker or Podman with compose), reachable on ports 80 and 443. A small VPS is
  enough to start; check the provider's current pricing rather than trusting a number in a document.
- A DNS name (A/AAAA record) pointing at that server. Caddy needs ports 80 and 443 to prove ownership and get a
  certificate.
- A sign-in provider that issues JWTs (see the first table).

## Steps

1. **Copy the repo** to the server (`git clone`), then `cp .env.example .env`.
2. **Fill in `.env`** (never commit it; it is git-ignored):
   - `POSTGRES_PASSWORD`: generate one, letters and digits only. `openssl rand -hex 16` or
     `node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"`.
   - `EDGESYNC_JWT_SECRET` **or** `EDGESYNC_JWKS_URL`, and `EDGESYNC_JWT_ISSUER`: exactly what your provider uses.
   - `DOMAIN=app.example.com`: the public name, no scheme.
   - Optional: `PUBLIC_HOST` (host plus port if you do not use 443), `HTTP_PORT`, `HTTPS_PORT`.
   - `VITE_*` values only if your provider's browser SDK needs them (they are public by design).
3. **Start:** `docker compose -f compose.yaml -f compose.prod.yaml up --build -d` (or `podman compose ...`).
   The web app is built with your domain compiled in, so **changing `DOMAIN` means rebuilding** with `--build`.
4. **Check:**
   - `curl -i https://app.example.com/healthz` -> 200 with `"auth":"on"` and `"persistence":"ok"`.
   - `curl -i https://app.example.com/api/workspaces` -> **401** (no token). A 200 here would mean authentication is off.
   - Open `https://app.example.com/`, sign in, create a workspace, open it in a second browser.
5. **Install the PWA** from the browser menu (Android Chrome: "Install app"; iOS Safari: Share, "Add to Home Screen").

## Configuration reference

Relay settings are `EDGESYNC_<FLAG>` environment variables (or `-flag` arguments); `relay -h` lists all of them. The ones
that matter for a deployment:

| Variable | Purpose |
|---|---|
| `EDGESYNC_DATABASE_URL` | Postgres URL. Set by Compose from `POSTGRES_PASSWORD`. Empty = in-memory only (nothing survives a restart). |
| `EDGESYNC_MIGRATE` | Apply the embedded schema at start (Compose sets `true`). |
| `EDGESYNC_JWT_SECRET` / `EDGESYNC_JWKS_URL` / `EDGESYNC_JWT_ISSUER` | How tokens are verified. Secret is env-only: a flag would show in the process list. A database-backed relay on a non-loopback address **refuses to start without a key source**. |
| `EDGESYNC_ALLOWED_ORIGINS` | Hosts allowed to open a WebSocket. `compose.prod.yaml` sets it to your public host. A mismatch shows as refused WebSocket upgrades ("request Origin ... is not authorized"). |
| `EDGESYNC_MAX_ROOMS`, `-max-peers-per-room`, `-send-buffer` | Capacity limits; see `loadtest/` for measured numbers on one laptop (not a guarantee for your server). |
| `EDGESYNC_PPROF_ADDR` | Optional profiler, loopback only. Do not publish it. |

## Operations

- **Logs:** `docker compose -f compose.yaml -f compose.prod.yaml logs -f relay` (or `caddy`). The relay logs the proxy's
  internal address as the client address, because it does not read `X-Forwarded-For`; use Caddy's log for real client IPs.
- **Upgrade:** `git pull`, then `up --build -d` again. Browsers with the PWA installed see the "new version is ready" banner.
- **Certificates:** stored in the `caddy-data` volume. Do not delete it casually: re-issuing repeatedly hits Let's Encrypt rate limits.
- **Backup:** the only state is the Postgres volume (and the certificates).

  ```
  docker compose exec -T db pg_dump -U edgesync edgesync > edgesync-$(date +%F).sql
  ```

  Restore into an empty database (a backup you have never restored is not a backup; try it once on a scratch copy):

  ```
  docker compose exec -T db psql -U edgesync -d edgesync < edgesync-2026-01-01.sql
  ```

  Users' devices also hold a full copy of what they opened (IndexedDB), which is a second line of defence but not a backup.
- **Stop:** `down` keeps data. `down -v` **deletes the database volume**.

## Verified locally

On this project's machine (Podman, throwaway secrets, host name `localhost` on ports 8443/8088, Caddy's own local CA),
then torn down:

- `compose.prod.yaml` merges as intended; a missing `DOMAIN` fails with a clear message.
- All four containers healthy; Caddy obtained a certificate for the name.
- `https://.../healthz` 200, `/api/workspaces` 401 without a token and 200 with a valid one, workspace creation 201.
- `/` and `/sw.js` served through Caddy; HSTS header present.
- In real Edge over HTTPS: the service worker activated (a secure context), a `wss://` connection with a valid token
  opened, a bad token was refused, and a page from a different origin was refused by the relay's origin check.

- The `pg_dump` / restore pattern was checked on a scratch Postgres 16 database (500 rows round-tripped intact). It was
  not run against the Compose stack itself, and a real backup schedule is up to you.

Not covered by that run: a real public certificate, a real identity provider, load through the proxy, phones.

## Local quirks (not production issues)

- With a non-standard HTTPS port the HTTP-to-HTTPS redirect points at port 443; with the standard 80/443 it is correct.
- Caddy's local CA is not trusted by browsers, so local checks need a certificate exception.

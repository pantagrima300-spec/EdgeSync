# Sign-in, workspaces and roles (client side, M4e)

The relay side (token checks, roles, REST) is in `protocol.md` > "Authentication and roles". This page is
the client half and how to connect it to a real Supabase project.

> **Two ways to sign in.** This page was written for Supabase. The app can instead use **any OpenID Connect provider**; the
> repository ships a self-hosted one (Keycloak). See [Your own sign-in server](#your-own-sign-in-server-openid-connect-keycloak)
> below. Supabase is not needed for that and was not used to test it.

## Modes

| Environment | What the app does |
| --- | --- |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` both empty | **Local-only mode**, unchanged from before M4e: one workspace, no sign-in, sync to `VITE_RELAY_URL` if it is reachable. Use it with a relay that has no authentication. |
| `VITE_OIDC_ISSUER` and `VITE_OIDC_CLIENT_ID` both set | Sign-in screen with one **Sign in** button that leaves for the provider's own login page (OpenID Connect, below). Wins over Supabase if both are set. |
| both set | Sign-in screen. Signed out you can still "continue without signing in": a device-only workspace with sync **off**. Signed in: the workspace list, then the workspace. |

## How a signed-in session flows

1. `auth/supabase.ts` (the only file that imports the Supabase SDK) signs in with email and password and keeps
   the session in the browser's storage; the SDK refreshes the access token before it expires.
2. `GET /api/workspaces` (REST, `Authorization: Bearer`) returns the workspaces you may open and your **role**.
   On a 401 the client refreshes the session once and retries; if that fails you are asked to sign in again.
   The relay is asked over REST first because a browser cannot see the status of a refused WebSocket upgrade.
3. Opening a workspace connects `ws://.../ws/<id>?token=<jwt>`.
4. When the SDK refreshes the token, `useWorkspace` calls `setToken` on the live sync. The relay checks a token
   only when a socket opens and ends the socket (close 4401) at that token's expiry, so the client reconnects
   with the fresh token at that moment. If no fresh token exists, the status shows "stopped: sign-in expired"
   until one arrives. Your data stays on the device either way.
5. A **viewer** gets a read-only UI (disabled inputs, "Read only (viewer)") and the editing functions refuse
   (`crdt/readonly.ts`), so nothing is written locally that could never sync.

## Offline

The last workspace list (ids, titles, roles) is cached per user in `localStorage`. If the relay is unreachable
the list screen shows that cache, so you can still open and edit what you used before. The cache is only for
convenience; the relay re-checks everything when a socket opens.

## Connect a real Supabase project (this is the part that has NOT been verified)

Nothing here was run against a real project: tests use locally signed tokens and a fake sign-in provider.
Please do these steps yourself, and **do not paste keys or secrets into chat or into a commit**.

1. Create a Supabase project. In **Authentication > Users** add a test user (email + password).
2. In **Project Settings > API** note the project URL and the **anon** (public) key. Put them in
   `client/.env.local` (see `client/.env.example`).
3. Decide how the relay verifies tokens (Project Settings > API > JWT settings):
   - project signs with a **shared secret** (HS256): export it in the shell that starts the relay, never as a flag:
     `$env:EDGESYNC_JWT_SECRET = '<the JWT secret>'`
   - project uses **asymmetric signing keys** (RS256/ES256): start the relay with
     `-jwks-url https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json`
   - either way add `-jwt-issuer https://<project-ref>.supabase.co/auth/v1`
   Supabase's current options change over time; check the dashboard and the Supabase docs for what your
   project uses.
4. Start the relay with a database (`EDGESYNC_DATABASE_URL`) and those options, run `npm run dev`, sign in,
   create a workspace, and open it. Expected: status "Sync: in step with relay".
5. Failure cases to try: a wrong password (message from Supabase), stopping the relay (cached list appears),
   a second user added to `workspace_members` as `viewer` (read-only badge, inputs disabled).

If step 4 fails with the relay answering 401, look at the relay log (it logs why, never the token): the usual
causes are a wrong issuer, an algorithm that does not match the configured key source, or an expired token.

### Step 0: check the project's tokens with a script (recommended before the UI)

`scripts/verify-supabase.ps1` signs in as your test user and checks that this relay accepts the real token. It
prints PASS/FAIL lines only (never the token, password or keys), so the output is safe to share.

1. Supabase dashboard: create a project; **Authentication > Providers > Email**: for the test user, turn off
   "Confirm email" (or confirm the user by hand), then add the user under **Authentication > Users**.
   Dashboard layouts change, so use the names above as hints, not exact paths.
2. Project URL and **anon/public** key: **Project Settings > API** (the anon key is designed to be public;
   do not use the `service_role` key anywhere in this project).
3. Throwaway database: `.\scripts\dev-db.ps1 start`.
4. In the same PowerShell window, set (do not paste values into chat):
   `$env:SUPABASE_URL`, `$env:SUPABASE_ANON_KEY`, `$env:TEST_EMAIL`, optionally `$env:TEST_PASSWORD`
   (you are asked with a hidden prompt otherwise). If the script says the project uses HS256, also set
   `$env:EDGESYNC_JWT_SECRET`.
5. `.\scripts\verify-supabase.ps1`, then share the output.

What it checks: alg/issuer/audience/lifetime of the token; that the signing key is available (JWKS contains the
token's `kid`, or the shared secret is set); a local relay accepts the token (list, create, WebSocket upgrade, a
real two-client Yjs sync) and refuses a missing token, a tampered token and a wrong configured issuer.
The script itself was tested only against a local fake issuer (`scripts/testing/fake-supabase.mjs`, HS256 and
ES256 modes, plus wrong password, wrong secret, missing variables); that proves the script, not your project.

### Verification status

| Item | Status |
|---|---|
| Script logic against a fake issuer (HS256, ES256, failure cases) | run, passed |
| Real Supabase token accepted by the relay | **not verified** |
| Real `@supabase/supabase-js` sign-in, refresh and offline session in the UI | **not verified** |
| Viewer role with a second real user | **not verified** |

## Running it in containers

Once the values from the steps above are in the repo-root `.env` (copy `.env.example`; it is git-ignored):

```powershell
.\scripts\stack.ps1 up
.\scripts\stack.ps1 smoke
```

- `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are compiled into the web image: they are public values. If you change them, rebuild (`up` does).
- The relay needs `EDGESYNC_JWT_SECRET` (shared-secret projects) or `EDGESYNC_JWKS_URL` (asymmetric keys), and should have `EDGESYNC_JWT_ISSUER`. Without a key source it refuses to start.
- The relay image checks `/healthz` itself, but Podman builds OCI images, which ignore `HEALTHCHECK`; use `podman build --format docker` if you want it, or rely on `stack.ps1 smoke`.
- Passwords: `POSTGRES_PASSWORD` goes into a URL, so use letters and digits only.

## Sharing (M6)

The **People** button in an open workspace shows who has access. An owner can invite by email (editor or viewer),
change a role, remove a member and withdraw an invite. Everyone else sees the list only.

1. The owner enters an address and a role. The relay stores a pending invite (lower-cased).
2. When someone signs in with a token whose email is verified and equals that address, the relay turns the invite
   into a membership the next time they list their workspaces (or open the workspace directly).
3. Removing a member or changing a role changes the database at once, and the relay then acts on that person's
   open connections: removal closes them (4403; the app shows "Your access to ... was removed" and goes back to the
   list, keeping the offline copy), a change between viewer and editor closes them (4402; the app re-reads its role,
   flips read-only on or off and reconnects). A background sweep (`-revoke-sweep`, default 1 minute) re-checks
   everyone connected against the database as a backstop for races and for edits made directly in SQL.

Endpoints and rules: docs/protocol.md "Sharing" and "Live revocation". What was checked: unit and integration tests,
31 mutation checks across sharing (14) and revocation (17), and end-to-end runs on the real relay and Postgres (invite, claim,
editor write, demotion, removal, live close within seconds, sweep on and off) with
locally signed tokens. Not checked: a real provider's email claim, two real browsers.

## Known limits

- Sign-out does **not** delete the workspace copies stored on this device (that data is yours and is how offline
  works). On a shared computer, clear site data too.
- Revocation covers workspace access only: a removed person keeps their account and token, and a copy of the workspace
  already stored on their device stays there (that is how offline-first works). It is per relay process.
- If the relay cannot be reached when a role changes, the app returns to the list with a notice instead of guessing the
  new role.
- Invitations send no email: the owner tells the person to sign in with that address. Ownership cannot be transferred, and a person cannot leave a workspace themselves (the owner removes them).
- Invite claiming relies on the identity provider putting a **verified** `email` claim in the access token. That is **not verified against a real provider** (tests sign tokens locally). If a provider omits it, invites are never claimed (safe, but the feature then does nothing).
- Email + password only; no OAuth providers, password reset, or sign-up screen.
- Whether the SDK returns a stored session while offline (with an expired token) is vendor behaviour that has not
  been checked; if it does not, an offline cold start shows the sign-in screen, and "continue without signing in"
  is the way to work offline in that case.
- `auth/devProvider.ts` exists only for development (`VITE_DEV_FAKE_AUTH=1` under `npm run dev`) and is removed
  from production builds (checked by searching the built bundle for its storage key).

## Your own sign-in server (OpenID Connect, Keycloak)

The app signs in with the standard **authorization-code flow with PKCE** against any OpenID Connect provider. The repository
ships a configuration for **Keycloak**, which gives people what a normal app has: **Create an account** (email + password they choose),
**Sign in**, and **Sign in with Google**. Nothing here needs a Supabase account, and the app never sees or stores a password: the
person types it on the provider's page.

What the person sees: the app shows *Sign in* and *New here? Create an account*. The second one opens Keycloak's Register page (the app
adds `prompt=create` to the sign-in request). After registering, they are signed in. Later they use *Sign in* (email + password, or the Google button).
*Sign out* in the app also ends the provider's own session (OpenID Connect logout), so the next person on a shared computer is not signed in as them.

### How it works

1. **Sign in** fetches the provider's discovery document and sends the person to its login page with a random `state`, a
   `nonce` and a PKCE challenge (S256). The matching secrets stay in `sessionStorage` (single use, 10 minutes).
2. The provider redirects back with a one-time `code`. The app checks `state`, exchanges the code (with the PKCE verifier) at the token
   endpoint, and checks the **ID token**: `iss`, `aud` (our client id), `nonce`, `exp`.
3. **The relay is given the ID token**, not the access token: its `aud` is the client id, and it carries `email` and
   `email_verified` (invitations are matched on a verified email). The relay verifies the signature against the provider's keys (`-jwks-url`).
4. The session (ID token and refresh token) is kept in `localStorage`, so it survives restarts and works offline. The app renews the token
   a minute before it expires; the relay ends a socket when its token expires, and the app reconnects with the new one.
   *Trade-off:* script running in the page could read those tokens, as with any browser app that stays signed in.
5. Safety rules, each with tests: endpoints must be on the issuer's own origin; the issuer must be https (http only on
   loopback, for development); a callback without this tab's `state` is ignored; refresh is single-flight (refresh tokens rotate); a
   network failure keeps the session, only a refusal by the provider ends it. Sign-out only leaves the page for the provider's logout
   when online.

### Settings

| Where | Setting | Meaning |
| --- | --- | --- |
| apps (build time) | `VITE_OIDC_ISSUER`, `VITE_OIDC_CLIENT_ID` | provider URL (as in its discovery document) and client id |
| relay | `-jwks-url` / `EDGESYNC_JWKS_URL` | the provider's keys, e.g. `https://host/auth/realms/edgesync/protocol/openid-connect/certs` |
| relay | `-jwt-issuer` / `EDGESYNC_JWT_ISSUER` | must equal the token's `iss`, e.g. `https://host/auth/realms/edgesync` |
| relay | `-jwt-audience` / `EDGESYNC_JWT_AUDIENCE` | must equal the client id (default `authenticated` is Supabase's value) |

The provider's `sub` is an opaque string; the relay maps non-UUID values to a stable UUID (docs/protocol.md "User ids"). Keycloak's are UUIDs and pass through.

### Deploying Keycloak with the production overlay

```powershell
copy deploy\keycloak\realm.example.json deploy\keycloak\realm.json    # git-ignored; replace example.com with your DOMAIN (3 places)
# In .env (never in git, never in chat): KEYCLOAK_DB_PASSWORD (letters/digits), KEYCLOAK_ADMIN_PASSWORD (12+ characters)
docker compose -f compose.yaml -f compose.prod.yaml --profile keycloak up --build -d      # podman compose works the same
```

Caddy serves Keycloak under `https://DOMAIN/auth`; the relay reaches it through Caddy under the same name (a network alias), so the certificate is the real one.
The realm file is imported **once**, on Keycloak's first start. After that, change settings in the admin console (an edited file is ignored).
Keycloak keeps its users in its own Postgres container (`keycloak-db`, volume `keycloak-db-data`): back that volume up like the main database.

What the realm sets: registration on, email is the username, no duplicate emails, passwords at least 12 characters and not the email,
5 failed sign-ins lock the account for a while (up to 15 minutes), ID tokens are set to last 15 minutes (not measured), refresh tokens rotate, the client `edgesync-web` is public,
requires PKCE (S256), has no password-grant, and may only return to `https://DOMAIN/`, `http://tauri.localhost/`, `app.edgesync.mobile:/callback`.

**The admin console is not on the internet.** Caddy answers 404 for `/auth/admin` and `/auth/realms/master` (tested, including `//`, `%61`, `./`, `..` and
upper-case tricks). Keycloak publishes `127.0.0.1:${KEYCLOAK_ADMIN_PORT:-8080}` on the server only. Reach it from your computer with an SSH tunnel:

```powershell
ssh -L 8080:127.0.0.1:8080 you@your.server          # then open http://localhost:8080/auth/admin/ and sign in as KEYCLOAK_ADMIN_USER
```

### Email: verification and password reset need an SMTP server

The realm turns **email verification on** and **Forgot password on**; both send mail. Without an SMTP server configured (admin console >
*Realm settings* > *Email*), a new person cannot finish registering and "Forgot password" fails. This matters for the app too: invitations are claimed
only for a **verified** email, so an unverified account never receives shared workspaces (safe, but the feature appears to do nothing).
For a local trial without SMTP, turn *Verify email* off in the realm file (`"verifyEmail": false`) or in the console. Google sign-in does not need SMTP: Google's email is
treated as verified.

### Sign in with Google

Google needs an OAuth client that **only you** can create (it is tied to your Google account). Keep its secret out of chat, files and git.

1. Google Cloud Console > *APIs & Services* > *OAuth consent screen* (set it up once), then *Credentials* > *Create credentials* > *OAuth client ID* > type **Web application**.
2. Under *Authorised redirect URIs* add: `https://DOMAIN/auth/realms/edgesync/broker/google/endpoint`
3. With Keycloak running, run `.\scripts\keycloak-google.ps1`. It asks for the client ID and (hidden) the secret and adds the Google button.
   Run it again to change the values. Nothing is written to disk and the secret is not shown or placed on a command line.

Google's own sign-in is used for Google accounts: people never create an EdgeSync password for them. A person who first registered with a password and later uses Google
with the same email is asked by Keycloak to confirm it is the same account (its standard *first broker login* flow); that step emails a link, so it needs SMTP too.

### Per app

- **Web / PWA:** redirects to the provider and back to `https://DOMAIN/`.
- **Windows app:** the provider's page opens in the app's own window and the redirect returns to `http://tauri.localhost/`. While it shows a
  remote page, every Tauri command is refused (`not allowed by ACL`): checked (with Dex).
- **Android app:** the system browser (Chrome Custom Tab) does the sign-in and returns through `app.edgesync.mobile:/callback` ([android.md](android.md)).
  Google refuses sign-in inside embedded WebViews, which is one more reason for the system browser.

### Verification status (OpenID Connect)

| Item | Status |
| --- | --- |
| Provider logic: mutation checks over state, nonce, audience, issuer, expiry, PKCE, endpoint origin, refresh; and for the provider logout and address-bar cleanup (6 more; one survived at first, its test was tightened) | run, all caught. The create-account request (`prompt=create`) has tests but was not mutation-checked |
| **Real Keycloak 26.8.3 (local, dev mode) in real browser: Create an account > register page; short password refused ("minimum length 12"); register with a valid one > signed in > create workspace > relay accepts the token ("in step with relay") > sign out > Sign in > wrong password refused > right password > the same workspace is listed as Owner** | run, passed |
| Keycloak logout round trip: Sign out goes to the provider's logout and returns signed out | run, passed (that this ends the provider's **cookie** session was **not** observable: the test browser did not keep Keycloak's cookie over plain http) |
| `compose.prod.yaml` `--profile keycloak`: renders; Keycloak starts in production mode (`start`) with its own Postgres, imports the realm; issuer, logout and keys URLs are `https://DOMAIN/auth/...` behind forwarded headers; plain http from outside is refused | run, passed |
| Caddy: config valid; admin console and master realm answer 404 for 12 attempts incl. path tricks; the real realm is routed to Keycloak | run, passed |
| Google button appears and its sign-in link points at Keycloak's broker; `keycloak-google.ps1` payload logic creates and updates the provider (dummy values) | run, passed |
| **Completing a real Google sign-in** (needs your Google OAuth client) | **not verified** |
| **Email verification, forgot password, linking a Google login to an existing password account** (need SMTP) | **not verified** |
| **Real domain with a Caddy certificate; the relay reaching Keycloak through Caddy; the admin console over an SSH tunnel** | **not verified** |
| Windows app and Android app against Keycloak (they were verified against Dex; the code path is the same, the redirect URIs are in the realm) | **not re-run with Keycloak** |
| A real phone, a clean Windows machine | **not verified** |
| Keycloak's own pages carry its default look (not EdgeSync branding) | by design for now |

Dex (a lighter provider without sign-up) was used to develop the OIDC client and is still a valid choice for a fixed list of people: nothing in the app is Keycloak-specific.

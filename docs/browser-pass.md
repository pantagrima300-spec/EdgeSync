# Real-browser pass: sharing (M6) and live revocation (M6b)

Run on 2026-12-16 by driving the app in a real Chromium (the Claude desktop app's browser pane), because the
automated tests only exercise jsdom and a Node WebSocket client. **One pass, one person's laptop, one browser
engine.** Nothing here is a security audit.

## What was and was not real

| Real | Not real |
|---|---|
| The Go relay binary (auth on, HS256, issuer check) | Supabase or any real identity provider |
| Postgres 16 (Podman container, throwaway database, migrations applied by the relay) | The sign-in screen (the dev-only `VITE_DEV_FAKE_AUTH` session in `localStorage` was used instead) |
| `vite dev` client; two browser origins with separate `localStorage` and IndexedDB (`localhost:5173` = owner, `127.0.0.1:5173` = invitee) | Two different browsers or devices; HTTPS; a real network |
| Real WebSocket sync, role enforcement, close codes, DB state (checked with SQL) | Real token refresh: tokens were minted by me with a throwaway secret and 2 h expiry |

## Results

| # | Check | Result | How it was observed |
|---|---|---|---|
| 1 | Owner creates a workspace, adds a task, invites `Bob@Example.test` as viewer | **Pass** | Invite listed as pending, lowercased to `bob@example.test`, role viewer |
| 2 | Invitee signs in: workspace appears, claimed by verified email; task syncs; read-only | **Pass** | List showed "Browser pass / Viewer (read only)"; task arrived over the relay; all 9 inputs/buttons `disabled` in the DOM |
| 3 | Owner promotes to editor: invitee becomes editable without reload; both sides edit | **Pass** | Viewer banner vanished and edit controls enabled in Bob's open tab; Bob's new task appeared in the owner's tab. (Only move up/down stayed disabled, as expected for a one-item list.) |
| 4 | Relay stopped; both sides edit offline; relay restarted | **Pass** | Both tabs showed "Sync: connecting…" and kept saving locally; after restart (about 10 s wait) both showed all three tasks and the owner's offline note, "in step with relay · 1 other here" |
| 5a | Owner demotes editor to viewer (4402 path) | **Pass** | Bob's edit boxes all disabled within the 3 s I waited; he reconnected as a read-only viewer; `/healthz` `revoked_connections` = 1 |
| 5b | Owner removes the member (4403 path) | **Pass** | Bob's tab left the workspace and showed "Your access to "Browser pass" was removed by its owner. Your copy stays on this device."; list empty; Bob's token then got an empty workspace list, 404 on members, and a refused WebSocket |
| 6 | Unverified-email token must not claim an invite | **Pass** | Carol (`email_verified:false`): no workspaces; SQL showed 1 member and her invite still pending. **Positive control:** the same Carol with `email_verified:true`, after a reload, saw the workspace as Editor |

**Timing is not measured.** For 5a/5b I observed the effect on the next check after the click (a few seconds). The
"within about 3 s" figure comes from the automated e2e tests, not from this pass.

## Findings (all six fixed afterwards)

1. **FIXED. Stale text, contradicts M6b.** The People panel still says "Removing someone takes effect when their connection
   next restarts, not instantly." Removal now closes the connection within seconds (check 5b). Wrong text, one string
   in `SharePanel.tsx`. The panel now says removal or a role change "ends their open connection within a few seconds
   while the relay is running" and that they keep any copy already on their device.
2. **FIXED. People panel does not refresh while open.** After Bob claimed the invite, the owner's open panel still listed him
   under "Pending invites" until I closed and reopened it. The status bar already said "1 other here".
   The panel now re-reads the list every 5 s while open (paused while the tab is hidden or an action is running; a
   failed refresh keeps the list and shows no error; an expired session is handed to the app).
3. **FIXED. No confirmation before Remove.** One click removes a member immediately. It is recoverable (re-invite), but
   anyone who removes someone by a mis-click causes a visible disconnect.
4. **FIXED. Workspace list is not refetched when the session changes in place.** After the dev session was swapped from an
   unverified to a verified Carol, the list stayed empty until a page reload. I did not test a real token refresh, so
   I do not know whether a real "email just got verified" flow hits this.
5. **FIXED. A "removed" notice survives a change of signed-in user.** Bob's removal notice was still shown under Carol's
   session. Only matters on a shared device.
6. **FIXED (client only). Owner row shows `11111111… (you)`** (a truncated user id), not an email, because the owner's row stores no email.
   Cosmetic.

## Not covered

Real sign-in and token refresh against a provider; a second browser engine (Firefox/Safari); mobile; HTTPS;
more than two people; the "sweep" backstop for direct DB changes (covered by e2e only); the exact time from click to
disconnect; accessibility checks beyond reading the DOM.

## Reproduce

Start Postgres (`.\scripts\dev-db.ps1 start`), create a scratch database, run the relay with `-migrate`,
`-jwt-issuer <issuer>` and `EDGESYNC_JWT_SECRET` set to a random value, run `npm run dev` with
`VITE_RELAY_URL=ws://127.0.0.1:<port>/ws VITE_DEV_FAKE_AUTH=1`, open the two origins, and set
`localStorage['edgesync.devSession']` to `{accessToken, expiresAt, userId, email}` for each person (HS256 token with
`aud=authenticated`, the issuer, `email` and `email_verified`). Use throwaway secrets only.

## Re-check after the fixes

Unit tests: 5 new tests in `SharePanel.test.tsx` (client suite 158 passing, e2e 32 passing, typecheck and build clean),
and 6 mutation checks on the refresh and wording code, all caught. In the real browser, with the owner's panel left
open, Bob claimed his invite from the other origin and the owner's panel moved him from "Pending invites" to the member
list (with a role selector) without a close, reopen or reload; the new wording was displayed. The refresh interval was
not timed in the browser: I looked after the claim and the update had already happened.

## Second round of fixes (findings 3-6)

- **3, confirm before Remove.** The first click turns the row into "Remove them? [Yes, remove] [Cancel]" (Escape also
  cancels); only "Yes, remove" calls the relay. Verified live: after the first click the database still had both members.
- **4, list refetch.** The picker re-reads the list quietly (no loading flash; a failed read keeps what is on screen; an
  older slow read cannot overwrite a newer one) when the access token changes and when the tab regains focus. Verified
  live: with Bob on the picker, a second workspace shared by the owner appeared after his token changed, no reload.
  Cost: one extra list request per token refresh (about hourly) and per window focus.
- **5, user switch.** The signed-in view is keyed by user id, so a different person signing in starts it afresh: no old
  notice, open workspace or People panel. Verified live: switching the tab from the owner to Bob with the owner's
  workspace and panel open landed Bob on his own picker.
- **6, owner row.** Your own row shows your session email when the relay has none for you. **Client-only by choice:**
  another member looking at the owner's row still sees a short id, because the server never stores the owner's email
  (only invite claims record one). Recording it at workspace creation would need a server change and a migration.

Also changed: the member rows wrap so a long email is not split when the confirmation appears.

Tests: 10 new unit tests (client suite 232 passing, e2e 32 passing, typecheck and build clean). 14 mutation checks on the
new logic; one survived the first time (a slow, older refresh overwriting a newer one), a test for it was added and the
mutant is now caught.

Not changed, noticed on the way: once a session has been told its token is rejected ("Sign out and sign in again"), a
fresh token for the same user does not clear that message; signing out and in does. This was not in the original
findings and I did not investigate whether real token refresh can hit it.

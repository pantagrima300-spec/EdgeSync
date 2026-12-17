# Desktop app (Windows, Tauri 2)

The desktop app is the **unchanged web client in a native window** (WebView2). There is no native code beyond the
window itself (`client/src-tauri/src/lib.rs`): no commands, no plugins, and the capability file grants only
`core:default` (no filesystem, shell, HTTP or opener access). Storage (IndexedDB) and sync (WebSocket) are the web
client's own.

## Is this worth having over the PWA?

The PWA already installs as a desktop app from Edge or Chrome (`docs/pwa.md`). The Tauri build adds: no browser
dependency, its own installer, and a place to add native features later (file export, tray, notifications). **None of
those exist yet.** If you do not need them, the PWA covers the desktop.

## Build (Windows)

Prerequisites: Node, Rust (`winget install --id Rustlang.Rustup -e`), Visual Studio C++ Build Tools, and the WebView2
runtime (present on Windows 11). The first build downloads crates and the NSIS tool.

```powershell
cd client
$env:VITE_RELAY_URL = 'wss://your-domain/ws'     # compiled in: one build = one server
npm run desktop:build
```

Output: `client/src-tauri/target/release/bundle/nsis/EdgeSync_0.1.0_x64-setup.exe` (about 1.6 MiB; the app exe is about
6 MB). `npm run desktop:dev` runs it against the Vite dev server.

## The relay must allow the desktop origin

The window's origin is `http://tauri.localhost` on Windows, so add `tauri.localhost` to the relay's
`EDGESYNC_ALLOWED_ORIGINS` (comma-separated), next to your web host. Without it the WebSocket upgrade is refused.

## Signing in

With `VITE_OIDC_ISSUER` / `VITE_OIDC_CLIENT_ID` set at build time (see [auth.md](auth.md)), the Sign in button takes the app's own window to the
provider's login page and the provider redirects back to `http://tauri.localhost/`. Both the provider's CORS list and its redirect URIs must include that origin.
While the window shows the provider's page, Tauri commands are refused for it (capability `core:default` is granted to the app's own origin only): checked by invoking four commands from the provider's page, all `not allowed by ACL`.

## Differences from the browser build

- No service worker is registered inside the app (`src/pwa/env.ts`): the files are bundled, so it would add nothing.
- Data lives in the app's WebView2 profile, not in the browser's, so it is separate from the same user's browser copy
  (it syncs through the relay like any other device).

## Verified (this machine: Windows 11, Rust 1.100, WebView2 159)

Built the release exe and NSIS installer, then drove the app's window over the WebView2 debugging port:

- Origin `http://tauri.localhost`, Tauri bridge present, **0 service workers**, board and notes render.
- Against a throwaway relay allowing `tauri.localhost`: a task added in the desktop app appeared in a second client
  (Edge on the web build), and a task added there appeared in the desktop app ("1 other here").
- **Offline persistence:** with the relay stopped, the app was closed and reopened; both tasks were still there
  (from local storage, since no relay was running).
- Installer: silent per-user install (no admin prompt) created the install folder, a Start Menu shortcut and an
  uninstall entry; the installed exe launched; the uninstaller removed the folder, shortcut and entry.
- The rule "no service worker inside Tauri" has 6 mutation checks, all caught by tests.

## Not covered / limits

- **Unsigned installer:** Windows SmartScreen will warn. A code-signing certificate costs money and its key is a secret.
- **No auto-update** (needs signing keys). Updating means installing the new version over the old.
- **CSP `connect-src` is broad** (`ws: wss: http: https:`) because the relay URL is chosen at build time. The page can
  only load its bundled scripts (`script-src 'self'`), so the practical exposure is limited, but it is not a tight allow-list.
- Not tested: a clean machine without WebView2, macOS, Linux, silent-uninstall data handling
  (the silent uninstaller leaves the app's profile data in place by design; the interactive one asks).
- The release build was made with a local test relay address baked in; build your own with your real URL.

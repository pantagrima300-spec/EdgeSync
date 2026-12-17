# Android app (debug build)

The Android app is the same web build running inside a WebView, packaged with Capacitor. There is no separate
mobile codebase. Data lives in the WebView's IndexedDB and syncs through the relay like any other device.

**Status:** a debug-signed APK that builds and runs. There is no release key, no Play Store listing, no auto-update.

## Toolchain (what the build needs)

| Tool | Version used | Note |
|---|---|---|
| JDK | **21** (Temurin 21.0.13) | Capacitor 9's Android library compiles with Java 21; JDK 17 fails with `invalid source release: 21` |
| Android SDK | platform 37.0, build-tools 37.0.0, platform-tools | `minSdk 26`, `compileSdk/targetSdk 37` |
| Gradle / AGP | 9.8.2 / 9.4.1 | downloaded by `gradlew` on first build |

Set `JAVA_HOME` and `ANDROID_HOME`, and create `client/android/local.properties` containing
`sdk.dir=<your SDK path>` (git-ignored). The first build downloads Gradle and dependencies and takes several minutes.

## Build

```powershell
cd client
$env:VITE_RELAY_URL = "wss://your.host/ws"   # baked into the build; empty = local-only app
$env:VITE_OIDC_ISSUER = "https://your.host/auth/realms/edgesync"; $env:VITE_OIDC_CLIENT_ID = "edgesync-web"   # only if you sign in with your own server
npm run android:sync                          # vite build + copy into the Android project
cd android
.\gradlew.bat assembleDebug
# -> app\build\outputs\apk\debug\app-debug.apk  (about 5 MB)
```

## The relay must allow the app's origin

The WebView origin is `https://localhost`, so add `localhost` to the relay's `EDGESYNC_ALLOWED_ORIGINS`
(comma-separated, next to your web host). Without it the WebSocket upgrade is refused.

## Testing against a relay on your computer (emulator)

The emulator reaches your computer's loopback at `10.0.2.2`. Plain `ws://` is blocked by Android unless the build allows
cleartext, so test builds use:

```powershell
$env:VITE_RELAY_URL = "ws://10.0.2.2:18090/ws"; $env:CAP_CLEARTEXT = "1"
npm run android:sync
```

`CAP_CLEARTEXT=1` switches the app origin to `http://localhost` and permits cleartext traffic. **Test builds only; never
hand that APK to anyone.** Run the relay on loopback (`-addr 127.0.0.1:18090 -allowed-origins localhost`).

## Signing in

With `VITE_OIDC_ISSUER` and `VITE_OIDC_CLIENT_ID` set (the bundled Keycloak, or any OpenID Connect provider; see
[auth.md](auth.md)), the Sign in button opens the **system browser** (a Chrome Custom Tab). After the person signs in,
the provider redirects to `app.edgesync.mobile:/callback`, Android starts the app with that URL, and the app finishes the
sign-in. Why not in the WebView: a server redirect back to the app's own origin (`https://localhost`) is never answered
by the app's local file handler (the page shows `ERR_CONNECTION_REFUSED`, found by testing), and providers such as
Google refuse embedded WebViews anyway.

- The provider must list `app.edgesync.mobile:/callback` as a redirect URI and `https://localhost` (or `http://localhost`
  for a cleartext test build) under its CORS origins: the app calls the provider's discovery and token endpoints itself.
- Another app could register the same URL scheme and see the returned code. It cannot use it: the exchange also needs the
  PKCE verifier, which never leaves this app.
- **The provider's host must not be `localhost`** in an Android build (the WebView answers every request to that host from
  the app's own files, whatever the port). `capacitor.config.ts` stops the build with a message. For an emulator test use
  `127.0.0.1` and `adb reverse tcp:5556 tcp:5556`.

## Share to EdgeSync

The app appears in Android's share sheet for plain text (`SEND text/plain` intent filter). `MainActivity.handleShare` turns the shared
subject and text into `/share-target?title=&text=` (`ShareLink.java`: trimmed, capped at 1000 characters, always percent-encoded) and loads it
in the WebView, which is exactly what the installed web app does with its own share target. The web side keeps it as a
**pending share**; nothing is added until the person taps *Add to To Do* (shared text is untrusted input, and is only
ever shown as plain text). Works whether the app is running or fully stopped; a recreated activity does not share twice.

## What was checked

On an x86_64 API 36 (Google APIs) emulator, with a throwaway in-memory relay:

- APK installs and opens; the status chips show saved / online / in step with relay.
- A task typed with real touch and keyboard input appears; after force-stopping and relaunching the app it is still there.
- **Sign-in against a real Dex** (v2.45.1, running locally): the Sign in button asks Android to open the provider outside
  the WebView; a real authorization code from Dex, delivered as the redirect URL through `adb`, was picked up by the
  intent filter, exchanged (with the PKCE verifier), and a workspace was then created and synced through the relay. Not
  exercised: Chrome's own sign-in screen (its first-run screens stall on the emulator), so the hand-off from the Custom
  Tab to the app is verified only from the intent onwards.
- **Share sheet** (emulator): EdgeSync is listed as a handler for a plain-text share. A share sent with the app running and a share
  sent with the app stopped both arrived with the link intact (`&`, `?` and `=` inside the shared URL included); the banner appeared,
  *Add to To Do* put it on the board, and nothing stayed pending. 7 Java unit tests, 5 mutation checks caught. Not exercised:
  the system chooser screen itself (the intents were sent with `adb`), and shares of images or files (not supported).
- A second client (Node, Yjs) joined the same room and received the phone's task; a task it added appeared on the phone.

## Limits

- Not run on a physical phone, other Android versions, or ARM hardware; the emulator renders in software.
- The service worker is deliberately off inside the app (`isNativeApp()`), so there is no in-app update banner: updating
  means installing a new APK.
- Debug-signed only. A release build needs your own signing key, which you keep private; it never goes in the repo.

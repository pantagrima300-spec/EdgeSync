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

## What was checked

On an x86_64 API 36 (Google APIs) emulator, with a throwaway in-memory relay:

- APK installs and opens; the status chips show saved / online / in step with relay.
- A task typed with real touch and keyboard input appears; after force-stopping and relaunching the app it is still there.
- A second client (Node, Yjs) joined the same room and received the phone's task; a task it added appeared on the phone.

## Limits

- Not run on a physical phone, other Android versions, or ARM hardware; the emulator renders in software.
- **No share-sheet target.** The PWA's share target does not exist in a Capacitor app; that needs a native intent handler.
- The service worker is deliberately off inside the app (`isNativeApp()`), so there is no in-app update banner: updating
  means installing a new APK.
- Debug-signed only. A release build needs your own signing key, which you keep private; it never goes in the repo.
- The sign-in provider question (see the README) is unchanged: with authentication on, the app has no way to obtain a token yet.

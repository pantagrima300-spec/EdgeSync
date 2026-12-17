import type { CapacitorConfig } from '@capacitor/cli'

// The Android app is the unchanged web build in a WebView. Its origin is https://localhost, so the relay's
// EDGESYNC_ALLOWED_ORIGINS must include "localhost" (see docs/android.md).
// CAP_CLEARTEXT=1 is for TEST builds against a local relay over plain ws:// (e.g. ws://10.0.2.2:18090/ws from the
// emulator): it switches the app origin to http://localhost and allows cleartext traffic. Never ship that build.
const cleartext = process.env.CAP_CLEARTEXT === '1'

// Sign-in runs in the system browser (src/auth/native.ts), but the app still calls the provider's discovery and token
// endpoints itself. The app is served from the host `localhost` and the WebView answers EVERY request to that host from
// its own files, whatever the port: a provider on localhost:5556 would never be reached. Fail the build early.
const issuerHost = process.env.VITE_OIDC_ISSUER ? new URL(process.env.VITE_OIDC_ISSUER.trim()).hostname : undefined
if (issuerHost === 'localhost') {
  throw new Error(
    'VITE_OIDC_ISSUER must not use the host "localhost" in an Android build: the app is served from that host and would ' +
      "intercept requests to the provider. Use 127.0.0.1 (with adb reverse) or the provider's real host name.",
  )
}

const config: CapacitorConfig = {
  appId: 'app.edgesync.mobile',
  appName: 'EdgeSync',
  webDir: 'dist',
  server: {
    androidScheme: cleartext ? 'http' : 'https',
    cleartext,
  },
}

export default config

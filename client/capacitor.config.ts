import type { CapacitorConfig } from '@capacitor/cli'

// The Android app is the unchanged web build in a WebView. Its origin is https://localhost, so the relay's
// EDGESYNC_ALLOWED_ORIGINS must include "localhost" (see docs/android.md).
// CAP_CLEARTEXT=1 is for TEST builds against a local relay over plain ws:// (e.g. ws://10.0.2.2:18090/ws from the
// emulator): it switches the app origin to http://localhost and allows cleartext traffic. Never ship that build.
const cleartext = process.env.CAP_CLEARTEXT === '1'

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

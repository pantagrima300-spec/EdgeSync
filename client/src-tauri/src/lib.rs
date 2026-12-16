// The desktop app is the unchanged web client in a native window. There is deliberately no native code here:
// no commands, no plugins, no filesystem or shell access (see capabilities/default.json). All behaviour,
// including offline storage (IndexedDB) and sync (WebSocket), is the web client's.
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running EdgeSync");
}

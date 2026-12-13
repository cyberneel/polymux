fn main() {
    // Naming the commands puts them behind the capability, so only the app's own page can call them:
    // the dashboard, served from 127.0.0.1, can't.
    let manifest = tauri_build::AppManifest::new().commands(&["places", "start", "install_tmux"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).expect("tauri build");
}

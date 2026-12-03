fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "core_status",
            "open_project",
            "inventory",
            "list_profiles",
            "match_file",
            "inspect",
            "load_measurement",
            "list_custom_views",
            "list_custom_views_report",
            "read_custom_view_asset",
        ]),
    ))
    .expect("failed to run tauri-build");
}

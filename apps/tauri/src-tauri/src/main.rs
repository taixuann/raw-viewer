// Prevents an extra console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use raw_viewer_core::explorer::{
    Explorer, InspectionReport, InventoryReport, MatchOutcome, ProfileSummary, ProjectSummary,
};
use raw_viewer_core::views::CustomViewSummary;
use std::path::Path;

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            core_status,
            open_project,
            inventory,
            list_profiles,
            match_file,
            inspect,
            load_measurement,
            list_custom_views,
            list_custom_views_report,
            read_custom_view_asset
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// Returns the placeholder core identity for the shell to display.
#[tauri::command]
fn core_status() -> String {
    raw_viewer_core::core_placeholder().to_string()
}

#[tauri::command]
fn open_project(root: String) -> Result<ProjectSummary, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    Ok(explorer.summary())
}

#[tauri::command]
fn inventory(root: String) -> Result<InventoryReport, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    explorer.inventory().map_err(|e| e.to_string())
}

#[tauri::command]
fn list_profiles(root: String) -> Result<Vec<ProfileSummary>, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    Ok(explorer.list_profiles())
}

#[tauri::command]
fn match_file(root: String, relative_path: String) -> Result<MatchOutcome, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    explorer
        .match_file(Path::new(&relative_path))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn inspect(root: String, relative_path: String) -> Result<InspectionReport, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    explorer
        .inspect(Path::new(&relative_path))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn load_measurement(root: String, relative_path: String) -> Result<serde_json::Value, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    let measurement = explorer
        .load_measurement(Path::new(&relative_path))
        .map_err(|e| e.to_string())?;
    Ok(measurement.to_golden_json())
}

#[tauri::command]
fn list_custom_views(root: String) -> Result<Vec<CustomViewSummary>, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    explorer.list_custom_views().map_err(|e| e.to_string())
}

/// Valid custom views plus every skipped entry with its reason, so the UI can show why
/// a view did not load. Shape: `{ "views": [...], "skipped": [{ "name", "reason", "broken" }] }`.
#[tauri::command]
fn list_custom_views_report(root: String) -> Result<serde_json::Value, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    let listing = explorer
        .list_custom_views_report()
        .map_err(|e| e.to_string())?;
    let skipped: Vec<serde_json::Value> = listing
        .skipped
        .iter()
        .map(|s| {
            serde_json::json!({
                "name": s.name,
                "reason": s.reason,
                "broken": s.error.is_some(),
            })
        })
        .collect();
    Ok(serde_json::json!({
        "views": listing.views,
        "skipped": skipped,
    }))
}

#[tauri::command]
fn read_custom_view_asset(
    root: String,
    view_id: String,
    rel_path: String,
) -> Result<String, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    let bytes = explorer
        .load_custom_view_asset(&view_id, &rel_path)
        .map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|e| format!("asset is not valid UTF-8: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every command in `generate_handler!` must be in the AppManifest (build.rs) and
    /// granted by the capability. Otherwise Tauri's ACL rejects the call at runtime.
    #[test]
    fn every_registered_command_is_in_app_manifest_and_capability() {
        let handler_src = include_str!("main.rs");
        let build_src = include_str!("../build.rs");
        let capability_src = include_str!("../capabilities/default.json");

        let start = handler_src
            .find("generate_handler![")
            .expect("handler list present");
        let end = handler_src[start..].find("])").expect("handler list end") + start;
        let mut checked = 0;
        for line in handler_src[start..end].lines().skip(1) {
            let name = line.trim().trim_end_matches(',');
            if name.is_empty() {
                continue;
            }
            assert!(
                build_src.contains(&format!("\"{name}\"")),
                "command `{name}` is registered but missing from build.rs AppManifest"
            );
            let permission = format!("allow-{}", name.replace('_', "-"));
            assert!(
                capability_src.contains(&format!("\"{permission}\"")),
                "permission `{permission}` is missing from capabilities/default.json"
            );
            checked += 1;
        }
        assert!(
            checked >= 10,
            "expected to check the full handler list, got {checked}"
        );
    }

    #[test]
    fn tauri_inventory_and_inspect_match_fixture_values() {
        let fixture_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/workspaces/usth-lab");
        let root_str = fixture_root.display().to_string();

        let inv = inventory(root_str.clone()).expect("inventory");
        assert_eq!(inv.total_files, 7);

        let keithley_path = "data/raw/2026-10-07/071026-143703_keithley-2400.dual-sweep_[cu-ec-pda.q14-ito.2_r2-c6]_iv.dual-sweep_r.[reproducible]_010.txt";
        let report = inspect(root_str, keithley_path.to_string()).expect("inspect");
        assert_eq!(report.profile_id, "usth/keithley-2400");
        assert_eq!(report.variant, "dual-sweep");
        assert_eq!(report.data_row_count, 121);
        assert_eq!(
            report.tokens.get("device").map(String::as_str),
            Some("keithley-2400")
        );
        assert_eq!(
            report.tokens.get("application-mode").map(String::as_str),
            Some("dual-sweep")
        );
    }

    #[test]
    fn tauri_list_custom_views_report_names_skipped_stray_file() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "rawview-tauri-report-{}-{unique}",
            std::process::id()
        ));
        let view_dir = root.join(".raw-viewer/views/crossbar-6x6");
        std::fs::create_dir_all(&view_dir).unwrap();
        std::fs::create_dir_all(root.join("data/raw")).unwrap();
        std::fs::write(
            root.join(".raw-viewer/config.yaml"),
            "schema_version: 1\ndata_root: data/raw\n",
        )
        .unwrap();
        std::fs::write(
            view_dir.join("view.yaml"),
            "schema_version: 1\nid: crossbar-6x6\ntitle: \"Crossbar 6x6\"\n",
        )
        .unwrap();
        std::fs::write(view_dir.join("index.html"), "<h1>Crossbar</h1>").unwrap();
        std::fs::write(root.join(".raw-viewer/views/notes.txt"), "stray").unwrap();

        let report = list_custom_views_report(root.display().to_string())
            .expect("report must not fail on a stray file");
        let views = report["views"].as_array().expect("views array");
        assert_eq!(views.len(), 1);
        assert_eq!(views[0]["id"], "crossbar-6x6");
        let skipped = report["skipped"].as_array().expect("skipped array");
        let stray = skipped
            .iter()
            .find(|s| s["name"] == "notes.txt")
            .expect("stray file must be named in skipped");
        assert_eq!(stray["broken"], false, "a stray file is not a broken view");
        let reason = stray["reason"].as_str().unwrap_or_default();
        assert!(
            reason.contains("not a folder"),
            "reason must reach the caller: {reason}"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn tauri_list_custom_views_and_read_asset_parity() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "rawview-tauri-views-{}-{unique}",
            std::process::id()
        ));
        let view_dir = root.join(".raw-viewer/views/crossbar-6x6");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::create_dir_all(root.join("data/raw")).unwrap();
        std::fs::write(
            root.join(".raw-viewer/config.yaml"),
            "schema_version: 1\ndata_root: data/raw\n",
        )
        .unwrap();
        std::fs::write(
            view_dir.join("view.yaml"),
            "schema_version: 1\nid: crossbar-6x6\ntitle: \"Crossbar 6x6\"\nlayout: \"hybrid\"\n",
        )
        .unwrap();
        std::fs::write(view_dir.join("index.html"), "<h1>Crossbar</h1>").unwrap();
        std::fs::write(view_dir.join("assets/app.js"), "window.ok = true;").unwrap();

        let root_str = root.display().to_string();
        let views = list_custom_views(root_str.clone()).expect("list_custom_views");
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].id, "crossbar-6x6");
        assert_eq!(views[0].title, "Crossbar 6x6");
        assert_eq!(views[0].entry, "index.html");

        let html = read_custom_view_asset(
            root_str.clone(),
            "crossbar-6x6".to_string(),
            "index.html".to_string(),
        )
        .expect("read index.html");
        assert_eq!(html, "<h1>Crossbar</h1>");

        let js = read_custom_view_asset(
            root_str.clone(),
            "crossbar-6x6".to_string(),
            "assets/app.js".to_string(),
        )
        .expect("read nested asset");
        assert_eq!(js, "window.ok = true;");

        let err = read_custom_view_asset(
            root_str,
            "crossbar-6x6".to_string(),
            "../config.yaml".to_string(),
        )
        .expect_err("must reject traversal");
        assert!(err.contains("traversal"), "{err}");

        let _ = std::fs::remove_dir_all(&root);
    }
}

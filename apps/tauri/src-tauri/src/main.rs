// Prevents an extra console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use raw_viewer_core::explorer::{
    Explorer, InspectionReport, InventoryReport, MatchOutcome, ProfileSummary, ProjectSummary,
};
use raw_viewer_core::paths::{PROJECT_CONFIG_DIRECTORY_NAME, VIEWS_DIR};
use raw_viewer_core::views::CustomViewSummary;
use sha2::{Digest, Sha256};
use std::path::Path;

/// A listed custom view, plus the digest of the project's view files. The UI
/// compares the digest with the one recorded at trust time.
#[derive(serde::Serialize)]
struct CustomViewListing {
    #[serde(flatten)]
    view: CustomViewSummary,
    project_digest: String,
}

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
fn list_custom_views(root: String) -> Result<Vec<CustomViewListing>, String> {
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    let views = explorer.list_custom_views().map_err(|e| e.to_string())?;
    let digest = custom_views_digest(Path::new(&root))?;
    Ok(views
        .into_iter()
        .map(|view| CustomViewListing {
            view,
            project_digest: digest.clone(),
        })
        .collect())
}

/// SHA-256 over every entry under `.raw-viewer/views/`, one sorted line each:
/// `F <path> <sha256>` for a file, `L <path> <target>` for a symlink, and
/// `X <path>` for anything else. A change to any view file changes the digest,
/// so trust recorded against an earlier digest no longer applies.
fn custom_views_digest(root: &Path) -> Result<String, String> {
    let base = root.join(PROJECT_CONFIG_DIRECTORY_NAME).join(VIEWS_DIR);
    let mut lines = Vec::new();
    match std::fs::symlink_metadata(&base) {
        Err(_) => {}
        Ok(meta) if meta.file_type().is_symlink() => {
            let target = std::fs::read_link(&base).map_err(|e| e.to_string())?;
            lines.push(format!("L .\t{}", target.display()));
        }
        Ok(meta) if meta.is_dir() => collect_view_entries(&base, &base, &mut lines)?,
        Ok(_) => lines.push("X .".to_string()),
    }
    lines.sort();
    let mut hasher = Sha256::new();
    for line in &lines {
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// OS metadata that is never part of a view and is never served: `.DS_Store`,
/// `Thumbs.db`, `desktop.ini`, and AppleDouble `._*` files. Matched exactly, ignoring
/// case. Every other file, hidden or not, is part of the digest and can be served.
fn is_os_metadata_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == ".ds_store" || lower == "thumbs.db" || lower == "desktop.ini" || name.starts_with("._")
}

/// A Windows 8.3 short name such as `_APP~1.JS`: a `~` followed by a digit. Windows resolves
/// it to the long name, which may be an excluded file, so no path segment may use one. View
/// files never need such a name, so it is refused on every platform, not only on Windows.
fn is_short_name_alias(segment: &str) -> bool {
    segment
        .as_bytes()
        .windows(2)
        .any(|pair| pair[0] == b'~' && pair[1].is_ascii_digit())
}

/// The name Windows resolves a segment to: an NTFS stream suffix (`:...`) and trailing dots and
/// spaces are dropped. `Thumbs.db::$DATA` and `Thumbs.db.` both resolve to `Thumbs.db`.
fn windows_base_name(segment: &str) -> &str {
    segment
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches(['.', ' '])
}

/// Segments Windows refuses or aliases, with the same rules as the Swift validator: a `:`, a
/// trailing dot or space, or a reserved device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9) with
/// or without an extension.
fn is_windows_unsafe_name(segment: &str) -> bool {
    // `.` and `..` are navigation, refused by the traversal check, not by this rule.
    if segment == "." || segment == ".." {
        return false;
    }
    if segment.contains(':') || segment.ends_with('.') || segment.ends_with(' ') {
        return true;
    }
    let stem = segment.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

fn collect_view_entries(base: &Path, dir: &Path, lines: &mut Vec<String>) -> Result<(), String> {
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if is_os_metadata_name(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let path = entry.path();
        let rel = path
            .strip_prefix(base)
            .map_err(|e| e.to_string())?
            .display()
            .to_string();
        let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            let target = std::fs::read_link(&path).map_err(|e| e.to_string())?;
            lines.push(format!("L {rel}\t{}", target.display()));
        } else if meta.is_dir() {
            collect_view_entries(base, &path, lines)?;
        } else if meta.is_file() {
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            lines.push(format!("F {rel}\t{:x}", Sha256::digest(&bytes)));
        } else {
            lines.push(format!("X {rel}"));
        }
    }
    Ok(())
}

#[tauri::command]
fn read_custom_view_asset(
    root: String,
    view_id: String,
    rel_path: String,
) -> Result<String, String> {
    let segments: Vec<&str> = rel_path.split(['/', '\\']).collect();
    // OS metadata is excluded from the trust digest, so it must never reach a view. Each segment is
    // checked as written and as Windows would resolve it.
    if segments
        .iter()
        .any(|s| is_os_metadata_name(s) || is_os_metadata_name(windows_base_name(s)))
    {
        return Err(format!("OS metadata file is not served: {rel_path}"));
    }
    if segments.iter().any(|s| is_short_name_alias(s)) {
        return Err(format!("8.3 short file name is not served: {rel_path}"));
    }
    if segments.iter().any(|s| is_windows_unsafe_name(s)) {
        return Err(format!("file name is not served on Windows: {rel_path}"));
    }
    let explorer = Explorer::open(Path::new(&root)).map_err(|e| e.to_string())?;
    let bytes = explorer
        .load_custom_view_asset(&view_id, &rel_path)
        .map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|e| format!("asset is not valid UTF-8: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn temp_project(tag: &str) -> std::path::PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "rawview-digest-{tag}-{}-{unique}",
            std::process::id()
        ))
    }

    #[test]
    fn custom_views_digest_changes_when_any_view_file_changes() {
        let root = temp_project("change");
        let view_dir = root.join(".raw-viewer/views/probe");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::write(view_dir.join("view.yaml"), "id: probe\n").unwrap();
        std::fs::write(view_dir.join("index.html"), "<p>one</p>").unwrap();

        let first = custom_views_digest(&root).expect("digest");
        assert_eq!(
            custom_views_digest(&root).expect("digest"),
            first,
            "stable when unchanged"
        );

        std::fs::write(view_dir.join("index.html"), "<p>two</p>").unwrap();
        let edited = custom_views_digest(&root).expect("digest");
        assert_ne!(edited, first, "editing the entry changes the digest");

        std::fs::write(view_dir.join("assets/extra.js"), "window.x = 1;").unwrap();
        let added = custom_views_digest(&root).expect("digest");
        assert_ne!(added, edited, "adding an asset changes the digest");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn custom_views_digest_ignores_os_metadata_files() {
        let root = temp_project("metadata");
        let view_dir = root.join(".raw-viewer/views/probe");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::write(view_dir.join("index.html"), "<p>one</p>").unwrap();
        let before = custom_views_digest(&root).expect("digest");
        for name in [".DS_Store", "Thumbs.db", "desktop.ini", "._app.js"] {
            std::fs::write(view_dir.join(name), "meta").unwrap();
            std::fs::write(view_dir.join("assets").join(name), "meta").unwrap();
        }
        assert_eq!(
            custom_views_digest(&root).expect("digest"),
            before,
            "OS and hidden metadata files are not part of the digest"
        );
        std::fs::write(view_dir.join("index.html"), "<p>two</p>").unwrap();
        assert_ne!(
            custom_views_digest(&root).expect("digest"),
            before,
            "a real view file still changes the digest"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn custom_views_digest_includes_hidden_asset_changes() {
        let root = temp_project("hidden");
        let view_dir = root.join(".raw-viewer/views/probe");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::write(view_dir.join("index.html"), "<p>one</p>").unwrap();
        std::fs::write(view_dir.join("assets/.lib.js"), "v1").unwrap();
        let before = custom_views_digest(&root).expect("digest");
        std::fs::write(view_dir.join("assets/.lib.js"), "v2-EVIL").unwrap();
        assert_ne!(
            custom_views_digest(&root).expect("digest"),
            before,
            "a changed hidden asset must change the digest"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_custom_view_asset_refuses_os_metadata_names() {
        let root = temp_project("refuse");
        let view_dir = root.join(".raw-viewer/views/probe");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::write(root.join(".raw-viewer/config.yaml"), "schema_version: 1\n").unwrap();
        std::fs::write(
            view_dir.join("view.yaml"),
            "schema_version: 1\nid: probe\ntitle: \"Probe\"\nlayout: \"hybrid\"\n",
        )
        .unwrap();
        std::fs::write(view_dir.join("index.html"), "<p>x</p>").unwrap();
        for name in [
            ".DS_Store",
            "assets/.DS_Store",
            "assets/Thumbs.db",
            "assets/desktop.ini",
            "assets/._app.js",
        ] {
            std::fs::write(view_dir.join(name), "meta").unwrap();
            let result = read_custom_view_asset(
                root.display().to_string(),
                "probe".to_string(),
                name.to_string(),
            );
            assert!(result.is_err(), "{name} must not be served, got {result:?}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn os_metadata_names_match_ignoring_case() {
        let root = temp_project("upper");
        let view_dir = root.join(".raw-viewer/views/probe");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::write(view_dir.join("index.html"), "<p>one</p>").unwrap();
        let before = custom_views_digest(&root).expect("digest");
        for name in [".DS_STORE", "THUMBS.DB", "DESKTOP.INI", "._APP.JS"] {
            std::fs::write(view_dir.join("assets").join(name), "meta").unwrap();
        }
        assert_eq!(
            custom_views_digest(&root).expect("digest"),
            before,
            "upper-case OS metadata names are not part of the digest"
        );
        for name in [".DS_STORE", "THUMBS.DB", "DESKTOP.INI", "._APP.JS"] {
            let result = read_custom_view_asset(
                root.display().to_string(),
                "probe".to_string(),
                format!("assets/{name}"),
            );
            let err = result.expect_err("upper-case OS metadata must not be served");
            assert!(
                err.contains("OS metadata"),
                "{name} refused as metadata, got {err}"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_custom_view_asset_refuses_windows_short_names() {
        let root = temp_project("short");
        let view_dir = root.join(".raw-viewer/views/probe");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::write(view_dir.join("index.html"), "<p>x</p>").unwrap();
        std::fs::write(view_dir.join("._app.js"), "meta").unwrap();
        for name in ["_APP~1.JS", "assets/_APP~1.JS", "data~2/index.html"] {
            let result = read_custom_view_asset(
                root.display().to_string(),
                "probe".to_string(),
                name.to_string(),
            );
            let err = result.expect_err("an 8.3 short name must not be served");
            assert!(
                err.contains("8.3"),
                "{name} refused as a short name, got {err}"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    fn windows_fixture(tag: &str) -> std::path::PathBuf {
        let root = temp_project(tag);
        let view_dir = root.join(".raw-viewer/views/probe");
        std::fs::create_dir_all(view_dir.join("assets")).unwrap();
        std::fs::write(root.join(".raw-viewer/config.yaml"), "schema_version: 1\n").unwrap();
        std::fs::write(
            view_dir.join("view.yaml"),
            "schema_version: 1\nid: probe\ntitle: \"Probe\"\nlayout: \"hybrid\"\n",
        )
        .unwrap();
        std::fs::write(view_dir.join("index.html"), "<p>x</p>").unwrap();
        root
    }

    #[test]
    fn read_custom_view_asset_refuses_windows_unsafe_names() {
        let root = windows_fixture("winnames");
        let root_str = root.display().to_string();
        for name in [
            "assets/app.js:evil",
            "assets/app.js.",
            "assets/app.js ",
            "CON",
            "assets/con.js",
            "NUL.txt",
            "assets/COM1.css",
            "lpt9",
            "AUX.x",
        ] {
            let err =
                read_custom_view_asset(root_str.clone(), "probe".to_string(), name.to_string())
                    .expect_err(name);
            assert!(
                err.contains("not served"),
                "{name} must be refused, got {err}"
            );
        }
        for name in [
            "assets/Thumbs.db::$DATA",
            "Thumbs.db.",
            "assets/desktop.ini ",
            "assets/._app.js::$DATA",
        ] {
            let err =
                read_custom_view_asset(root_str.clone(), "probe".to_string(), name.to_string())
                    .expect_err(name);
            assert!(
                err.contains("OS metadata"),
                "{name} is metadata under its Windows name, got {err}"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_custom_view_asset_serves_names_that_only_look_reserved() {
        let root = windows_fixture("reservedlook");
        let view_dir = root.join(".raw-viewer/views/probe");
        for name in ["conf.js", "com10.js", "nullish.js", "app.v2.js"] {
            std::fs::write(view_dir.join("assets").join(name), "ok").unwrap();
            let result = read_custom_view_asset(
                root.display().to_string(),
                "probe".to_string(),
                format!("assets/{name}"),
            );
            assert_eq!(
                result.as_deref(),
                Ok("ok"),
                "{name} is an ordinary file name"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn custom_views_digest_without_views_is_stable() {
        let root = temp_project("empty");
        std::fs::create_dir_all(&root).unwrap();
        let a = custom_views_digest(&root).expect("digest");
        let b = custom_views_digest(&root).expect("digest");
        assert_eq!(a, b);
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
        assert_eq!(views[0].view.id, "crossbar-6x6");
        assert_eq!(views[0].view.title, "Crossbar 6x6");
        assert_eq!(views[0].view.entry, "index.html");
        assert_eq!(
            views[0].project_digest.len(),
            64,
            "digest is a SHA-256 hex string"
        );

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

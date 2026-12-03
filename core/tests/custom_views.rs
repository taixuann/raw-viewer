//! Acceptance tests for project-local custom views (`.raw-viewer/views/`).
//! Covers AC-1, AC-2, AC-3, and AC-4.

use raw_viewer_core::explorer::{Explorer, ExplorerError};
use raw_viewer_core::views::{
    list_custom_views, list_custom_views_report, CustomViewLayout, ViewError,
    MAX_VIEW_MANIFEST_BYTES,
};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

struct TempProject {
    root: PathBuf,
}

impl TempProject {
    fn new(prefix: &str) -> Self {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("rawview-{prefix}-{}-{unique}", std::process::id()));
        fs::create_dir_all(root.join(".raw-viewer")).expect("create .raw-viewer");
        fs::create_dir_all(root.join("data/raw")).expect("create data/raw");
        fs::write(
            root.join(".raw-viewer/config.yaml"),
            "schema_version: 1\ndata_root: data/raw\n",
        )
        .expect("write config.yaml");
        Self { root }
    }

    fn view_dir(&self, id: &str) -> PathBuf {
        self.root.join(".raw-viewer/views").join(id)
    }

    fn write_view(&self, id: &str, view_yaml: &str, html: &str) -> PathBuf {
        let dir = self.view_dir(id);
        fs::create_dir_all(&dir).expect("create view dir");
        fs::write(dir.join("view.yaml"), view_yaml).expect("write view.yaml");
        fs::write(dir.join("index.html"), html).expect("write index.html");
        dir
    }
}

impl Drop for TempProject {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let views = self.root.join(".raw-viewer/views");
            if let Ok(meta) = fs::symlink_metadata(&views) {
                if meta.is_dir() {
                    let mut perms = meta.permissions();
                    perms.set_mode(0o755);
                    let _ = fs::set_permissions(&views, perms);
                }
            }
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileSnap {
    len: u64,
    modified: SystemTime,
}

fn snapshot_tree(root: &Path, here: &Path, out: &mut BTreeMap<PathBuf, FileSnap>) {
    for entry in fs::read_dir(here).expect("read_dir") {
        let entry = entry.expect("dir entry");
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).expect("metadata");
        if meta.is_dir() {
            snapshot_tree(root, &path, out);
        } else if meta.is_file() {
            let rel = path.strip_prefix(root).expect("under root").to_path_buf();
            out.insert(
                rel,
                FileSnap {
                    len: meta.len(),
                    modified: meta.modified().expect("modified"),
                },
            );
        }
    }
}

#[test]
fn ac1_valid_custom_view_discovery_and_asset_loading() {
    let project = TempProject::new("ac1");
    fs::write(
        project.root.join(".raw-viewer/config.yaml"),
        "schema_version: 1\ndata_root: data/raw\ndefault_view: crossbar-6x6\nexplorer_views: [zebra-view, crossbar-6x6]\n",
    )
    .unwrap();

    let dir_a = project.write_view(
        "crossbar-6x6",
        r#"schema_version: 1
id: crossbar-6x6
title: "Crossbar 6x6"
description: "6x6 memristor array browser"
icon: "square.grid.3x3"
entry: "index.html"
layout: "hybrid"
default_preset: "nature-single"
"#,
        "<html><body>Crossbar</body></html>",
    );
    fs::create_dir_all(dir_a.join("assets")).unwrap();
    fs::write(dir_a.join("assets/app.js"), "console.log('ok');").unwrap();

    project.write_view(
        "zebra-view",
        "schema_version: 1\nid: zebra-view\ntitle: \"Zebra\"\nlayout: \"full\"\n",
        "<html><body>Zebra</body></html>",
    );

    let explorer = Explorer::open(&project.root).expect("open explorer");
    let views = explorer.list_custom_views().expect("list custom views");
    assert_eq!(views.len(), 2);

    // Ordered by config.explorer_views: zebra-view first, then crossbar-6x6
    assert_eq!(views[0].id, "zebra-view");
    assert_eq!(views[0].title, "Zebra");
    assert_eq!(views[0].layout, CustomViewLayout::Full);
    assert_eq!(views[0].entry, "index.html");
    assert_eq!(views[0].relative_dir, ".raw-viewer/views/zebra-view");

    assert_eq!(views[1].id, "crossbar-6x6");
    assert_eq!(views[1].title, "Crossbar 6x6");
    assert_eq!(
        views[1].description.as_deref(),
        Some("6x6 memristor array browser")
    );
    assert_eq!(views[1].icon.as_deref(), Some("square.grid.3x3"));
    assert_eq!(views[1].entry, "index.html");
    assert_eq!(views[1].layout, CustomViewLayout::Hybrid);
    assert_eq!(views[1].default_preset.as_deref(), Some("nature-single"));
    assert_eq!(views[1].relative_dir, ".raw-viewer/views/crossbar-6x6");

    let html = explorer
        .load_custom_view_asset("crossbar-6x6", "index.html")
        .expect("load index.html");
    assert_eq!(html, b"<html><body>Crossbar</body></html>");

    let js = explorer
        .load_custom_view_asset("crossbar-6x6", "assets/app.js")
        .expect("load nested asset");
    assert_eq!(js, b"console.log('ok');");
}

#[test]
fn ac1_missing_views_directory_returns_empty_list() {
    let project = TempProject::new("ac1-empty");
    let explorer = Explorer::open(&project.root).expect("open explorer");
    let views = explorer.list_custom_views().expect("list custom views");
    assert!(views.is_empty());
}

#[test]
fn ac2_missing_or_invalid_schema_version_and_malformed_manifests_fail_closed() {
    // Missing schema_version
    {
        let project = TempProject::new("ac2-missing-ver");
        project.write_view(
            "crossbar",
            "id: crossbar\ntitle: \"Crossbar\"\n",
            "<html></html>",
        );
        let err = list_custom_views(&project.root).expect_err("must reject missing schema_version");
        assert!(
            matches!(err, ViewError::Malformed { field: Some(ref f), .. } if f == "schema_version"),
            "unexpected error: {err}"
        );
    }

    // Unsupported schema_version: 2
    {
        let project = TempProject::new("ac2-ver2");
        project.write_view(
            "crossbar",
            "schema_version: 2\nid: crossbar\ntitle: \"Crossbar\"\n",
            "<html></html>",
        );
        let err = list_custom_views(&project.root).expect_err("must reject schema_version 2");
        assert!(
            matches!(err, ViewError::UnsupportedSchemaVersion { found: 2, .. }),
            "unexpected error: {err}"
        );
    }

    // Mismatched id
    {
        let project = TempProject::new("ac2-mismatch");
        project.write_view(
            "crossbar",
            "schema_version: 1\nid: other\ntitle: \"Crossbar\"\n",
            "<html></html>",
        );
        let err = list_custom_views(&project.root).expect_err("must reject mismatched id");
        assert!(
            matches!(err, ViewError::Malformed { field: Some(ref f), .. } if f == "id"),
            "unexpected error: {err}"
        );
    }

    // Missing entry file
    {
        let project = TempProject::new("ac2-missing-entry");
        let dir = project.view_dir("crossbar");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("view.yaml"),
            "schema_version: 1\nid: crossbar\nentry: \"missing.html\"\n",
        )
        .unwrap();
        let err = list_custom_views(&project.root).expect_err("must reject missing entry");
        assert!(
            matches!(err, ViewError::MissingEntry { ref view_id, .. } if view_id == "crossbar"),
            "unexpected error: {err}"
        );
    }

    // Manifest exceeding 64 KiB
    {
        let project = TempProject::new("ac2-too-large");
        let oversized = format!(
            "schema_version: 1\nid: crossbar\ndescription: \"{}\"\n",
            "a".repeat((MAX_VIEW_MANIFEST_BYTES as usize) + 128)
        );
        project.write_view("crossbar", &oversized, "<html></html>");
        let err = list_custom_views(&project.root).expect_err("must reject oversized view.yaml");
        assert!(
            matches!(err, ViewError::ManifestTooLarge { .. }),
            "unexpected error: {err}"
        );
    }
}

#[test]
fn ac3_path_traversal_rejected_in_entry_and_asset_loading() {
    // ../ in entry
    {
        let project = TempProject::new("ac3-entry-traversal");
        project.write_view(
            "crossbar",
            "schema_version: 1\nid: crossbar\nentry: \"../secret.html\"\n",
            "<html></html>",
        );
        let err = list_custom_views(&project.root).expect_err("must reject ../ in entry");
        assert!(
            matches!(err, ViewError::PathTraversal { .. }),
            "unexpected error: {err}"
        );
    }

    // ../, absolute, backslash, empty in load_custom_view_asset
    {
        let project = TempProject::new("ac3-asset-traversal");
        project.write_view(
            "crossbar",
            "schema_version: 1\nid: crossbar\n",
            "<html></html>",
        );
        let explorer = Explorer::open(&project.root).unwrap();
        for bad in [
            "../config.yaml",
            "assets/../../config.yaml",
            "/etc/passwd",
            "assets\\app.js",
            "",
            "./index.html",
        ] {
            let err = explorer
                .load_custom_view_asset("crossbar", bad)
                .expect_err("must reject traversal");
            assert!(
                matches!(err, ExplorerError::View(ViewError::PathTraversal { .. })),
                "path {bad:?} gave unexpected error: {err}"
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn ac3_symlinks_rejected_on_views_dir_view_dir_manifest_and_assets() {
    use std::os::unix::fs::symlink;

    // 1. Symlinked .raw-viewer/views
    {
        let project = TempProject::new("ac3-sym-views");
        let target = project.root.join("outside_views");
        fs::create_dir_all(&target).unwrap();
        symlink(&target, project.root.join(".raw-viewer/views")).unwrap();
        let err = list_custom_views(&project.root).expect_err("must reject symlinked views dir");
        assert!(
            matches!(err, ViewError::SymlinkRejected { .. }),
            "unexpected error: {err}"
        );
    }

    // 2. Symlinked view.yaml
    {
        let project = TempProject::new("ac3-sym-manifest");
        let dir = project.view_dir("crossbar");
        fs::create_dir_all(&dir).unwrap();
        let outside = project.root.join("outside_view.yaml");
        fs::write(&outside, "schema_version: 1\nid: crossbar\n").unwrap();
        symlink(&outside, dir.join("view.yaml")).unwrap();
        fs::write(dir.join("index.html"), "<html></html>").unwrap();
        let err = list_custom_views(&project.root).expect_err("must reject symlinked view.yaml");
        assert!(
            matches!(err, ViewError::SymlinkRejected { .. }),
            "unexpected error: {err}"
        );
    }

    // 3. Symlinked index.html
    {
        let project = TempProject::new("ac3-sym-entry");
        let dir = project.view_dir("crossbar");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("view.yaml"), "schema_version: 1\nid: crossbar\n").unwrap();
        let outside = project.root.join("outside.html");
        fs::write(&outside, "<html></html>").unwrap();
        symlink(&outside, dir.join("index.html")).unwrap();
        let err = list_custom_views(&project.root).expect_err("must reject symlinked index.html");
        assert!(
            matches!(err, ViewError::SymlinkRejected { .. }),
            "unexpected error: {err}"
        );
    }

    // 4. Symlinked asset loaded via load_custom_view_asset
    {
        let project = TempProject::new("ac3-sym-asset");
        let dir = project.write_view(
            "crossbar",
            "schema_version: 1\nid: crossbar\n",
            "<html></html>",
        );
        let outside = project.root.join("secret.js");
        fs::write(&outside, "secret").unwrap();
        symlink(&outside, dir.join("leak.js")).unwrap();
        let err =
            raw_viewer_core::views::load_custom_view_asset(&project.root, "crossbar", "leak.js")
                .expect_err("must reject symlinked asset");
        assert!(
            matches!(err, ViewError::SymlinkRejected { .. }),
            "unexpected error: {err}"
        );
    }
}

#[test]
fn ac4_custom_view_discovery_and_load_never_writes_to_project() {
    let project = TempProject::new("ac4-write-ban");
    project.write_view(
        "crossbar-6x6",
        "schema_version: 1\nid: crossbar-6x6\ntitle: \"Crossbar\"\n",
        "<html><body>Crossbar</body></html>",
    );

    let mut before = BTreeMap::new();
    snapshot_tree(&project.root, &project.root, &mut before);

    let explorer = Explorer::open(&project.root).expect("open explorer");
    let views = explorer.list_custom_views().expect("list custom views");
    assert_eq!(views.len(), 1);
    let html = explorer
        .load_custom_view_asset("crossbar-6x6", "index.html")
        .expect("load asset");
    assert!(!html.is_empty());

    let mut after = BTreeMap::new();
    snapshot_tree(&project.root, &project.root, &mut after);
    assert_eq!(
        before, after,
        "custom view operations must not mutate project tree"
    );
    assert!(!project.root.join("index.db").exists());
    assert!(!project.root.join(".raw-viewer/index.db").exists());
}

// --- #128 bugfix: one stray entry or one broken view must not hide the others ---

#[test]
fn probe_stray_folder_without_manifest_is_skipped() {
    let project = TempProject::new("probe-stray-dir");
    project.write_view(
        "crossbar-6x6",
        "schema_version: 1\nid: crossbar-6x6\ntitle: \"Crossbar\"\n",
        "<html></html>",
    );
    fs::create_dir_all(project.view_dir("old-backup")).expect("create stray folder");

    let views = list_custom_views(&project.root).expect("stray folder must not fail the listing");
    let ids: Vec<&str> = views.iter().map(|v| v.id.as_str()).collect();
    assert_eq!(ids, vec!["crossbar-6x6"]);
}

#[test]
fn probe_stray_file_is_skipped() {
    let project = TempProject::new("probe-stray-file");
    project.write_view(
        "crossbar-6x6",
        "schema_version: 1\nid: crossbar-6x6\ntitle: \"Crossbar\"\n",
        "<html></html>",
    );
    fs::write(project.root.join(".raw-viewer/views/notes.txt"), "stray").expect("write stray file");

    let views = list_custom_views(&project.root).expect("stray file must not fail the listing");
    let ids: Vec<&str> = views.iter().map(|v| v.id.as_str()).collect();
    assert_eq!(ids, vec!["crossbar-6x6"]);
}

#[test]
fn probe_one_bad_view_does_not_hide_good_one() {
    let project = TempProject::new("probe-bad-view");
    project.write_view(
        "crossbar-6x6",
        "schema_version: 1\nid: crossbar-6x6\ntitle: \"Crossbar\"\n",
        "<html></html>",
    );
    project.write_view(
        "wide-view",
        "schema_version: 1\nid: wide-view\ntitle: \"Wide\"\nlayout: \"wide\"\n",
        "<html></html>",
    );

    let views = list_custom_views(&project.root).expect("one bad view must not hide the good one");
    let ids: Vec<&str> = views.iter().map(|v| v.id.as_str()).collect();
    assert_eq!(ids, vec!["crossbar-6x6"]);
}

#[test]
fn report_lists_good_views_and_names_each_skipped_entry() {
    let project = TempProject::new("report-skipped");
    project.write_view(
        "crossbar-6x6",
        "schema_version: 1\nid: crossbar-6x6\ntitle: \"Crossbar\"\n",
        "<html></html>",
    );
    project.write_view(
        "wide-view",
        "schema_version: 1\nid: wide-view\ntitle: \"Wide\"\nlayout: \"wide\"\n",
        "<html></html>",
    );
    fs::write(project.root.join(".raw-viewer/views/notes.txt"), "stray").expect("write stray file");

    let listing = list_custom_views_report(&project.root).expect("report");
    let ids: Vec<&str> = listing.views.iter().map(|v| v.id.as_str()).collect();
    assert_eq!(ids, vec!["crossbar-6x6"]);

    let broken = listing
        .skipped
        .iter()
        .find(|s| s.name == "wide-view")
        .expect("broken view reported");
    assert!(broken.error.is_some(), "broken view must carry its error");
    assert!(
        broken.reason.contains("layout"),
        "reason: {}",
        broken.reason
    );

    let stray = listing
        .skipped
        .iter()
        .find(|s| s.name == "notes.txt")
        .expect("stray file reported");
    assert!(stray.error.is_none(), "stray file is not a view error");
}

// #130 repair parity case. Same values as the Swift test
// customViewReferenceWithQuoteAndBackslashLoadsLikeRust: a quote and a backslash
// in a custom view reference load, and the other settings still apply.
#[test]
fn parity_custom_view_reference_quote_and_backslash() {
    let project = TempProject::new("parity-quote-backslash");
    fs::write(
        project.root.join(".raw-viewer/config.yaml"),
        "schema_version: 1\ndata_root: \"data/raw\"\ndefault_view: 'a\"b'\ndeveloper_mode: true\nexplorer_views: ['x\\y']\n",
    )
    .expect("write config.yaml");

    let explorer =
        Explorer::open(&project.root).expect("config with quote and backslash must load");
    let config = &explorer.project.config;
    assert_eq!(config.default_view, "a\"b");
    assert_eq!(config.explorer_views, vec!["x\\y".to_string()]);
    assert_eq!(config.data_root, "data/raw", "other settings still apply");
}

/// #130 repair 3: the Rust loader reads back every value the Swift save writes. These are
/// the same strings as savedValuesRoundTripThroughSwiftLoad in ProjectSettingsTests.swift.
#[test]
fn parity_rust_load_reads_back_every_value_swift_save_writes() {
    let default_views: &[(&str, &str)] = &[
        (r#"default_view: "a\"b""#, "a\"b"),
        (r#"default_view: "a\\b""#, "a\\b"),
        (r#"default_view: "a\tb""#, "a\tb"),
        (r#"default_view: "a\nb""#, "a\nb"),
        ("default_view: \"中😀\u{2028}\"", "中😀\u{2028}"),
        (r#"default_view: """#, ""),
        (r#"default_view: "a: b""#, "a: b"),
    ];
    for (line, expected) in default_views {
        let project = TempProject::new("parity-save-default-view");
        fs::write(
            project.root.join(".raw-viewer/config.yaml"),
            format!("schema_version: 1\ndata_root: \"data/raw\"\n{line}\n"),
        )
        .expect("write config.yaml");
        let explorer =
            Explorer::open(&project.root).unwrap_or_else(|err| panic!("{line} must load: {err:?}"));
        assert_eq!(explorer.project.config.default_view, *expected, "{line}");
    }

    let explorer_ids: &[(&str, &str)] = &[
        (r#"  - "a\"b""#, "a\"b"),
        (r#"  - "a\\b""#, "a\\b"),
        (r#"  - "a\tb""#, "a\tb"),
        ("  - \"中\"", "中"),
        (r#"  - "a:b""#, "a:b"),
        (r#"  - "a :b""#, "a :b"),
        (r#"  - "a:""#, "a:"),
    ];
    for (line, expected) in explorer_ids {
        let project = TempProject::new("parity-save-explorer-id");
        fs::write(
            project.root.join(".raw-viewer/config.yaml"),
            format!("schema_version: 1\ndata_root: \"data/raw\"\nexplorer_views:\n{line}\n"),
        )
        .expect("write config.yaml");
        let explorer =
            Explorer::open(&project.root).unwrap_or_else(|err| panic!("{line} must load: {err:?}"));
        assert_eq!(
            explorer.project.config.explorer_views,
            vec![expected.to_string()],
            "{line}"
        );
    }
}

/// #130 repair 3: the two explorer ids that save() refuses are also refused by the Rust
/// loader, so refusing them keeps save and load in agreement.
#[test]
fn parity_rust_load_rejects_the_explorer_ids_save_refuses() {
    for line in [r#"  - "a: b""#, r#"  - """#] {
        let project = TempProject::new("parity-refused-explorer-id");
        fs::write(
            project.root.join(".raw-viewer/config.yaml"),
            format!("schema_version: 1\ndata_root: \"data/raw\"\nexplorer_views:\n{line}\n"),
        )
        .expect("write config.yaml");
        assert!(
            Explorer::open(&project.root).is_err(),
            "{line} must be rejected"
        );
    }
}

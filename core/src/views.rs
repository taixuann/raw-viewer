//! Project-local custom views under `.raw-viewer/views/<id>/`.
//!
//! Custom view manifests (`view.yaml`) and HTML/JS/CSS assets are strictly
//! read-only inputs. Symlinks, non-regular files, and path traversal outside
//! the view directory are always rejected.

use crate::paths::{PROJECT_CONFIG_DIRECTORY_NAME, VIEWS_DIR};
use crate::yaml::{parse, YamlNode};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Required `schema_version` for `view.yaml`.
pub const REQUIRED_VIEW_SCHEMA_VERSION: u32 = 1;

/// Maximum allowed size in bytes for a `view.yaml` manifest (64 KiB).
pub const MAX_VIEW_MANIFEST_BYTES: u64 = 64 * 1024;

/// Manifest filename inside each custom view directory.
pub const VIEW_MANIFEST_FILE: &str = "view.yaml";

/// Default HTML entry file relative to the custom view directory.
pub const DEFAULT_VIEW_ENTRY: &str = "index.html";

/// Layout mode for rendering a custom view inside desktop shells.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CustomViewLayout {
    /// WebView on the left/center alongside the native plot pane.
    #[default]
    Hybrid,
    /// Full-width WebView replacing the plot pane.
    Full,
}

impl CustomViewLayout {
    /// Parse a layout string (`"hybrid"` or `"full"`).
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "hybrid" => Some(Self::Hybrid),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    /// Canonical string representation.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hybrid => "hybrid",
            Self::Full => "full",
        }
    }
}

/// Parsed `view.yaml` manifest for a project-local custom view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomViewManifest {
    pub schema_version: u32,
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub entry: String,
    pub layout: CustomViewLayout,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_preset: Option<String>,
}

/// Summary of a discovered and validated custom view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomViewSummary {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub entry: String,
    pub layout: CustomViewLayout,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_preset: Option<String>,
    pub relative_dir: String,
}

impl CustomViewSummary {
    fn from_manifest(manifest: CustomViewManifest, id: &str) -> Self {
        Self {
            id: manifest.id,
            title: manifest.title,
            description: manifest.description,
            icon: manifest.icon,
            entry: manifest.entry,
            layout: manifest.layout,
            default_preset: manifest.default_preset,
            relative_dir: format!("{PROJECT_CONFIG_DIRECTORY_NAME}/{VIEWS_DIR}/{id}"),
        }
    }
}

/// Errors returned during custom view discovery, manifest parsing, or asset loading.
#[derive(Debug)]
pub enum ViewError {
    Io {
        path: PathBuf,
        source: io::Error,
    },
    ManifestTooLarge {
        path: PathBuf,
        size: u64,
        max: u64,
    },
    Malformed {
        path: PathBuf,
        field: Option<String>,
        detail: String,
    },
    UnsupportedSchemaVersion {
        path: PathBuf,
        found: u32,
    },
    InvalidId {
        id: String,
    },
    SymlinkRejected {
        path: PathBuf,
    },
    NotRegularFile {
        path: PathBuf,
    },
    NotDirectory {
        path: PathBuf,
    },
    PathTraversal {
        path: String,
        detail: String,
    },
    MissingEntry {
        view_id: String,
        entry: String,
    },
    ViewNotFound {
        view_id: String,
    },
    AssetNotFound {
        view_id: String,
        rel_path: String,
    },
}

impl ViewError {
    fn malformed(path: &Path, field: Option<String>, detail: impl Into<String>) -> Self {
        Self::Malformed {
            path: path.to_path_buf(),
            field,
            detail: detail.into(),
        }
    }
}

impl fmt::Display for ViewError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { path, source } => {
                write!(f, "failed to access {}: {source}", path.display())
            }
            Self::ManifestTooLarge { path, size, max } => write!(
                f,
                "view manifest {} exceeds maximum size ({size} bytes > {max} bytes)",
                path.display()
            ),
            Self::Malformed {
                path,
                field: Some(field),
                detail,
            } => write!(
                f,
                "view manifest {} is malformed: field `{field}`: {detail}",
                path.display()
            ),
            Self::Malformed {
                path,
                field: None,
                detail,
            } => write!(f, "view manifest {} is malformed: {detail}", path.display()),
            Self::UnsupportedSchemaVersion { path, found } => write!(
                f,
                "view manifest {} has unsupported schema_version {found} (expected {REQUIRED_VIEW_SCHEMA_VERSION})",
                path.display()
            ),
            Self::InvalidId { id } => write!(
                f,
                "invalid custom view id {id:?}: must match [a-z0-9][a-z0-9_-]*"
            ),
            Self::SymlinkRejected { path } => write!(
                f,
                "symlink rejected at {}: custom views must use regular files and directories",
                path.display()
            ),
            Self::NotRegularFile { path } => {
                write!(f, "expected regular file at {}", path.display())
            }
            Self::NotDirectory { path } => {
                write!(f, "expected directory at {}", path.display())
            }
            Self::PathTraversal { path, detail } => {
                write!(f, "path traversal rejected for {path:?}: {detail}")
            }
            Self::MissingEntry { view_id, entry } => {
                write!(f, "custom view '{view_id}' is missing entry file {entry:?}")
            }
            Self::ViewNotFound { view_id } => {
                write!(f, "custom view '{view_id}' not found")
            }
            Self::AssetNotFound { view_id, rel_path } => {
                write!(
                    f,
                    "asset {rel_path:?} not found in custom view '{view_id}'"
                )
            }
        }
    }
}

impl std::error::Error for ViewError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io { source, .. } => Some(source),
            _ => None,
        }
    }
}

/// Returns `true` when `id` matches `[a-z0-9][a-z0-9_-]*`.
pub fn is_valid_view_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// Validates that `rel_path` is a clean, relative path contained within a view directory.
pub fn validate_relative_asset_path(rel_path: &str) -> Result<(), ViewError> {
    if rel_path.trim().is_empty() {
        return Err(ViewError::PathTraversal {
            path: rel_path.to_string(),
            detail: "path must not be empty".into(),
        });
    }
    if rel_path.chars().any(|c| c.is_control() || c == '\\') {
        return Err(ViewError::PathTraversal {
            path: rel_path.to_string(),
            detail: "must not contain backslashes or control characters".into(),
        });
    }
    if rel_path.starts_with('/') || has_windows_drive_prefix(rel_path) {
        return Err(ViewError::PathTraversal {
            path: rel_path.to_string(),
            detail: "must be relative, not absolute".into(),
        });
    }
    if rel_path.starts_with('~') {
        return Err(ViewError::PathTraversal {
            path: rel_path.to_string(),
            detail: "must not start with '~'".into(),
        });
    }
    for component in rel_path.split('/') {
        if component.is_empty() || component == "." || component == ".." {
            return Err(ViewError::PathTraversal {
                path: rel_path.to_string(),
                detail: "must not contain empty, '.', or '..' components".into(),
            });
        }
    }
    Ok(())
}

fn has_windows_drive_prefix(value: &str) -> bool {
    let mut chars = value.chars();
    matches!(
        (chars.next(), chars.next()),
        (Some(letter), Some(':')) if letter.is_ascii_alphabetic()
    )
}

/// Parse and validate a `view.yaml` manifest string.
pub fn parse_view_manifest(
    path: &Path,
    expected_id: &str,
    yaml_text: &str,
) -> Result<CustomViewManifest, ViewError> {
    if yaml_text.trim().is_empty() {
        return Err(ViewError::malformed(
            path,
            Some("schema_version".into()),
            "required",
        ));
    }
    let root =
        parse(yaml_text, false).map_err(|err| ViewError::malformed(path, None, err.to_string()))?;
    let entries = root
        .map_entries()
        .ok_or_else(|| ViewError::malformed(path, None, "expected a YAML mapping"))?;

    let mut schema_version: Option<u32> = None;
    let mut id: Option<String> = None;
    let mut title: Option<String> = None;
    let mut description: Option<String> = None;
    let mut icon: Option<String> = None;
    let mut entry: Option<String> = None;
    let mut layout: Option<CustomViewLayout> = None;
    let mut default_preset: Option<String> = None;

    for (key, value) in entries {
        match key.as_str() {
            "schema_version" => {
                let raw = expect_non_empty_scalar(path, "schema_version", value)?;
                let ver: u32 = raw.parse().map_err(|_| {
                    ViewError::malformed(
                        path,
                        Some("schema_version".into()),
                        format!("expected an integer, found {raw:?}"),
                    )
                })?;
                if ver != REQUIRED_VIEW_SCHEMA_VERSION {
                    return Err(ViewError::UnsupportedSchemaVersion {
                        path: path.to_path_buf(),
                        found: ver,
                    });
                }
                schema_version = Some(ver);
            }
            "id" => {
                let val = expect_non_empty_scalar(path, "id", value)?;
                if !is_valid_view_id(&val) {
                    return Err(ViewError::InvalidId { id: val });
                }
                if val != expected_id {
                    return Err(ViewError::malformed(
                        path,
                        Some("id".into()),
                        format!("must match directory name {expected_id:?} (found {val:?})"),
                    ));
                }
                id = Some(val);
            }
            "title" => {
                title = Some(expect_non_empty_scalar(path, "title", value)?);
            }
            "description" => {
                description = Some(expect_string(path, "description", value)?);
            }
            "icon" => {
                icon = Some(expect_non_empty_scalar(path, "icon", value)?);
            }
            "entry" => {
                let val = expect_non_empty_scalar(path, "entry", value)?;
                validate_relative_asset_path(&val)?;
                entry = Some(val);
            }
            "layout" => {
                let raw = expect_non_empty_scalar(path, "layout", value)?;
                let parsed = CustomViewLayout::parse(&raw).ok_or_else(|| {
                    ViewError::malformed(
                        path,
                        Some("layout".into()),
                        format!("expected \"hybrid\" or \"full\", found {raw:?}"),
                    )
                })?;
                layout = Some(parsed);
            }
            "default_preset" => {
                default_preset = Some(expect_non_empty_scalar(path, "default_preset", value)?);
            }
            _ => {
                return Err(ViewError::malformed(
                    path,
                    Some(key.clone()),
                    "unknown field",
                ));
            }
        }
    }

    let schema_version = schema_version
        .ok_or_else(|| ViewError::malformed(path, Some("schema_version".into()), "required"))?;
    let id = id.ok_or_else(|| ViewError::malformed(path, Some("id".into()), "required"))?;
    let title = title.unwrap_or_else(|| id.clone());
    let entry = entry.unwrap_or_else(|| DEFAULT_VIEW_ENTRY.to_string());
    let layout = layout.unwrap_or_default();

    Ok(CustomViewManifest {
        schema_version,
        id,
        title,
        description,
        icon,
        entry,
        layout,
        default_preset,
    })
}

fn expect_string(path: &Path, field: &str, value: &YamlNode) -> Result<String, ViewError> {
    match value {
        YamlNode::Scalar(text) => Ok(text.clone()),
        _ => Err(ViewError::malformed(
            path,
            Some(field.into()),
            "expected a string",
        )),
    }
}

fn expect_non_empty_scalar(
    path: &Path,
    field: &str,
    value: &YamlNode,
) -> Result<String, ViewError> {
    let text = expect_string(path, field, value)?;
    if text.trim().is_empty() {
        return Err(ViewError::malformed(
            path,
            Some(field.into()),
            "must not be empty",
        ));
    }
    Ok(text)
}

fn ensure_dir_no_symlink(path: &Path) -> Result<bool, ViewError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(source) if source.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(source) => {
            return Err(ViewError::Io {
                path: path.to_path_buf(),
                source,
            })
        }
    };
    if meta.file_type().is_symlink() {
        return Err(ViewError::SymlinkRejected {
            path: path.to_path_buf(),
        });
    }
    if !meta.is_dir() {
        return Err(ViewError::NotDirectory {
            path: path.to_path_buf(),
        });
    }
    Ok(true)
}

fn ensure_views_root(project_root: &Path) -> Result<Option<PathBuf>, ViewError> {
    let config_dir = project_root.join(PROJECT_CONFIG_DIRECTORY_NAME);
    if !ensure_dir_no_symlink(&config_dir)? {
        return Ok(None);
    }
    let views_dir = config_dir.join(VIEWS_DIR);
    if !ensure_dir_no_symlink(&views_dir)? {
        return Ok(None);
    }
    Ok(Some(views_dir))
}

fn resolve_contained_file(
    view_dir: &Path,
    view_id: &str,
    rel_path: &str,
) -> Result<PathBuf, ViewError> {
    validate_relative_asset_path(rel_path)?;
    let components: Vec<&str> = rel_path.split('/').collect();
    let mut current = view_dir.to_path_buf();

    for (idx, comp) in components.iter().enumerate() {
        current = current.join(comp);
        let is_last = idx + 1 == components.len();
        let meta = match fs::symlink_metadata(&current) {
            Ok(m) => m,
            Err(source) if source.kind() == io::ErrorKind::NotFound => {
                return Err(ViewError::AssetNotFound {
                    view_id: view_id.to_string(),
                    rel_path: rel_path.to_string(),
                });
            }
            Err(source) => {
                return Err(ViewError::Io {
                    path: current,
                    source,
                });
            }
        };
        if meta.file_type().is_symlink() {
            return Err(ViewError::SymlinkRejected { path: current });
        }
        if is_last {
            if !meta.is_file() {
                return Err(ViewError::NotRegularFile { path: current });
            }
        } else if !meta.is_dir() {
            return Err(ViewError::NotDirectory { path: current });
        }
    }

    let canon_dir = fs::canonicalize(view_dir).map_err(|source| ViewError::Io {
        path: view_dir.to_path_buf(),
        source,
    })?;
    let canon_file = fs::canonicalize(&current).map_err(|source| ViewError::Io {
        path: current.clone(),
        source,
    })?;
    if !canon_file.starts_with(&canon_dir) {
        return Err(ViewError::PathTraversal {
            path: rel_path.to_string(),
            detail: "resolved path escapes view directory".into(),
        });
    }

    Ok(current)
}

fn load_view_manifest_from_dir(
    view_dir: &Path,
    dir_name: &str,
) -> Result<CustomViewManifest, ViewError> {
    if !is_valid_view_id(dir_name) {
        return Err(ViewError::InvalidId {
            id: dir_name.to_string(),
        });
    }
    let manifest_path = view_dir.join(VIEW_MANIFEST_FILE);
    let meta = fs::symlink_metadata(&manifest_path).map_err(|source| ViewError::Io {
        path: manifest_path.clone(),
        source,
    })?;
    if meta.file_type().is_symlink() {
        return Err(ViewError::SymlinkRejected {
            path: manifest_path,
        });
    }
    if !meta.is_file() {
        return Err(ViewError::NotRegularFile {
            path: manifest_path,
        });
    }
    if meta.len() > MAX_VIEW_MANIFEST_BYTES {
        return Err(ViewError::ManifestTooLarge {
            path: manifest_path,
            size: meta.len(),
            max: MAX_VIEW_MANIFEST_BYTES,
        });
    }
    let text = fs::read_to_string(&manifest_path).map_err(|source| ViewError::Io {
        path: manifest_path.clone(),
        source,
    })?;
    let manifest = parse_view_manifest(&manifest_path, dir_name, &text)?;

    match resolve_contained_file(view_dir, dir_name, &manifest.entry) {
        Ok(_) => Ok(manifest),
        Err(ViewError::AssetNotFound { .. }) => Err(ViewError::MissingEntry {
            view_id: dir_name.to_string(),
            entry: manifest.entry,
        }),
        Err(err) => Err(err),
    }
}

/// An entry under `.raw-viewer/views/` that the listing did not return.
#[derive(Debug)]
pub struct SkippedEntry {
    /// File or folder name inside `.raw-viewer/views/`.
    pub name: String,
    /// Human-readable reason for a diagnostic line.
    pub reason: String,
    /// Set for a broken view (bad manifest, symlink, unreadable). `None` for a stray
    /// entry (a loose file, or a folder without `view.yaml`), which is ignored.
    pub error: Option<ViewError>,
}

/// Result of a lenient listing: every valid view, plus each entry that was skipped.
#[derive(Debug)]
pub struct CustomViewListing {
    pub views: Vec<CustomViewSummary>,
    pub skipped: Vec<SkippedEntry>,
}

fn stray_entry(name: String, reason: &str) -> SkippedEntry {
    SkippedEntry {
        name,
        reason: reason.to_string(),
        error: None,
    }
}

fn broken_entry(name: String, error: ViewError) -> SkippedEntry {
    SkippedEntry {
        name,
        reason: error.to_string(),
        error: Some(error),
    }
}

/// Discover all custom views under `<project_root>/.raw-viewer/views/`, skipping
/// entries that are not valid views. A stray entry is ignored; a broken view is
/// reported in `skipped` and does not hide the other views. Only a failure to read
/// `views/` itself returns `Err`.
pub fn list_custom_views_report(project_root: &Path) -> Result<CustomViewListing, ViewError> {
    let Some(views_dir) = ensure_views_root(project_root)? else {
        return Ok(CustomViewListing {
            views: Vec::new(),
            skipped: Vec::new(),
        });
    };

    let entries = fs::read_dir(&views_dir).map_err(|source| ViewError::Io {
        path: views_dir.clone(),
        source,
    })?;

    let mut listing = CustomViewListing {
        views: Vec::new(),
        skipped: Vec::new(),
    };
    for entry in entries {
        let entry = entry.map_err(|source| ViewError::Io {
            path: views_dir.clone(),
            source,
        })?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(source) => {
                listing
                    .skipped
                    .push(broken_entry(name, ViewError::Io { path, source }));
                continue;
            }
        };
        if meta.file_type().is_symlink() {
            listing
                .skipped
                .push(broken_entry(name, ViewError::SymlinkRejected { path }));
            continue;
        }
        if !meta.is_dir() {
            // OS metadata such as .DS_Store, and loose files, are not views.
            if !name.starts_with('.') {
                listing.skipped.push(stray_entry(name, "not a folder"));
            }
            continue;
        }
        let manifest_missing = fs::symlink_metadata(path.join(VIEW_MANIFEST_FILE))
            .is_err_and(|source| source.kind() == io::ErrorKind::NotFound);
        if manifest_missing {
            listing
                .skipped
                .push(stray_entry(name, "no view.yaml in this folder"));
            continue;
        }
        match load_view_manifest_from_dir(&path, &name) {
            Ok(manifest) => listing
                .views
                .push(CustomViewSummary::from_manifest(manifest, &name)),
            Err(err) => listing.skipped.push(broken_entry(name, err)),
        }
    }

    listing.views.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(listing)
}

/// Discover and validate all custom views under `<project_root>/.raw-viewer/views/`.
///
/// Stray entries are ignored and broken views are skipped, so the valid views still
/// load. The call fails only when no view is valid and a broken view was found; it
/// then returns that view's error. Use [`list_custom_views_report`] to see every
/// skipped entry.
pub fn list_custom_views(project_root: &Path) -> Result<Vec<CustomViewSummary>, ViewError> {
    let listing = list_custom_views_report(project_root)?;
    if listing.views.is_empty() {
        if let Some(error) = listing.skipped.into_iter().find_map(|s| s.error) {
            return Err(error);
        }
    }
    Ok(listing.views)
}

/// Load an asset file strictly contained inside `<project_root>/.raw-viewer/views/<view_id>/`.
pub fn load_custom_view_asset(
    project_root: &Path,
    view_id: &str,
    rel_path: &str,
) -> Result<Vec<u8>, ViewError> {
    if !is_valid_view_id(view_id) {
        return Err(ViewError::InvalidId {
            id: view_id.to_string(),
        });
    }
    validate_relative_asset_path(rel_path)?;

    let Some(views_dir) = ensure_views_root(project_root)? else {
        return Err(ViewError::ViewNotFound {
            view_id: view_id.to_string(),
        });
    };

    let view_dir = views_dir.join(view_id);
    if !ensure_dir_no_symlink(&view_dir)? {
        return Err(ViewError::ViewNotFound {
            view_id: view_id.to_string(),
        });
    }

    // Ensure the view itself has a valid manifest before serving any assets.
    let _ = load_view_manifest_from_dir(&view_dir, view_id)?;
    let asset_path = resolve_contained_file(&view_dir, view_id, rel_path)?;
    fs::read(&asset_path).map_err(|source| ViewError::Io {
        path: asset_path,
        source,
    })
}

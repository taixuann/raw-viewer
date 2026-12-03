# Implementation Plan: Project-Specific Custom Views (`.raw-viewer/views/`) with Hybrid JS Bridge

## Goal

Support project-specific domain UIs under `<project>/.raw-viewer/views/<id>/` (`view.yaml` + `index.html`) rendered inside RawView's desktop shells (macOS `WKWebView` and Tauri WebView), bridged via `window.rawview` to RawView's Rust `core/` data/grammar/profile engine and native `PlotRenderingEngine` (`nature-single` and all `ScientificPreset` / `figrecipe` presets).

## Invariants & Constraints

1. **Storage Invariant (`AGENTS.md`, `docs/config-and-paths.md`)**: Rust `core/` strictly never writes inside `<project>`. Custom view manifests and assets are read-only inputs under `<project>/.raw-viewer/views/<id>/`.
2. **Read-Only Raw Data (`AGENTS.md`)**: Raw scientific data files under `data_root` are strictly read-only and immutable.
3. **Symlink & Path Containment**: `.raw-viewer` is in `VIEWER_METADATA_NAMESPACES` (`core/src/paths.rs`) and `ProjectSettingsStore.viewerMetadataNamespaces` (`apps/macos/Sources/RawViewCore/Storage/ProjectSettings.swift`). Both Rust `core/` and Swift `RawViewCore` must reject symlinked `.raw-viewer/views` directories, symlinked view files, non-regular files, and `..` path traversal outside `<project>/.raw-viewer/views/<id>/`.
4. **Schema Version**: `config.yaml` requires `schema_version: 1` (`ProjectConfig::REQUIRED_SCHEMA_VERSION` in `core/src/config.rs`). `view.yaml` manifests also require `schema_version: 1`.
5. **Offline & Origin Isolation**: Custom views load local assets only (no remote `http(s):` fetches or arbitrary filesystem access).

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│ RawViewShell (apps/macos/Sources/RawViewApp/RawViewApp.swift)           │
│                                                                         │
│  ┌──────────────────────┐   window.rawview    ┌──────────────────────┐  │
│  │ CustomViewWebView    │ ◄─────────────────► │ Native Plot Pane     │  │
│  │ (WKWebView)          │   selectTraces()    │ (ProjectGallery /    │  │
│  │                      │   files()           │  ExplorerCenterPlot) │  │
│  │ Domain UI:           │   readTrace()       │                      │  │
│  │ - Crossbar 6x6       │   renderPlot()      │ PlotRenderingEngine  │  │
│  │ - Lineage / Grouping │                     │ ScientificPreset     │  │
│  └──────────┬───────────┘                     │ (nature-single, etc.)│  │
│             │                                 └──────────┬───────────┘  │
└─────────────┼────────────────────────────────────────────┼──────────────┘
              │                                            │
              ▼                                            ▼
     RawViewCore / Rust `core/` (`Explorer`, `ProjectConfig`, `NormalizedMeasurement`)
```

### 1. Project-Local View Layout & Manifest

Views live at `<project>/.raw-viewer/views/<id>/`:

- `view.yaml` (required, `schema_version: 1`, max 64 KiB):
  ```yaml
  schema_version: 1
  id: crossbar-6x6
  title: "Crossbar 6x6"
  icon: "square.grid.3x3"        # optional SF Symbol / icon hint
  entry: "index.html"            # relative to view directory, default "index.html"
  layout: "hybrid"               # "hybrid" (left WebView + right native plot) | "full"
  default_preset: "nature-single" # optional ScientificPreset id override
  ```
- `index.html` (and optional relative `.js`/`.css`/`.svg` assets contained strictly within `<project>/.raw-viewer/views/<id>/`).
- **Config Registration (`config.yaml`)**:
  - Directory discovery automatically finds valid `<project>/.raw-viewer/views/<id>/view.yaml` entries.
  - `ProjectConfig.explorer_views` (`core/src/config.rs`, currently `Vec<String>`) and `ProjectConfig.default_view` can reference a custom view `id` (e.g., `explorer_views: [crossbar-6x6]` or `default_view: crossbar-6x6`) to control ordering and default selection.
  - In Swift `ProjectSettings` (`apps/macos/Sources/RawViewCore/Storage/ProjectSettings.swift`), `explorerViews` currently decodes `{grammar_id, variable}` objects (`ExplorerViewDefinition`). Extend `ProjectSettings` so `explorer_views` accepts both `{grammar_id, variable}` objects and string custom-view IDs (or `custom_views: [String]`), and allow `default_view` to reference a discovered custom view ID while keeping `"tree"` as default.

### 2. `window.rawview` JavaScript Bridge Contract

Injected into the WebView before page scripts execute:

| Method | Signature | Behavior |
| --- | --- | --- |
| `files()` | `() => Promise<CustomViewFileItem[]>` | Returns inventory from `Explorer::inventory()` enriched with extracted grammar tokens (`FilenameGrammar`) and profile match status (`MatchOutcome` / `SourceInspection`) so views can group by `row`, `col`, `sample`, `device`, etc. |
| `readTrace(path)` | `(path: string) => Promise<NormalizedMeasurementJSON>` | Validates `path` is a project-relative source under `data_root` and returns `NormalizedMeasurement::to_golden_json()` (`contract_version: 1`, `channels`, `metadata_sections`, `provenance`, `source`, `view`, `warnings`). |
| `selectTraces(paths, options?)` | `(paths: string[], options?: { preset?: string; focused?: string }) => Promise<void>` | Maps relative `paths` to `RawSource.id` and calls `RawViewModel.updateSelection(...)` on macOS (or Tauri plot state), driving the native right-hand `ProjectGallery` / `PlotRenderingEngine` pane with `nature-single` and all `ScientificPreset` presets, axis overrides, and `FigureExporter`. |
| `renderPlot(spec)` *(optional)* | `(spec: { paths: string[]; preset?: string; x?: string; y?: string[] }) => Promise<void>` | Convenience wrapper that selects traces and applies `ScientificPreset` / `AxisOverride` on the native plot pane. |
| `getContext()` | `() => Promise<{ projectName: string; dataRoot: string; activeViewId: string; defaultPreset: string; selectedPaths: string[] }>` | Returns current project and selection metadata. |
| `onSelectionChanged(cb)` | `(cb: (paths: string[]) => void) => () => void` | Subscribes to native selection changes (e.g., when user clicks in Inspector or Gallery). |

---

## Phased Implementation Plan

### Phase 1: Core Discovery, Manifest & Security in `core/`

**Owned files (planned)**:
- `core/src/paths.rs`
- `core/src/views.rs` (new)
- `core/src/lib.rs`
- `core/src/explorer/mod.rs`
- `core/src/config.rs`
- `core/tests/custom_views.rs` (new)
- `apps/cli/src/main.rs` (optional `raw-viewer views list --json` subcommand)

**Tasks**:
1. **Path Constant**: Add `pub const VIEWS_DIR: &str = "views";` to `core/src/paths.rs`.
2. **Manifest Parser (`core/src/views.rs`)**:
   - Define `CustomViewLayout` (`Hybrid`, `Full`), `CustomViewManifest` (`schema_version`, `id`, `title`, `icon`, `entry`, `layout`, `default_preset`), `CustomViewSummary`, and `ViewError` (malformed YAML, unsupported `schema_version`, invalid `id`, symlink rejected, path escape, missing `entry`).
   - Validate `id` against `[a-z0-9][a-z0-9_-]*` and verify `entry` is a relative path with no `..` components.
   - Enforce no-symlink and regular-file checks on `.raw-viewer`, `.raw-viewer/views`, `.raw-viewer/views/<id>`, `view.yaml`, and `entry` (matching `core/tests/project_layout_write_ban.rs` read-only invariant).
3. **Explorer Facade (`core/src/explorer/mod.rs`)**:
   - Add `Explorer::list_custom_views(&self) -> Result<Vec<CustomViewSummary>, ExplorerError>`.
   - Add `Explorer::load_custom_view_asset(&self, view_id: &str, rel_path: &str) -> Result<Vec<u8>, ExplorerError>` with canonical containment inside `<project>/.raw-viewer/views/<view_id>/`.
   - Extend `ProjectSummary` (or add a dedicated method) if needed for UI discovery.
4. **Config Integration (`core/src/config.rs`)**:
   - Allow `explorer_views` and `default_view` to reference discovered custom view IDs; add unit tests for valid and malformed manifests.

**Phase 1 Verification**:
- `cargo fmt --check`
- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo test --workspace` (including `core/tests/custom_views.rs` and `core/tests/project_layout_write_ban.rs`)

---

### Phase 2: macOS `WKWebView` + `window.rawview` Bridge + Hybrid Plot Pane

**Owned files (planned)**:
- `apps/macos/Sources/RawViewCore/Storage/ProjectSettings.swift`
- `apps/macos/Sources/RawViewCore/Discovery/CustomViewManifest.swift` (new)
- `apps/macos/Sources/RawViewApp/Explorer/CustomViewWebContainer.swift` (new)
- `apps/macos/Sources/RawViewApp/Explorer/ExplorerSidebarView.swift`
- `apps/macos/Sources/RawViewApp/RawViewApp.swift`
- `apps/macos/Tests/RawViewCoreTests/CustomViewTests.swift` (new)

**Tasks**:
1. **Swift Manifest & Settings (`RawViewCore`)**:
   - Add `CustomViewManifest` & `CustomViewDiscovery` in `RawViewCore` using `SecureFile.firstSymlinkedComponent` and `SecureFile.openVerified` to mirror Phase 1's security checks.
   - Update `ProjectSettingsStore` (`ProjectSettings.swift`) so `explorer_views` supports custom view IDs alongside `{grammar_id, variable}` entries, and `default_view` accepts discovered custom view IDs.
2. **WKWebView Container & Scheme Handler (`RawViewApp`)**:
   - Implement `CustomViewWebContainer: NSViewRepresentable` importing `WebKit` (`WKWebView`, `WKUserContentController`, `WKScriptMessageHandler`, `WKURLSchemeHandler`).
   - Serve `<project>/.raw-viewer/views/<id>/` through a custom `rawview-view://` `WKURLSchemeHandler` that strictly resolves files within the view directory (rejecting symlinks and `..`, denying external network requests).
   - Inject `window.rawview` bootstrap script at `WKUserScriptInjectionTime.atDocumentStart`, bridging async `Promise` calls over `window.webkit.messageHandlers.rawview` with request-ID correlation.
3. **Bridge Handlers & Native Plot Integration (`RawViewModel` / `RawViewShell`)**:
   - `files()` returns `[RawSource]` + `SourceInspection` tokens/profile match status.
   - `readTrace(path)` resolves `RawSource` and returns `NormalizedMeasurement` JSON (`contract_version: 1` compatible).
   - `selectTraces(paths, options)` updates `RawViewModel.updateSelection(...)` on `@MainActor`, immediately driving `galleryPane` (`ProjectGallery` / `ExplorerCenterPlotView` -> `PlotRenderingEngine` with `nature-single` and all `ScientificPreset` presets).
   - Update `RawViewShell` (`HSplitView` in `RawViewApp.swift`) and `ProjectSourcesSidebar` (`ExplorerSidebarView.swift`) to list discovered custom views in the view switcher and swap `sidebarPane` (or left/center split) to `CustomViewWebContainer` when a `hybrid` custom view is active, keeping `galleryPane` (`PlotRenderingEngine`) and `inspector` (`ExplorerInspectorView`) live on the right.

**Phase 2 Verification**:
- `./apps/macos/Scripts/check_core.sh`
- `swift test --package-path apps/macos --filter CustomViewTests` (or Xcode test runner when Swift Testing is configured)

---

### Phase 3: Tauri Parity & Cross-Platform Verification

**Owned files (planned)**:
- `apps/tauri/src-tauri/src/main.rs`
- `apps/tauri/ui/rawview-bridge.js` (new)
- `apps/tauri/ui/index.html`
- `apps/tauri/ui/main.js`

**Tasks**:
1. **Tauri Commands (`apps/tauri/src-tauri/src/main.rs`)**:
   - Add `#[tauri::command] fn list_custom_views(root: String) -> Result<Vec<CustomViewSummary>, String>`.
   - Add `#[tauri::command] fn read_custom_view_asset(root: String, view_id: String, rel_path: String) -> Result<String, String>` (or binary/MIME response via Tauri custom protocol).
   - Reuse existing `inventory`, `inspect`, and `load_measurement` commands for `window.rawview`.
2. **Tauri `window.rawview` Shim (`apps/tauri/ui/`)**:
   - Provide `rawview-bridge.js` implementing `window.rawview.{files, readTrace, selectTraces, renderPlot, getContext}` over `window.__TAURI__.core.invoke`, keeping the exact same JS API contract as macOS `WKWebView`.
3. **Tauri Integration Tests**:
   - Add Rust unit tests in `apps/tauri/src-tauri/src/main.rs` (`mod tests`) verifying `list_custom_views` and `read_custom_view_asset` against a fixture project with `.raw-viewer/views/`.

**Phase 3 Verification**:
- `cargo fmt --check`
- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo test --workspace`
- `./Scripts/pre_push.sh`

---

## Acceptance Cases

| ID | Case | Expected Outcome | Verification |
| --- | --- | --- | --- |
| `AC-1` | Valid view discovery | `<project>/.raw-viewer/views/crossbar-6x6/view.yaml` (`schema_version: 1`) + `index.html` discovered by `Explorer::list_custom_views` and Swift `CustomViewDiscovery`. | `core/tests/custom_views.rs`, `CustomViewTests.swift` |
| `AC-2` | Missing or invalid `schema_version` | `view.yaml` without `schema_version: 1` returns typed `ViewError` (no silent fallback). | `core/tests/custom_views.rs` |
| `AC-3` | Symlink & path traversal refusal | Symlinked `.raw-viewer/views`, symlinked `view.yaml`/`index.html`, or `../` in `entry` or `load_custom_view_asset` is rejected. | `core/tests/custom_views.rs`, `CustomViewTests.swift` |
| `AC-4` | Storage invariant preserved | Discovering/loading custom views performs zero writes under `<project>`. | `core/tests/project_layout_write_ban.rs` |
| `AC-5` | `window.rawview.files()` & `readTrace()` | Returns inventory with grammar tokens and `NormalizedMeasurement` JSON (`contract_version: 1`) for valid relative paths; rejects paths outside `data_root`. | `CustomViewTests.swift`, `apps/tauri/src-tauri/src/main.rs` tests |
| `AC-6` | `window.rawview.selectTraces(paths)` hybrid plot | Selecting traces from the WebView updates `RawViewModel.selectedSourceIDs` and renders them in `ProjectGallery` / `PlotRenderingEngine` using `nature-single` (or configured `default_preset`). | `CustomViewTests.swift` + manual macOS app smoke check |
| `AC-7` | Tauri parity | `apps/tauri` `list_custom_views` and `read_custom_view_asset` match `core/` behavior on fixture workspaces. | `cargo test --workspace` |

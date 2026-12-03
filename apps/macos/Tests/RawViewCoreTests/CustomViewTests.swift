import Foundation
import Testing
@testable import RawViewCore

private func makeCustomViewProject(_ files: [String: String] = [:]) throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("rawview-cv-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    for (relativePath, body) in files {
        let url = root.appendingPathComponent(relativePath)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(body.utf8).write(to: url)
    }
    return root
}

// MARK: - AC-1: Valid custom view discovery & ProjectSettings integration

@Test func customViewDiscoveryFindsValidHybridAndFullViews() throws {
    let root = try makeCustomViewProject([
        "data/raw/sample.csv": "V,I\n0,0\n",
        ".raw-viewer/views/crossbar-6x6/view.yaml": """
        schema_version: 1
        id: crossbar-6x6
        title: "Crossbar 6x6"
        icon: "square.grid.3x3"
        entry: "index.html"
        layout: "hybrid"
        default_preset: "nature-single"
        """,
        ".raw-viewer/views/crossbar-6x6/index.html": "<html><body>Crossbar</body></html>",
        ".raw-viewer/views/crossbar-6x6/assets/app.js": "console.log('ok');",
        ".raw-viewer/views/summary-full/view.yaml": """
        schema_version: 1
        id: summary-full
        title: "Summary"
        layout: "full"
        """,
        ".raw-viewer/views/summary-full/index.html": "<html><body>Full</body></html>"
    ])
    defer { try? FileManager.default.removeItem(at: root) }

    let views = try CustomViewDiscovery.discover(projectRoot: root)
    #expect(views.count == 2)
    #expect(views[0].id == "crossbar-6x6")
    #expect(views[0].manifest.title == "Crossbar 6x6")
    #expect(views[0].manifest.icon == "square.grid.3x3")
    #expect(views[0].manifest.entry == "index.html")
    #expect(views[0].manifest.layout == .hybrid)
    #expect(views[0].manifest.defaultPreset == "nature-single")
    #expect(views[1].id == "summary-full")
    #expect(views[1].manifest.layout == .full)

    let assetData = try CustomViewDiscovery.loadAsset(viewDirectory: views[0].directoryURL, relativePath: "assets/app.js")
    #expect(String(data: assetData, encoding: .utf8) == "console.log('ok');")
}

@Test func projectSettingsSupportsCustomViewIDsAndDefaultView() throws {
    let root = try makeCustomViewProject([
        "data/raw/sample.csv": "V,I\n0,0\n",
        ".raw-viewer/views/crossbar-6x6/view.yaml": """
        schema_version: 1
        id: crossbar-6x6
        title: "Crossbar 6x6"
        layout: "hybrid"
        """,
        ".raw-viewer/views/crossbar-6x6/index.html": "<html></html>",
        ".raw-viewer/config.yaml": """
        schema_version: 1
        data_root: "data/raw"
        default_view: "crossbar-6x6"
        default_preset: "nature-single"
        explorer_views:
          - grammar_id: "g1"
            variable: "sample"
          - "crossbar-6x6"
        """
    ])
    defer { try? FileManager.default.removeItem(at: root) }

    let loaded = try ProjectSettingsStore.load(projectRoot: root)
    #expect(loaded?.defaultView == "crossbar-6x6")
    #expect(loaded?.explorerViews == [ExplorerViewDefinition(grammarID: "g1", variable: "sample")])
    #expect(loaded?.customViews == ["crossbar-6x6"])

    // Round-trip save and reload preserves both grammar views and custom view IDs.
    if let loaded {
        try ProjectSettingsStore.save(loaded, projectRoot: root)
        let reloaded = try ProjectSettingsStore.load(projectRoot: root)
        #expect(reloaded == loaded)
    }
}

@Test func customViewRejectsMissingOrUnsupportedSchemaVersion() throws {
    let missingVer = try makeCustomViewProject([
        ".raw-viewer/views/bad-view/view.yaml": """
        id: bad-view
        title: "Bad"
        """,
        ".raw-viewer/views/bad-view/index.html": "<html></html>"
    ])
    defer { try? FileManager.default.removeItem(at: missingVer) }
    #expect(throws: CustomViewError.self) {
        try CustomViewDiscovery.discover(projectRoot: missingVer)
    }

    let wrongVer = try makeCustomViewProject([
        ".raw-viewer/views/bad-ver/view.yaml": """
        schema_version: 2
        id: bad-ver
        title: "Bad Ver"
        """,
        ".raw-viewer/views/bad-ver/index.html": "<html></html>"
    ])
    defer { try? FileManager.default.removeItem(at: wrongVer) }
    #expect(throws: CustomViewError.unsupportedSchemaVersion(2)) {
        try CustomViewDiscovery.discover(projectRoot: wrongVer)
    }
}

// MARK: - AC-3: Symlink & path traversal refusal

@Test func customViewRejectsSymlinksAndPathTraversal() throws {
    // 1. Symlinked .raw-viewer/views directory
    let symViewsRoot = try makeCustomViewProject([
        "outside/crossbar/view.yaml": "schema_version: 1\nid: crossbar\ntitle: Crossbar\n",
        "outside/crossbar/index.html": "<html></html>"
    ])
    defer { try? FileManager.default.removeItem(at: symViewsRoot) }
    let rawViewerDir = symViewsRoot.appendingPathComponent(".raw-viewer")
    try FileManager.default.createDirectory(at: rawViewerDir, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(
        at: rawViewerDir.appendingPathComponent("views"),
        withDestinationURL: symViewsRoot.appendingPathComponent("outside")
    )
    #expect(throws: CustomViewError.self) {
        try CustomViewDiscovery.discover(projectRoot: symViewsRoot)
    }

    // 2. Symlinked index.html entry
    let symEntryRoot = try makeCustomViewProject([
        "secret.txt": "secret",
        ".raw-viewer/views/sym-entry/view.yaml": "schema_version: 1\nid: sym-entry\ntitle: Sym\n"
    ])
    defer { try? FileManager.default.removeItem(at: symEntryRoot) }
    let viewDir = symEntryRoot.appendingPathComponent(".raw-viewer/views/sym-entry")
    try FileManager.default.createSymbolicLink(
        at: viewDir.appendingPathComponent("index.html"),
        withDestinationURL: symEntryRoot.appendingPathComponent("secret.txt")
    )
    #expect(throws: CustomViewError.self) {
        try CustomViewDiscovery.discover(projectRoot: symEntryRoot)
    }

    // 3. Traversal in entry and loadAsset
    let traversalRoot = try makeCustomViewProject([
        "secret.txt": "secret",
        ".raw-viewer/views/esc/view.yaml": "schema_version: 1\nid: esc\ntitle: Esc\nentry: \"../../../secret.txt\"\n",
        ".raw-viewer/views/ok/view.yaml": "schema_version: 1\nid: ok\ntitle: OK\n",
        ".raw-viewer/views/ok/index.html": "<html></html>"
    ])
    defer { try? FileManager.default.removeItem(at: traversalRoot) }
    #expect(throws: CustomViewError.self) {
        try CustomViewDiscovery.discover(projectRoot: traversalRoot)
    }

    let okViewDir = traversalRoot.appendingPathComponent(".raw-viewer/views/ok")
    #expect(throws: CustomViewError.pathEscape("../view.yaml")) {
        try CustomViewDiscovery.loadAsset(viewDirectory: okViewDir, relativePath: "../view.yaml")
    }
    #expect(throws: CustomViewError.pathEscape("/etc/passwd")) {
        try CustomViewDiscovery.loadAsset(viewDirectory: okViewDir, relativePath: "/etc/passwd")
    }
}

// MARK: - AC-5: window.rawview.files() & readTrace() contract

@Test func customViewBridgeFilesAndReadTraceContract() throws {
    let root = try makeCustomViewProject([
        "data/raw/R1_C1_IV.csv": "Voltage,Current\n0.0,0.0\n1.0,0.01\n",
        "outside.csv": "Voltage,Current\n0.0,0.0\n"
    ])
    defer { try? FileManager.default.removeItem(at: root) }

    let dataRoot = root.appendingPathComponent("data/raw")
    let validSource = RawSource(
        relativePath: "R1_C1_IV.csv",
        url: dataRoot.appendingPathComponent("R1_C1_IV.csv"),
        byteSize: 32,
        mtime: 100
    )
    let escapedSource = RawSource(
        relativePath: "../outside.csv",
        url: root.appendingPathComponent("outside.csv"),
        byteSize: 20,
        mtime: 100
    )

    let grammar = FilenameGrammar(
        id: "crossbar-grammar",
        name: "Crossbar",
        template: "{row}_{col}_{mode}.csv",
        fields: [
            GrammarField(name: "row"),
            GrammarField(name: "col"),
            GrammarField(name: "mode")
        ]
    )
    let inspection = SourceInspection(
        source: "R1_C1_IV.csv",
        size: 32,
        instrumentID: "keithley-2400",
        instrumentName: "Keithley 2400",
        applicationMode: "IV",
        timestamp: nil,
        deviceID: "R1_C1",
        category: nil,
        supportStatus: "supported",
        validationState: "valid",
        readerVersion: "1",
        profileID: "usth/keithley-2400",
        profileHash: nil,
        error: nil
    )

    let items = CustomViewBridgeHelper.buildFileItems(
        sources: [validSource],
        inspections: [validSource.id: inspection],
        grammar: grammar
    )
    #expect(items.count == 1)
    #expect(items[0].relativePath == "R1_C1_IV.csv")
    #expect(items[0].isGrammarMatched == true)
    #expect(items[0].tokens["row"] == "R1")
    #expect(items[0].tokens["col"] == "C1")
    #expect(items[0].tokens["mode"] == "IV")
    #expect(items[0].profileID == "usth/keithley-2400")

    let resolved = try CustomViewBridgeHelper.resolveSource(
        relativePath: "R1_C1_IV.csv",
        in: [validSource, escapedSource],
        dataRoot: dataRoot
    )
    #expect(resolved.id == "R1_C1_IV.csv")

    #expect(throws: CustomViewError.pathEscape("../outside.csv")) {
        try CustomViewBridgeHelper.resolveSource(
            relativePath: "../outside.csv",
            in: [validSource, escapedSource],
            dataRoot: dataRoot
        )
    }

    // Round-trip NormalizedMeasurement JSON encoding (contract_version: 1)
    let sampleJSON = """
    {
      "contract_version": 1,
      "source": { "path": "R1_C1_IV.csv", "sha256": "\(String(repeating: "a", count: 64))" },
      "instrument": { "id": "keithley-2400", "name": "Keithley 2400" },
      "application_mode": "IV",
      "view": { "kind": "xy", "x": "V", "y": ["I"], "preserve_order": true },
      "channels": [
        { "name": "V", "label": "Voltage", "unit": "V", "quantity": "voltage", "values": [0.0, 1.0] },
        { "name": "I", "label": "Current", "unit": "A", "quantity": "current", "values": [0.0, 0.01] }
      ],
      "metadata_sections": [],
      "warnings": [],
      "support_status": "supported",
      "provenance": { "profile_id": "usth/keithley-2400", "variant_id": "iv" }
    }
    """
    let measurement = try NormalizedMeasurement.decode(Data(sampleJSON.utf8))
    let encoded = try CustomViewBridgeHelper.encodeNormalizedMeasurementJSON(measurement)
    let decoded = try NormalizedMeasurement.decode(encoded)
    #expect(decoded.source.path == "R1_C1_IV.csv")
    #expect(decoded.channels.count == 2)
    #expect(decoded.channels[0].values == [0.0, 1.0])
    #expect(decoded.channels[1].values == [0.0, 0.01])
    #expect(decoded.provenance["profile_id"] == "usth/keithley-2400")
}

// MARK: - AC-6: Hybrid plot selection & ScientificPreset resolution

@Test func customViewHybridSelectionAndPresetResolution() throws {
    let presets = ScientificPreset.allCases
    let nature = presets.first(where: { $0.id == "nature-single" })
    #expect(nature == .natureSingle)
    #expect(presets.contains(where: { $0.id == "science-single" }))

    let selected = Set(["b.csv", "a.csv"])
    let focused = OverlaySelection.focused(selected: selected, current: nil)
    #expect(focused == "a.csv")
}

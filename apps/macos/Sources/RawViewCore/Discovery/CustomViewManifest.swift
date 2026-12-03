import Foundation

public enum CustomViewLayout: String, Codable, Sendable, Equatable {
    case hybrid
    case full
}

public struct CustomViewManifest: Sendable, Equatable, Identifiable {
    public let schemaVersion: Int
    public let id: String
    public let title: String
    public let icon: String?
    public let entry: String
    public let layout: CustomViewLayout
    public let defaultPreset: String?
    public let description: String?

    public init(
        schemaVersion: Int = 1,
        id: String,
        title: String,
        icon: String? = nil,
        entry: String = "index.html",
        layout: CustomViewLayout = .hybrid,
        defaultPreset: String? = nil,
        description: String? = nil
    ) {
        self.schemaVersion = schemaVersion
        self.id = id
        self.title = title
        self.icon = icon
        self.entry = entry
        self.layout = layout
        self.defaultPreset = defaultPreset
        self.description = description
    }
}

public struct DiscoveredCustomView: Sendable, Equatable, Identifiable {
    public var id: String { manifest.id }
    public let manifest: CustomViewManifest
    public let directoryURL: URL
    public let entryURL: URL

    public init(manifest: CustomViewManifest, directoryURL: URL, entryURL: URL) {
        self.manifest = manifest
        self.directoryURL = directoryURL
        self.entryURL = entryURL
    }
}

public enum CustomViewError: Error, Equatable, LocalizedError {
    case invalidManifest(String)
    case unsupportedSchemaVersion(Int)
    case invalidViewID(String)
    case symlinkRejected(String)
    case pathEscape(String)
    case missingEntry(String)
    case fileTooLarge(String)
    case ioError(String)

    public var errorDescription: String? {
        switch self {
        case .invalidManifest(let msg): return msg
        case .unsupportedSchemaVersion(let ver): return "Unsupported view.yaml schema_version \(ver); expected 1."
        case .invalidViewID(let id): return "Invalid custom view id \"\(id)\"; must match [a-z0-9][a-z0-9_-]*."
        case .symlinkRejected(let path): return "Symlink rejected in custom view path: \(path)"
        case .pathEscape(let path): return "Path escapes custom view directory: \(path)"
        case .missingEntry(let path): return "Custom view entry file missing: \(path)"
        case .fileTooLarge(let path): return "Custom view file exceeds size limit: \(path)"
        case .ioError(let msg): return msg
        }
    }
}

public struct CustomViewFileItem: Codable, Sendable, Equatable {
    public let id: String
    public let relativePath: String
    public let filename: String
    public let byteSize: Int64
    public let mtime: Int64
    public let tokens: [String: String]
    public let isGrammarMatched: Bool
    public let profileID: String?
    public let instrumentID: String?
    public let applicationMode: String?
    public let supportStatus: String?
    public let validationState: String?
    public let error: String?

    enum CodingKeys: String, CodingKey {
        case id
        case relativePath = "relative_path"
        case filename
        case byteSize = "byte_size"
        case mtime
        case tokens
        case isGrammarMatched = "is_grammar_matched"
        case profileID = "profile_id"
        case instrumentID = "instrument_id"
        case applicationMode = "application_mode"
        case supportStatus = "support_status"
        case validationState = "validation_state"
        case error
    }
}

public enum CustomViewDiscovery {
    public static let maximumManifestBytes = 64 * 1024
    public static let maximumAssetBytes = 32 * 1024 * 1024
    public static let viewsRelativePath = ".raw-viewer/views"

    public static func isValidViewID(_ id: String) -> Bool {
        guard !id.isEmpty, let first = id.unicodeScalars.first else { return false }
        let isFirstValid = (first.value >= 97 && first.value <= 122) || (first.value >= 48 && first.value <= 57)
        guard isFirstValid else { return false }
        return id.unicodeScalars.allSatisfy { s in
            (s.value >= 97 && s.value <= 122) || // a-z
            (s.value >= 48 && s.value <= 57) ||  // 0-9
            s.value == 95 || s.value == 45       // _ or -
        }
    }

    public static func validateRelativePath(_ relPath: String) throws -> [String] {
        guard !relPath.isEmpty else {
            throw CustomViewError.pathEscape("Relative path must not be empty.")
        }
        guard !relPath.hasPrefix("/"), !relPath.contains("\\") else {
            throw CustomViewError.pathEscape(relPath)
        }
        if relPath.count >= 2 {
            let first = relPath[relPath.startIndex]
            let second = relPath[relPath.index(after: relPath.startIndex)]
            if first.isLetter && second == ":" {
                throw CustomViewError.pathEscape(relPath)
            }
        }
        let components = relPath.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        for comp in components {
            if comp.isEmpty || comp == "." || comp == ".." {
                throw CustomViewError.pathEscape(relPath)
            }
        }
        return components
    }

    /// Discovers valid custom views under `<projectRoot>/.raw-viewer/views/<id>/`.
    /// Returns empty array when `.raw-viewer` or `.raw-viewer/views` does not exist.
    /// Rejects symlinks, `..` traversal, missing `schema_version: 1`, and missing entry files.
    public static func discover(projectRoot: URL) throws -> [DiscoveredCustomView] {
        if let symlinked = SecureFile.firstSymlinkedComponent([".raw-viewer", "views"], beneath: projectRoot.path) {
            throw CustomViewError.symlinkRejected(symlinked)
        }
        let viewsDir = projectRoot.appendingPathComponent(viewsRelativePath, isDirectory: true)
        var dirInfo = stat()
        guard lstat(viewsDir.path, &dirInfo) == 0 else {
            if errno == ENOENT || errno == ENOTDIR {
                return []
            }
            throw CustomViewError.ioError("Failed to inspect \(viewsRelativePath): \(String(cString: strerror(errno)))")
        }
        guard (dirInfo.st_mode & S_IFMT) == S_IFDIR else {
            throw CustomViewError.symlinkRejected(viewsRelativePath)
        }

        let children: [String]
        do {
            children = try FileManager.default.contentsOfDirectory(atPath: viewsDir.path).sorted()
        } catch {
            throw CustomViewError.ioError("Failed to list \(viewsRelativePath): \(error.localizedDescription)")
        }

        var discovered: [DiscoveredCustomView] = []
        for child in children {
            if child.hasPrefix(".") { continue }
            if let symlinked = SecureFile.firstSymlinkedComponent([".raw-viewer", "views", child], beneath: projectRoot.path) {
                throw CustomViewError.symlinkRejected(symlinked)
            }
            let viewDir = viewsDir.appendingPathComponent(child, isDirectory: true)
            var childInfo = stat()
            guard lstat(viewDir.path, &childInfo) == 0 else { continue }
            guard (childInfo.st_mode & S_IFMT) == S_IFDIR else { continue }

            let manifestURL = viewDir.appendingPathComponent("view.yaml")
            var yamlInfo = stat()
            guard lstat(manifestURL.path, &yamlInfo) == 0 else {
                if errno == ENOENT { continue }
                throw CustomViewError.ioError("Failed to inspect view.yaml for \(child)")
            }
            guard (yamlInfo.st_mode & S_IFMT) == S_IFREG else {
                throw CustomViewError.symlinkRejected("\(viewsRelativePath)/\(child)/view.yaml")
            }
            guard yamlInfo.st_size <= Int64(maximumManifestBytes) else {
                throw CustomViewError.fileTooLarge("\(viewsRelativePath)/\(child)/view.yaml")
            }
            if let symlinked = SecureFile.firstSymlinkedComponent([".raw-viewer", "views", child, "view.yaml"], beneath: projectRoot.path) {
                throw CustomViewError.symlinkRejected(symlinked)
            }
            let handle: FileHandle
            do {
                handle = try SecureFile.openVerified(resolvedPath: manifestURL.path, beneath: viewDir.path)
            } catch SecureOpenError.symlink(let p) {
                throw CustomViewError.symlinkRejected(p)
            } catch SecureOpenError.escaped(let p) {
                throw CustomViewError.pathEscape(p)
            } catch {
                throw CustomViewError.ioError("Could not open view.yaml for \(child): \(error)")
            }
            defer { try? handle.close() }
            let raw = (try? handle.read(upToCount: maximumManifestBytes + 1)) ?? Data()
            guard raw.count <= maximumManifestBytes else {
                throw CustomViewError.fileTooLarge("\(viewsRelativePath)/\(child)/view.yaml")
            }
            guard let text = String(data: raw, encoding: .utf8) else {
                throw CustomViewError.invalidManifest("\(child)/view.yaml is not valid UTF-8.")
            }

            let manifest = try parseManifest(text: text, expectedID: child)
            let entryComponents = try validateRelativePath(manifest.entry)
            if let symlinked = SecureFile.firstSymlinkedComponent([".raw-viewer", "views", child] + entryComponents, beneath: projectRoot.path) {
                throw CustomViewError.symlinkRejected(symlinked)
            }
            let entryURL = entryComponents.reduce(viewDir) { $0.appendingPathComponent($1) }
            do {
                let entryHandle = try SecureFile.openVerified(resolvedPath: entryURL.path, beneath: viewDir.path)
                try? entryHandle.close()
            } catch SecureOpenError.missing(let p) {
                throw CustomViewError.missingEntry(p)
            } catch SecureOpenError.symlink(let p) {
                throw CustomViewError.symlinkRejected(p)
            } catch SecureOpenError.escaped(let p) {
                throw CustomViewError.pathEscape(p)
            } catch {
                throw CustomViewError.missingEntry(entryURL.path)
            }

            discovered.append(DiscoveredCustomView(manifest: manifest, directoryURL: viewDir, entryURL: entryURL))
        }
        return discovered
    }

    public static func parseManifest(text: String, expectedID: String? = nil) throws -> CustomViewManifest {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw CustomViewError.invalidManifest("view.yaml must not be empty.")
        }
        let root: YAMLNode
        do {
            root = try YAMLParser.parse(text, allowIndentlessSequences: false)
        } catch let err as YAMLParseError {
            throw CustomViewError.invalidManifest("view.yaml parse error: \(err.localizedDescription)")
        } catch {
            throw CustomViewError.invalidManifest("view.yaml could not be parsed.")
        }
        guard let entries = root.mapEntries else {
            throw CustomViewError.invalidManifest("view.yaml must be a YAML mapping.")
        }
        let allowedKeys: Set<String> = [
            "schema_version", "id", "title", "icon", "entry", "layout", "default_preset", "description"
        ]
        for entry in entries where !allowedKeys.contains(entry.key) {
            throw CustomViewError.invalidManifest("Unknown view.yaml key \"\(entry.key)\".")
        }
        guard let versionStr = root.value(for: "schema_version")?.scalarValue,
              let version = Int(versionStr) else {
            throw CustomViewError.invalidManifest("view.yaml requires integer schema_version: 1.")
        }
        guard version == 1 else {
            throw CustomViewError.unsupportedSchemaVersion(version)
        }
        guard let id = root.value(for: "id")?.scalarValue, isValidViewID(id) else {
            throw CustomViewError.invalidViewID(root.value(for: "id")?.scalarValue ?? "")
        }
        if let expectedID, expectedID != id {
            throw CustomViewError.invalidManifest("view.yaml id \"\(id)\" must match directory name \"\(expectedID)\".")
        }
        guard let title = root.value(for: "title")?.scalarValue,
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw CustomViewError.invalidManifest("view.yaml requires a non-empty title.")
        }
        let entryPath = root.value(for: "entry")?.scalarValue ?? "index.html"
        _ = try validateRelativePath(entryPath)

        let layoutStr = root.value(for: "layout")?.scalarValue ?? "hybrid"
        guard let layout = CustomViewLayout(rawValue: layoutStr) else {
            throw CustomViewError.invalidManifest("view.yaml layout must be \"hybrid\" or \"full\"; found \"\(layoutStr)\".")
        }
        let icon = root.value(for: "icon")?.scalarValue
        let defaultPreset = root.value(for: "default_preset")?.scalarValue
        let description = root.value(for: "description")?.scalarValue

        return CustomViewManifest(
            schemaVersion: version,
            id: id,
            title: title,
            icon: icon,
            entry: entryPath,
            layout: layout,
            defaultPreset: defaultPreset,
            description: description
        )
    }

    /// Loads an asset strictly contained within `viewDirectory` without following symlinks.
    public static func loadAsset(viewDirectory: URL, relativePath: String) throws -> Data {
        let components = try validateRelativePath(relativePath)
        if let symlinked = SecureFile.firstSymlinkedComponent(components, beneath: viewDirectory.path) {
            throw CustomViewError.symlinkRejected(symlinked)
        }
        let targetURL = components.reduce(viewDirectory) { $0.appendingPathComponent($1) }
        var info = stat()
        guard lstat(targetURL.path, &info) == 0 else {
            if errno == ENOENT || errno == ENOTDIR {
                throw CustomViewError.missingEntry(relativePath)
            }
            throw CustomViewError.ioError("Failed to inspect asset \(relativePath)")
        }
        guard (info.st_mode & S_IFMT) == S_IFREG else {
            throw CustomViewError.symlinkRejected(relativePath)
        }
        guard info.st_size <= Int64(maximumAssetBytes) else {
            throw CustomViewError.fileTooLarge(relativePath)
        }
        let handle: FileHandle
        do {
            handle = try SecureFile.openVerified(resolvedPath: targetURL.path, beneath: viewDirectory.path)
        } catch SecureOpenError.symlink(let p) {
            throw CustomViewError.symlinkRejected(p)
        } catch SecureOpenError.escaped(let p) {
            throw CustomViewError.pathEscape(p)
        } catch SecureOpenError.missing(let p) {
            throw CustomViewError.missingEntry(p)
        } catch {
            throw CustomViewError.ioError("Failed to open asset \(relativePath): \(error)")
        }
        defer { try? handle.close() }
        return (try? handle.read(upToCount: maximumAssetBytes + 1)) ?? Data()
    }
}

public enum CustomViewBridgeHelper {
    /// Builds `CustomViewFileItem` records for `window.rawview.files()`.
    public static func buildFileItems(
        sources: [RawSource],
        inspections: [String: SourceInspection],
        grammar: FilenameGrammar?,
        facetIndex: FacetIndex = .empty
    ) -> [CustomViewFileItem] {
        sources.map { source in
            let filename = source.url.lastPathComponent
            let facts = grammar.map { facetIndex.facts(forFilename: filename, grammar: $0) }
            let inspection = inspections[source.id]
            return CustomViewFileItem(
                id: source.id,
                relativePath: source.relativePath,
                filename: filename,
                byteSize: source.byteSize,
                mtime: source.mtime,
                tokens: facts?.extractedFields ?? [:],
                isGrammarMatched: facts?.isMatched ?? false,
                profileID: inspection?.profileID,
                instrumentID: inspection?.instrumentID,
                applicationMode: inspection?.applicationMode,
                supportStatus: inspection?.supportStatus,
                validationState: inspection?.validationState,
                error: inspection?.error
            )
        }
    }

    /// Resolves a project-relative path inside `sources`, rejecting `..`, absolute paths, and paths outside `dataRoot`.
    public static func resolveSource(
        relativePath: String,
        in sources: [RawSource],
        dataRoot: URL
    ) throws -> RawSource {
        _ = try CustomViewDiscovery.validateRelativePath(relativePath)
        guard let source = sources.first(where: { $0.relativePath == relativePath || $0.id == relativePath }) else {
            throw CustomViewError.missingEntry(relativePath)
        }
        let canonicalRoot = SecureFile.kernelCanonical(dataRoot.path)
        let canonicalSource = SecureFile.kernelCanonical(source.url.path)
        guard canonicalSource == canonicalRoot || canonicalSource.hasPrefix(canonicalRoot + "/") else {
            throw CustomViewError.pathEscape(relativePath)
        }
        return source
    }

    /// Encodes a `NormalizedMeasurement` to `contract_version: 1` JSON bytes compatible with `NormalizedMeasurement.decode(_:)`.
    public static func encodeNormalizedMeasurementJSON(_ measurement: NormalizedMeasurement) throws -> Data {
        var sourceDict: [String: Any] = [
            "path": measurement.source.path,
            "sha256": measurement.source.sha256
        ]
        if sourceDict["sha256"] as? String == "" {
            sourceDict["sha256"] = String(repeating: "0", count: 64)
        }
        var instrumentDict: [String: Any] = [
            "id": measurement.instrument.id,
            "name": measurement.instrument.name
        ]
        if let vendor = measurement.instrument.vendor { instrumentDict["vendor"] = vendor }
        if let model = measurement.instrument.model { instrumentDict["model"] = model }

        var viewDict: [String: Any] = [
            "kind": measurement.view.kind,
            "preserve_order": measurement.view.preserveOrder
        ]
        if let x = measurement.view.x { viewDict["x"] = x }
        if let y = measurement.view.y { viewDict["y"] = y }

        let channelsArray: [[String: Any]] = measurement.channels.map { ch in
            var dict: [String: Any] = [
                "name": ch.name,
                "label": ch.label,
                "unit": ch.unit,
                "values": ch.values.map { $0.map { $0 as Any } ?? NSNull() },
                "gap_reasons": ch.gapReasons.map { $0?.rawValue as Any? ?? NSNull() }
            ]
            if let q = ch.quantity { dict["quantity"] = q }
            return dict
        }

        let sectionsArray: [[String: Any]] = measurement.metadataSections.map { sec in
            let fieldsArray: [[String: Any]] = sec.fields.map { f in
                var fDict: [String: Any] = [
                    "key": f.key,
                    "label": f.label,
                    "value": encodeJSONValue(f.value),
                    "kind": f.kind
                ]
                if let u = f.unit { fDict["unit"] = u }
                return fDict
            }
            return [
                "title": sec.title,
                "fields": fieldsArray
            ]
        }

        var root: [String: Any] = [
            "contract_version": 1,
            "source": sourceDict,
            "instrument": instrumentDict,
            "view": viewDict,
            "channels": channelsArray,
            "metadata_sections": sectionsArray,
            "warnings": measurement.warnings,
            "support_status": measurement.supportStatus,
            "provenance": measurement.provenance
        ]
        if let appMode = measurement.applicationMode {
            root["application_mode"] = appMode
        }
        return try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys])
    }

    private static func encodeJSONValue(_ value: JSONValue) -> Any {
        switch value {
        case .string(let s): return s
        case .number(let n): return n
        case .boolean(let b): return b
        case .null: return NSNull()
        }
    }
}

/// Per-user trust for a project's custom views. The record lives in the app's
/// global config directory, never in the project folder, so a project cannot
/// trust itself.
public enum CustomViewTrustStore {
    public static let fileName = "custom-view-trust.json"

    /// Content-Security-Policy for custom view documents. View code gets no
    /// network: no fetch, XHR, WebSocket, or external image, style, font,
    /// media, frame, or worker loads. Only the view's own `rawview-view:` origin
    /// may load local files. Policies intersect, so view code cannot loosen this.
    public static let viewContentSecurityPolicy = [
        "default-src 'none'",
        "script-src 'self' 'unsafe-inline' rawview-view:",
        "style-src 'self' 'unsafe-inline' rawview-view:",
        "img-src 'self' data: blob: rawview-view:",
        "font-src 'self' data: rawview-view:",
        "media-src 'self' data: blob: rawview-view:",
        "connect-src 'none'",
        "frame-src 'none'",
        "worker-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
    ].joined(separator: "; ")

    /// `<globalConfigDir>/custom-view-trust.json`
    public static func trustFileURL(globalConfigDir: URL? = nil) -> URL {
        let dir = globalConfigDir ?? GlobalPathResolver.resolveGlobalConfigDirectory()
        return dir.appendingPathComponent(fileName)
    }

    /// Canonical key for a project root: standardized path with symlinks resolved.
    public static func key(projectRoot: URL) -> String {
        projectRoot.standardizedFileURL.resolvingSymlinksInPath().path
    }

    public static func isTrusted(projectRoot: URL, globalConfigDir: URL? = nil) -> Bool {
        loadTrusted(globalConfigDir: globalConfigDir).contains(key(projectRoot: projectRoot))
    }

    public static func trust(projectRoot: URL, globalConfigDir: URL? = nil) throws {
        var trusted = loadTrusted(globalConfigDir: globalConfigDir)
        let k = key(projectRoot: projectRoot)
        guard !trusted.contains(k) else { return }
        trusted.append(k)
        let fileURL = trustFileURL(globalConfigDir: globalConfigDir)
        try FileManager.default.createDirectory(
            at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONSerialization.data(withJSONObject: ["trusted": trusted.sorted()], options: [.sortedKeys])
        try data.write(to: fileURL, options: .atomic)
    }

    /// Unreadable or malformed records count as untrusted.
    static func loadTrusted(globalConfigDir: URL?) -> [String] {
        let fileURL = trustFileURL(globalConfigDir: globalConfigDir)
        guard let data = try? Data(contentsOf: fileURL),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = root["trusted"] as? [String] else {
            return []
        }
        return list
    }
}

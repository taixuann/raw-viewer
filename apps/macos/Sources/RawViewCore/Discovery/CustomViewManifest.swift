import CryptoKit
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
    case metadataFileRefused(String)
    case refusedName(String)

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
        case .metadataFileRefused(let path): return "OS metadata file is not served: \(path)"
        case .refusedName(let path): return "File name is not served: \(path)"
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
            // Metadata is checked on the name Windows would resolve the segment to, too.
            if CustomViewTrustStore.isOSMetadataName(comp) || CustomViewTrustStore.isOSMetadataName(windowsBaseName(comp)) {
                throw CustomViewError.metadataFileRefused(relPath)
            }
            if isRefusedWindowsName(comp) {
                throw CustomViewError.refusedName(relPath)
            }
        }
        return components
    }

    /// The name Windows resolves a segment to: an NTFS stream suffix (`:...`) and trailing dots
    /// and spaces are dropped. `Thumbs.db::$DATA` and `Thumbs.db.` both resolve to `Thumbs.db`.
    static func windowsBaseName(_ segment: String) -> String {
        var name = String(segment.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        while name.hasSuffix(".") || name.hasSuffix(" ") {
            name.removeLast()
        }
        return name
    }

    private static let reservedWindowsNames: Set<String> = {
        var names: Set<String> = ["CON", "PRN", "AUX", "NUL"]
        for n in 1...9 {
            names.insert("COM\(n)")
            names.insert("LPT\(n)")
        }
        return names
    }()

    /// Segments Windows refuses or aliases, refused on every platform so the apps agree: a `:`
    /// (NTFS streams), a trailing dot or space, a reserved device name with or without an
    /// extension, and an 8.3 short name (`~` followed by a digit, such as `_APP~1.JS`).
    static func isRefusedWindowsName(_ segment: String) -> Bool {
        if segment.contains(":") || segment.hasSuffix(".") || segment.hasSuffix(" ") {
            return true
        }
        let stem = String(segment.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        if reservedWindowsNames.contains(stem.uppercased()) {
            return true
        }
        return zip(segment, segment.dropFirst()).contains { first, second in
            first == "~" && ("0"..."9").contains(second)
        }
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

    /// Digests computed so far in this process. Tests use it to check that a view load
    /// hashes the views once, not once per request.
    public static var digestComputationCount: Int { digestCounter.count }

    private static let digestCounter = DigestCounter()

    /// OS metadata that is never part of a view and is never served: `.DS_Store`,
    /// `Thumbs.db`, `desktop.ini`, and AppleDouble `._*` files. Matched exactly, ignoring case.
    /// Every other file, hidden or not, is part of the digest and can be served.
    public static func isOSMetadataName(_ name: String) -> Bool {
        let lower = name.lowercased()
        return lower == ".ds_store" || lower == "thumbs.db" || lower == "desktop.ini" || name.hasPrefix("._")
    }

    /// Trust state of a project's custom views. `changed` means the project was
    /// trusted, but its view files differ from what was trusted.
    public enum TrustState: Equatable, Sendable {
        case trusted
        case untrusted
        case changed
    }

    /// One trusted project: its canonical key and the digest of its view files at trust time.
    struct TrustRecord: Codable, Equatable {
        let path: String
        let digest: String
    }

    /// On-disk record. Version 2 stores the digest. Older records (path-only) are
    /// not read, so existing trust is reset once.
    private struct TrustFile: Codable {
        let version: Int
        let trusted: [TrustRecord]
    }

    static let recordVersion = 2

    /// The views folder as it is now: the digest over all entries, and the SHA-256 of
    /// each regular file keyed by its path under `.raw-viewer/views/`.
    struct ViewSnapshot {
        let digest: String
        let fileDigests: [String: String]
    }

    /// SHA-256 over every entry under `.raw-viewer/views/`, one sorted line each:
    /// `F <path>\t<sha256>` for a file, `L <path>\t<target>` for a symlink, and
    /// `X <path>` for anything else. Any change to a view file changes the digest.
    /// OS metadata names are skipped (see `isOSMetadataName`).
    static func snapshot(projectRoot: URL) throws -> ViewSnapshot {
        digestCounter.increment()
        let base = projectRoot
            .appendingPathComponent(".raw-viewer", isDirectory: true)
            .appendingPathComponent("views", isDirectory: true)
        let fm = FileManager.default
        var lines: [String] = []
        var fileDigests: [String: String] = [:]
        if let attrs = try? fm.attributesOfItem(atPath: base.path) {
            switch attrs[.type] as? FileAttributeType {
            case .typeSymbolicLink?:
                let target = (try? fm.destinationOfSymbolicLink(atPath: base.path)) ?? ""
                lines.append("L .\t\(target)")
            case .typeDirectory?:
                try collectViewEntries(base: base, dir: base, into: &lines, fileDigests: &fileDigests)
            default:
                lines.append("X .")
            }
        }
        lines.sort()
        var hasher = SHA256()
        for line in lines {
            hasher.update(data: Data((line + "\n").utf8))
        }
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        return ViewSnapshot(digest: digest, fileDigests: fileDigests)
    }

    public static func viewDigest(projectRoot: URL) throws -> String {
        try snapshot(projectRoot: projectRoot).digest
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func collectViewEntries(
        base: URL, dir: URL, into lines: inout [String], fileDigests: inout [String: String]
    ) throws {
        let fm = FileManager.default
        for name in try fm.contentsOfDirectory(atPath: dir.path).sorted() where !isOSMetadataName(name) {
            let path = dir.appendingPathComponent(name).path
            let rel = String(path.dropFirst(base.path.count + 1))
            let attrs = try fm.attributesOfItem(atPath: path)
            switch attrs[.type] as? FileAttributeType {
            case .typeSymbolicLink?:
                let target = (try? fm.destinationOfSymbolicLink(atPath: path)) ?? ""
                lines.append("L \(rel)\t\(target)")
            case .typeDirectory?:
                try collectViewEntries(
                    base: base, dir: URL(fileURLWithPath: path, isDirectory: true),
                    into: &lines, fileDigests: &fileDigests)
            case .typeRegular?:
                let data = try Data(contentsOf: URL(fileURLWithPath: path))
                let digest = sha256Hex(data)
                lines.append("F \(rel)\t\(digest)")
                fileDigests[rel] = digest
            default:
                lines.append("X \(rel)")
            }
        }
    }

    /// Trusted only when the project has a record and its view files still match that record.
    public static func status(projectRoot: URL, globalConfigDir: URL? = nil) -> TrustState {
        state(projectRoot: projectRoot, globalConfigDir: globalConfigDir, snapshot: try? snapshot(projectRoot: projectRoot))
    }

    static func state(projectRoot: URL, globalConfigDir: URL?, snapshot: ViewSnapshot?) -> TrustState {
        let k = key(projectRoot: projectRoot)
        guard let record = loadRecords(globalConfigDir: globalConfigDir).first(where: { $0.path == k }) else {
            return .untrusted
        }
        guard let digest = snapshot?.digest, digest == record.digest else {
            return .changed
        }
        return .trusted
    }

    public static func isTrusted(projectRoot: URL, globalConfigDir: URL? = nil) -> Bool {
        status(projectRoot: projectRoot, globalConfigDir: globalConfigDir) == .trusted
    }

    /// Records trust for the project's current view files. Replaces any earlier record for it.
    public static func trust(projectRoot: URL, globalConfigDir: URL? = nil) throws {
        let k = key(projectRoot: projectRoot)
        let digest = try viewDigest(projectRoot: projectRoot)
        var records = loadRecords(globalConfigDir: globalConfigDir).filter { $0.path != k }
        records.append(TrustRecord(path: k, digest: digest))
        let fileURL = trustFileURL(globalConfigDir: globalConfigDir)
        try FileManager.default.createDirectory(
            at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(TrustFile(version: recordVersion, trusted: records.sorted { $0.path < $1.path }))
        try data.write(to: fileURL, options: .atomic)
    }

    /// Unreadable, malformed, or older-version records count as no trust.
    static func loadRecords(globalConfigDir: URL?) -> [TrustRecord] {
        let fileURL = trustFileURL(globalConfigDir: globalConfigDir)
        guard let data = try? Data(contentsOf: fileURL),
              let file = try? JSONDecoder().decode(TrustFile.self, from: data),
              file.version == recordVersion else {
            return []
        }
        return file.trusted
    }
}

/// Trust for one load of a custom view. The views are hashed once, when the view loads
/// or is switched to, and each file's digest is kept. Each asset request reads one file,
/// hashes those same bytes and compares them with the load-time digest. A mismatch, or a
/// file that was not there at load, refuses the request and marks the view `changed`.
public final class CustomViewLoadTrust: @unchecked Sendable {
    private let lock = NSLock()
    private var currentState: CustomViewTrustStore.TrustState
    /// Load-time digests, keyed by path under `.raw-viewer/views/`.
    private let fileDigests: [String: String]

    public init(projectRoot: URL, globalConfigDir: URL? = nil) {
        let snap = try? CustomViewTrustStore.snapshot(projectRoot: projectRoot)
        fileDigests = snap?.fileDigests ?? [:]
        currentState = CustomViewTrustStore.state(
            projectRoot: projectRoot, globalConfigDir: globalConfigDir, snapshot: snap)
    }

    public var state: CustomViewTrustStore.TrustState {
        lock.lock()
        defer { lock.unlock() }
        return currentState
    }

    /// The bytes of one asset of this view, if the load is still trusted and the file is
    /// unchanged since load. Only the requested file is read and hashed.
    public func serve(relativePath: String, viewDirectory: URL) throws -> Data {
        guard state == .trusted else {
            throw CustomViewError.ioError("Custom views are not trusted for this project.")
        }
        // A path that does not exist fails this request only; the view's trust is not touched.
        let data = try CustomViewDiscovery.loadAsset(viewDirectory: viewDirectory, relativePath: relativePath)
        let viewName = viewDirectory.lastPathComponent
        let key = viewName + "/" + relativePath
        let expected: String
        if let exact = fileDigests[key] {
            expected = exact
        } else {
            // Not byte-equal to a loaded path. It is that loaded file only when exactly one loaded
            // path matches ignoring case and both names open the same file (device and inode).
            // Any other file that opens is a new file, and a new file marks the view changed.
            let lowered = key.lowercased()
            let matches = fileDigests.keys.filter { $0.lowercased() == lowered }
            let loadedRelative = matches.count == 1 ? String(matches[0].dropFirst(viewName.count + 1)) : nil
            guard let loadedRelative,
                  let digest = fileDigests[viewName + "/" + loadedRelative],
                  Self.isSameFile(
                      viewDirectory.appendingPathComponent(relativePath).path,
                      viewDirectory.appendingPathComponent(loadedRelative).path)
            else {
                markChanged()
                throw CustomViewError.ioError("This custom view changed since it was loaded. Select it again.")
            }
            expected = digest
        }
        guard expected == CustomViewTrustStore.sha256Hex(data) else {
            markChanged()
            throw CustomViewError.ioError("This custom view changed since it was loaded. Select it again.")
        }
        return data
    }

    /// True when both paths name the same file (same device and inode).
    private static func isSameFile(_ a: String, _ b: String) -> Bool {
        var infoA = stat()
        var infoB = stat()
        guard stat(a, &infoA) == 0, stat(b, &infoB) == 0 else { return false }
        return infoA.st_dev == infoB.st_dev && infoA.st_ino == infoB.st_ino
    }

    private func markChanged() {
        lock.lock()
        currentState = .changed
        lock.unlock()
    }
}

/// Lock-protected counter, so Swift 6 concurrency checking accepts a shared instance.
final class DigestCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func increment() {
        lock.lock()
        value += 1
        lock.unlock()
    }

    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

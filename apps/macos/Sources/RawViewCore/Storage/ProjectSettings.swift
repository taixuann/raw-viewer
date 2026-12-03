import Foundation

/// Portable project configuration stored at
/// Portable project configuration stored at
/// `<project>/.rawviewer/setting.yaml` (schema v2) or legacy
/// `<project>/.rawviewer/setting/setting.yaml` (schema v1). Settings are data only:
/// the owning project directory determines the absolute location, so no absolute
/// project path is ever stored and a whole-project move preserves identity.
public struct ProjectSettings: Sendable, Equatable {
    public let dataRoot: String
    public let defaultView: String
    public let defaultPreset: String
    /// Project-scoped Developer Mode. Older settings files predate the key
    /// and load as false; it is never a global default.
    public let developerMode: Bool
    /// Ordered project-only Explorer view references ((grammarID, variable)
    /// identity lives here, never in the grammar catalog). Empty means no
    /// semantic grouping views; Tree/None stay structural.
    public let explorerViews: [ExplorerViewDefinition]
    /// Ordered custom view IDs referenced in `explorer_views` (e.g. `"crossbar-6x6"`).
    public let customViews: [String]
    /// Optional per-grammar Explorer source-label rows. Absent in older
    /// files means no customization (exact filename display).
    public let sourceLabels: [SourceLabelLayout]
    /// Profile selection configuration (schema v1).
    public let profiles: ProfilesConfig
    /// Optional project-level filename grammar.
    public let grammar: FilenameGrammar?
    /// Optional ordered filename-grammar variables defining the tree grouping hierarchy.
    public let treeGrouping: [String]?

    public init(
        dataRoot: String, defaultView: String = "tree", defaultPreset: String = "nature-single",
        developerMode: Bool = false, explorerViews: [ExplorerViewDefinition] = [],
        customViews: [String] = [],
        sourceLabels: [SourceLabelLayout] = [],
        profiles: ProfilesConfig = ProfilesConfig(),
        grammar: FilenameGrammar? = nil,
        treeGrouping: [String]? = nil
    ) {
        self.dataRoot = dataRoot
        self.defaultView = defaultView
        self.defaultPreset = defaultPreset
        self.developerMode = developerMode
        self.explorerViews = explorerViews
        self.customViews = customViews
        self.sourceLabels = sourceLabels
        self.profiles = profiles
        self.grammar = grammar
        self.treeGrouping = treeGrouping
    }
}

/// Project-scoped profile enable/disable lists.
public struct ProfilesConfig: Sendable, Equatable {
    public let enabled: [String]?
    public let disabled: [String]

    public init(enabled: [String]? = nil, disabled: [String] = []) {
        self.enabled = enabled
        self.disabled = disabled
    }
}

/// One Explorer view reference: a grammar variable shown as a grouping
/// view, in menu order. Labels reuse the variable name; no custom labels.
public struct ExplorerViewDefinition: Sendable, Equatable {
    public let grammarID: String
    public let variable: String

    public init(grammarID: String, variable: String) {
        self.grammarID = grammarID
        self.variable = variable
    }
}

/// One source-label row: ordered variable references joined with ` · `,
/// plus bounded presentation style. No template language, no free colors.
public struct SourceLabelRow: Sendable, Equatable {
    public let variables: [String]
    public let fontSize: Int
    public let weight: String
    public let font: String
    public let emphasis: String

    public init(
        variables: [String], fontSize: Int = 12,
        weight: String = "regular", font: String = "normal", emphasis: String = "primary"
    ) {
        self.variables = variables
        self.fontSize = fontSize
        self.weight = weight
        self.font = font
        self.emphasis = emphasis
    }
}

/// One grammar's label configuration, shared across Explorer views.
public struct SourceLabelLayout: Sendable, Equatable {
    public let grammarID: String
    public let rows: [SourceLabelRow]

    public init(grammarID: String, rows: [SourceLabelRow]) {
        self.grammarID = grammarID
        self.rows = rows
    }
}

/// Fail-closed settings failure carrying a corrective diagnostic. Corrupt
/// settings are surfaced to the caller; they never silently fall back to a
/// default root.
public struct ProjectSettingsError: Error, Equatable, LocalizedError {
    public let reason: String

    public init(reason: String) { self.reason = reason }

    public var errorDescription: String? { reason }
}

/// Loader/saver for settings documents. Parsing reuses the fail-closed
/// YAMLParser subset shared with instrument profiles: duplicate keys, unknown
/// keys, unsupported versions, absolute or non-normalized paths, and symlinked
/// namespaces are rejections, never guesses.
public enum ProjectSettingsStore {
    public static let maximumFileBytes = 64 * 1024
    public static let relativePath = ".raw-viewer/config.yaml"
    public static let legacyRelativePath = ".rawviewer/setting.yaml"
    public static let ancientLegacyRelativePath = ".rawviewer/setting/setting.yaml"
    static let supportedLegacySchemaVersions: Set<Int> = [1, 2, 3]
    static let currentSchemaVersion = 1
    /// Schema v1 and v2 define exactly one navigator view.
    static let supportedDefaultViews: Set<String> = ["tree"]

    /// RawView-owned viewer metadata and snapshot namespaces. A configured
    /// data root may never equal or sit beneath one of them, and every
    /// traversal (source inventory and manifest scanning) excludes them for
    /// every data root, not only for ".".
    public static let viewerMetadataNamespaces = [".raw-viewer", ".rawviewer", "data/.rawview", "data/snapshot"]

    public static func isViewerMetadataNamespace(_ relativePath: String) -> Bool {
        viewerMetadataNamespaces.contains { relativePath == $0 || relativePath.hasPrefix($0 + "/") }
    }

    public static func settingsURL(projectRoot: URL) -> URL {
        projectRoot.appendingPathComponent(relativePath)
    }

    public static func legacySettingsURL(projectRoot: URL) -> URL {
        projectRoot.appendingPathComponent(legacyRelativePath)
    }

    public static func ancientLegacySettingsURL(projectRoot: URL) -> URL {
        projectRoot.appendingPathComponent(ancientLegacyRelativePath)
    }

    /// Loads saved settings; nil ONLY when the file is proven absent (ENOENT
    /// at the file itself for current, legacy, and ancient legacy paths). Any other state —
    /// symlink, directory, unreadable, oversized, malformed, unsupported —
    /// throws so callers can never mistake corrupt configuration for missing
    /// configuration.
    public static func load(projectRoot: URL) throws -> ProjectSettings? {
        let currentURL = settingsURL(projectRoot: projectRoot)
        let legacyURL = legacySettingsURL(projectRoot: projectRoot)
        let ancientLegacyURL = ancientLegacySettingsURL(projectRoot: projectRoot)

        // Try primary path first: .raw-viewer/config.yaml
        if let settings = try loadSingle(from: currentURL, projectRoot: projectRoot, relative: relativePath, namespaceComponents: [".raw-viewer"], isLegacy: false) {
            return settings
        }

        // Fallback to legacy path: .rawviewer/setting.yaml
        if let settings = try loadSingle(from: legacyURL, projectRoot: projectRoot, relative: legacyRelativePath, namespaceComponents: [".rawviewer"], isLegacy: true) {
            return settings
        }

        // Fallback to ancient legacy path: .rawviewer/setting/setting.yaml
        if let settings = try loadSingle(from: ancientLegacyURL, projectRoot: projectRoot, relative: ancientLegacyRelativePath, namespaceComponents: [".rawviewer", "setting"], isLegacy: true) {
            return settings
        }

        return nil
    }

    /// Loads saved settings or returns default settings when proven absent.
    public static func loadConfigOrDefault(projectRoot: URL) throws -> ProjectSettings {
        try load(projectRoot: projectRoot) ?? ProjectSettings(dataRoot: "data/raw")
    }

    private static func loadSingle(from url: URL, projectRoot: URL, relative: String, namespaceComponents: [String], isLegacy: Bool) throws -> ProjectSettings? {
        var info = stat()
        guard lstat(url.path, &info) == 0 else {
            guard errno == ENOENT else {
                throw ProjectSettingsError(reason: "\(relative) could not be examined (\(String(cString: strerror(errno)))).")
            }
            return nil
        }
        guard (info.st_mode & S_IFMT) == S_IFREG else {
            throw ProjectSettingsError(reason: "\(relative) must be a regular file; symlinks and special entries are rejected.")
        }
        guard info.st_size <= Int64(maximumFileBytes) else {
            throw ProjectSettingsError(reason: "\(relative) exceeds the 64 KiB settings limit.")
        }
        if let symlinked = SecureFile.firstSymlinkedComponent(namespaceComponents, beneath: projectRoot.path) {
            throw ProjectSettingsError(reason: "\(symlinked) is a symlink; the settings namespace must be regular project directories.")
        }
        let handle: FileHandle
        do {
            handle = try SecureFile.openVerified(resolvedPath: url.path, beneath: projectRoot.path)
        } catch {
            throw ProjectSettingsError(reason: "\(relative) could not be opened without following links.")
        }
        defer { try? handle.close() }
        let raw: Data
        do {
            raw = try handle.read(upToCount: maximumFileBytes + 1) ?? Data()
        } catch {
            throw ProjectSettingsError(reason: "\(relative) could not be read.")
        }
        guard raw.count <= maximumFileBytes else {
            throw ProjectSettingsError(reason: "\(relative) exceeds the 64 KiB settings limit.")
        }
        guard let text = String(data: raw, encoding: .utf8) else {
            throw ProjectSettingsError(reason: "\(relative) is not UTF-8 text.")
        }
        if isLegacy {
            return try parseLegacy(text: text)
        } else {
            return try parseConfig(text: text)
        }
    }

    /// Atomic no-follow save: settings are validated first, the namespace is
    /// created when absent and refused when symlinked, and the bytes land via
    /// Foundation's atomic replace (write-to-temporary + rename), so a
    /// symlinked or concurrently swapped final component is replaced, never
    /// followed. Save failures throw; they are never swallowed.
    public static func save(_ settings: ProjectSettings, projectRoot: URL) throws {
        try validateDataRoot(settings.dataRoot)
        guard Set(settings.customViews).count == settings.customViews.count else {
            throw ProjectSettingsError(reason: "explorer_views must not repeat a custom view id.")
        }
        for customID in settings.customViews {
            try validateCustomViewID(customID)
        }
        try validateYAMLText(settings.defaultView, field: "default_view")
        try validateYAMLText(settings.defaultPreset, field: "default_preset")
        for level in settings.treeGrouping ?? [] {
            try validateTreeGroupingLevel(level)
        }
        for view in settings.explorerViews {
            try validateViewToken(view.grammarID, field: "explorer_views grammar_id")
            try validateViewToken(view.variable, field: "explorer_views variable")
        }
        let seen = settings.explorerViews.map { "\($0.grammarID)\0\($0.variable)" }
        guard Set(seen).count == seen.count else {
            throw ProjectSettingsError(reason: "explorer_views must not repeat a (grammar_id, variable) reference.")
        }
        try validateSourceLabels(settings.sourceLabels)
        let data = Data(serialize(settings).utf8)
        guard data.count <= maximumFileBytes else {
            throw ProjectSettingsError(reason: "serialized settings exceed the 64 KiB settings limit.")
        }
        let namespace = projectRoot.appendingPathComponent(".raw-viewer", isDirectory: true)
        if let symlinked = SecureFile.firstSymlinkedComponent([".raw-viewer"], beneath: projectRoot.path)
            ?? SecureFile.firstSymlinkedComponent([".rawviewer"], beneath: projectRoot.path) {
            throw ProjectSettingsError(reason: "\(symlinked) is a symlink; refusing to save settings through it.")
        }
        do {
            try FileManager.default.createDirectory(at: namespace, withIntermediateDirectories: true)
        } catch {
            throw ProjectSettingsError(reason: "settings directory could not be created: \(error.localizedDescription)")
        }
        let url = settingsURL(projectRoot: projectRoot)
        var info = stat()
        if lstat(url.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFLNK {
            throw ProjectSettingsError(reason: "\(relativePath) is a symlink; refusing to replace it.")
        }
        // A file this build cannot read is never replaced: a save over it would silently reset the
        // settings the user did not change (for example one holding an escape this build rejects).
        if FileManager.default.fileExists(atPath: url.path) {
            do {
                _ = try load(projectRoot: projectRoot)
            } catch {
                throw ProjectSettingsError(reason: "\(relativePath) exists but cannot be read (\(error.localizedDescription)); it was left unchanged. Fix or remove the file, then save again.")
            }
        }
        do {
            try data.write(to: url, options: [.atomic])
        } catch {
            throw ProjectSettingsError(reason: "settings could not be saved: \(error.localizedDescription)")
        }
    }

    private static func hasWindowsDrivePrefix(_ value: String) -> Bool {
        guard value.count >= 2 else { return false }
        let first = value[value.startIndex]
        let second = value[value.index(after: value.startIndex)]
        return first.isLetter && second == ":"
    }

    /// Trust-boundary validation of a configured data root: project-relative,
    /// normalized, contained. Absolute paths and any `..`/`.`/empty component
    /// are rejected BEFORE normalization — the stored value is exactly the
    /// validated value, never a normalized approximation of it.
    public static func validateDataRoot(_ value: String) throws {
        guard !value.isEmpty else {
            throw ProjectSettingsError(reason: "data_root must not be empty.")
        }
        guard !value.hasPrefix("/") else {
            throw ProjectSettingsError(reason: "data_root \"\(value)\" must be project-relative, not absolute.")
        }
        guard !hasWindowsDrivePrefix(value) else {
            throw ProjectSettingsError(reason: "data_root \"\(value)\" must be project-relative, not absolute.")
        }
        guard value != "~", !value.hasPrefix("~/") else {
            throw ProjectSettingsError(reason: "data_root \"\(value)\" must be project-relative, not a home path.")
        }
        // A backslash would be re-serialized into the quoted YAML scalar
        // unescaped and re-read as an escape sequence (a different value, or a
        // rejected control character), so it can never round-trip.
        guard !value.contains("\""), !value.contains("\\"),
                !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            throw ProjectSettingsError(reason: "data_root must not contain quotes, backslashes, or control characters.")
        }
        if value != "." {
            for component in value.split(separator: "/", omittingEmptySubsequences: false) {
                guard !component.isEmpty, component != ".", component != ".." else {
                    throw ProjectSettingsError(reason: "data_root \"\(value)\" must be normalized (no empty, \".\", or \"..\" components).")
                }
            }
        }
        guard !Self.isViewerMetadataNamespace(value) else {
            throw ProjectSettingsError(reason: "data_root \"\(value)\" is equal to or beneath a RawView viewer metadata or snapshot namespace (\(Self.viewerMetadataNamespaces.joined(separator: ", "))).")
        }
    }

    /// A view reference identifier must survive a YAML round-trip unchanged:
    /// nonempty, single-line, without quotes, backslashes or controls that
    /// would re-read as a different scalar.
    static func validateViewToken(_ value: String, field: String) throws {
        guard !value.isEmpty, !value.contains("\""), !value.contains("\\"),
              !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }),
              !value.contains("\n"), !value.contains("\r") else {
            throw ProjectSettingsError(reason: "\(field) must be a nonempty single-line identifier without quotes, backslashes, or control characters.")
        }
    }

    /// Fail-closed source-label validation, shared by save and parse so
    /// invalid payloads are rejected before any write.
    static func validateSourceLabels(_ labels: [SourceLabelLayout]) throws {
        var seen = Set<String>()
        for layout in labels {
            try validateViewToken(layout.grammarID, field: "source_labels grammar_id")
            guard !layout.grammarID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw ProjectSettingsError(reason: "source_labels grammar_id must not be blank.")
            }
            guard seen.insert(layout.grammarID).inserted else {
                throw ProjectSettingsError(reason: "source_labels must not repeat grammar_id \"\(layout.grammarID)\".")
            }
            guard !layout.rows.isEmpty else {
                throw ProjectSettingsError(reason: "source_labels rows for grammar_id \"\(layout.grammarID)\" must not be empty.")
            }
            for row in layout.rows {
                guard !row.variables.isEmpty else {
                    throw ProjectSettingsError(reason: "each source_labels row needs at least one variable.")
                }
                for variable in row.variables {
                    try validateViewToken(variable, field: "source_labels variable")
                    guard !variable.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                        throw ProjectSettingsError(reason: "source_labels variable must not be blank.")
                    }
                }
                guard (10...18).contains(row.fontSize) else {
                    throw ProjectSettingsError(reason: "source_labels font_size must be 10-18; found \"\(row.fontSize)\".")
                }
                guard row.weight == "regular" || row.weight == "medium" || row.weight == "semibold" else {
                    throw ProjectSettingsError(reason: "source_labels weight must be regular, medium or semibold; found \"\(row.weight)\".")
                }
                guard row.font == "normal" || row.font == "monospace" else {
                    throw ProjectSettingsError(reason: "source_labels font must be normal or monospace; found \"\(row.font)\".")
                }
                guard row.emphasis == "primary" || row.emphasis == "secondary" else {
                    throw ProjectSettingsError(reason: "source_labels emphasis must be primary or secondary; found \"\(row.emphasis)\".")
                }
            }
        }
    }

    static func serialize(_ settings: ProjectSettings) -> String {
        var text = "schema_version: \(currentSchemaVersion)\n"
            + "data_root: \"\(settings.dataRoot)\"\n"
            + "default_view: \(yamlQuoted(settings.defaultView))\n"
            + "default_preset: \(yamlQuoted(settings.defaultPreset))\n"
            + "developer_mode: \(settings.developerMode ? "true" : "false")\n"
        if settings.explorerViews.isEmpty && settings.customViews.isEmpty {
            text += "explorer_views: []\n"
        } else {
            text += "explorer_views:\n"
            for view in settings.explorerViews {
                text += "  - grammar_id: \"\(view.grammarID)\"\n"
                    + "    variable: \"\(view.variable)\"\n"
            }
            for customID in settings.customViews {
                text += "  - \(yamlQuoted(customID))\n"
            }
        }
        // Absent when empty: older files and older binaries keep their
        // meaning (no customization), and label-free files stay readable.
        if !settings.sourceLabels.isEmpty {
            text += "source_labels:\n"
            for layout in settings.sourceLabels {
                text += "  - grammar_id: \"\(layout.grammarID)\"\n"
                    + "    rows:\n"
                for row in layout.rows {
                    let vars = row.variables.map { "\"\($0)\"" }.joined(separator: ", ")
                    text += "      - variables: [\(vars)]\n"
                        + "        font_size: \(row.fontSize)\n"
                        + "        weight: \"\(row.weight)\"\n"
                        + "        font: \"\(row.font)\"\n"
                        + "        emphasis: \"\(row.emphasis)\"\n"
                }
            }
        }
        if let treeGrouping = settings.treeGrouping, !treeGrouping.isEmpty {
            text += "tree_grouping:\n"
            for field in treeGrouping {
                text += "  - \(yamlQuoted(field))\n"
            }
        }
        return text
    }

    static func parse(text: String) throws -> ProjectSettings {
        if let root = try? YAMLParser.parse(text, allowIndentlessSequences: false),
           let versionStr = root.value(for: "schema_version")?.scalarValue,
           let version = Int(versionStr), version > 1 {
            return try parseLegacy(text: text)
        }
        return try parseConfig(text: text)
    }

    /// Refuses a value that save() cannot write as a double-quoted YAML scalar that both
    /// loaders read back. Control characters other than tab and newline are refused: the
    /// quoted form has no escape both loaders accept for them (`\x01` and `\x7F` are
    /// rejected as unsupported escapes), so the write fails instead of producing a file
    /// that load cannot read.
    static func validateYAMLText(_ value: String, field: String) throws {
        guard !value.unicodeScalars.contains(where: {
            ($0.value < 0x20 && $0 != "\t" && $0 != "\n") || $0.value == 0x7F
        }) else {
            throw ProjectSettingsError(reason: "\(field) must not contain control characters other than tab and newline.")
        }
        // A backslash or quote followed by a combining mark (or any other extender) is one Swift
        // Character, so the Swift reader does not match the escape. Rust reads it, Swift does not:
        // refuse it at save so the file stays readable by both.
        let scalars = Array(value.unicodeScalars)
        for index in scalars.indices.dropLast() where scalars[index] == "\\" || scalars[index] == "\"" {
            let pair = String(String.UnicodeScalarView([scalars[index], scalars[index + 1]]))
            guard pair.count == 2 else {
                throw ProjectSettingsError(reason: "\(field) must not put a combining mark right after a backslash or quote.")
            }
        }
    }

    /// A tree_grouping level as the Rust loader reads it (core/src/config.rs tree_grouping_tokens):
    /// tokens are split on "+", trimmed, and none may be empty. ": " is refused, as for explorer ids.
    static func validateTreeGroupingLevel(_ level: String) throws {
        try validateYAMLText(level, field: "tree_grouping")
        guard !level.contains(": ") else {
            throw ProjectSettingsError(reason: "tree_grouping level \"\(level)\" must not contain \": \".")
        }
        let tokens = level.split(separator: "+", omittingEmptySubsequences: false)
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
        guard !tokens.contains(where: { $0.isEmpty }) else {
            throw ProjectSettingsError(reason: "tree_grouping level \"\(level)\" has an empty token; join grammar tokens with '+' and name each one.")
        }
    }

    /// An explorer custom view id that both loaders read back: nonempty (both loaders reject
    /// an empty entry) and without ": " (both loaders reject `key: value`-shaped list items).
    static func validateCustomViewID(_ id: String) throws {
        try validateYAMLText(id, field: "explorer_views custom view id")
        guard !id.isEmpty else {
            throw ProjectSettingsError(reason: "explorer_views custom view id must not be empty.")
        }
        guard !id.contains(": ") else {
            throw ProjectSettingsError(reason: "explorer_views custom view id \"\(id)\" must not contain \": \".")
        }
    }

    /// Writes a value as a double-quoted YAML scalar. Callers validate first (validateYAMLText),
    /// so the only escapes written are the ones both loaders read: quote, backslash, tab, newline.
    static func yamlQuoted(_ value: String) -> String {
        var out = "\""
        for scalar in value.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\t": out += "\\t"
            case "\n": out += "\\n"
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out + "\""
    }

    /// Custom view references with no matching discovered view. The app ignores them
    /// and shows a warning; the settings file is not changed.
    public static func unresolvedCustomViewReferences(_ settings: ProjectSettings, discoveredIDs: Set<String>) -> [String] {
        var references: [String] = []
        if !supportedDefaultViews.contains(settings.defaultView), !discoveredIDs.contains(settings.defaultView) {
            references.append(settings.defaultView)
        }
        references += settings.customViews.filter { !discoveredIDs.contains($0) }
        return references
    }

    static func parseConfig(text: String) throws -> ProjectSettings {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ProjectSettingsError(reason: "schema_version is required.")
        }
        let root: YAMLNode
        do {
            root = try YAMLParser.parse(text, allowIndentlessSequences: false)
        } catch let error as YAMLParseError {
            throw ProjectSettingsError(reason: "config YAML parse error \(error.localizedDescription).")
        } catch {
            throw ProjectSettingsError(reason: "config could not be parsed as YAML.")
        }
        guard root.mapEntries != nil else {
            throw ProjectSettingsError(reason: "config must be a YAML mapping.")
        }
        guard let versionNode = root.value(for: "schema_version") else {
            throw ProjectSettingsError(reason: "schema_version is required.")
        }
        guard let versionStr = versionNode.scalarValue, let version = Int(versionStr) else {
            throw ProjectSettingsError(reason: "schema_version must be an integer; found \"\(versionNode.scalarValue ?? "")\".")
        }
        guard version == 1 else {
            throw ProjectSettingsError(reason: "schema_version must be 1; found \"\(version)\".")
        }
        let allowedKeys: Set<String> = [
            "schema_version", "data_root", "default_view", "default_preset",
            "developer_mode", "explorer_views", "source_labels", "grammar", "profiles",
            "tree_grouping", "explorer"
        ]
        for entry in root.mapEntries ?? [] where !allowedKeys.contains(entry.key) {
            throw ProjectSettingsError(reason: "unknown config key \"\(entry.key)\" for schema_version 1.")
        }
        let dataRoot: String
        if let dr = root.value(for: "data_root")?.scalarValue {
            try validateDataRoot(dr)
            dataRoot = dr
        } else {
            dataRoot = "data/raw"
        }
        // A present key keeps its scalar value as load reads it, including "" (Rust keeps ""
        // too). Load never rewrites the file. A value that save() refuses (for example a control
        // character from a hand-edited file) stays as read; a later save() refuses it with an error.
        let defaultView = root.value(for: "default_view").map { $0.scalarValue ?? "" } ?? "tree"
        let defaultPreset = root.value(for: "default_preset")?.scalarValue ?? "nature-single"
        var developerMode = false
        if let modeNode = root.value(for: "developer_mode") {
            guard let raw = modeNode.scalarValue, raw == "true" || raw == "false" else {
                throw ProjectSettingsError(reason: "developer_mode must be true or false.")
            }
            developerMode = (raw == "true")
        }
        var explorerViews: [ExplorerViewDefinition] = []
        var customViews: [String] = []
        if let viewsNode = root.value(for: "explorer_views") {
            guard let items = viewsNode.listItems else {
                throw ProjectSettingsError(reason: "explorer_views must be a YAML list of grammar_id/variable references or custom view ids.")
            }
            for item in items {
                if let customID = item.scalarValue {
                    customViews.append(customID)
                    continue
                }
                guard let entries = item.mapEntries else {
                    throw ProjectSettingsError(reason: "each explorer_views entry must be a custom view id string or a mapping with grammar_id and variable.")
                }
                for entry in entries where entry.key != "grammar_id" && entry.key != "variable" {
                    throw ProjectSettingsError(reason: "unknown explorer_views key \"\(entry.key)\"; expected grammar_id, variable.")
                }
                guard let grammarID = item.value(for: "grammar_id")?.scalarValue,
                      let variable = item.value(for: "variable")?.scalarValue else {
                    throw ProjectSettingsError(reason: "each explorer_views entry needs grammar_id and variable.")
                }
                try validateViewToken(grammarID, field: "explorer_views grammar_id")
                try validateViewToken(variable, field: "explorer_views variable")
                explorerViews.append(ExplorerViewDefinition(grammarID: grammarID, variable: variable))
            }
            let seen = explorerViews.map { "\($0.grammarID)\0\($0.variable)" }
            guard Set(seen).count == seen.count else {
                throw ProjectSettingsError(reason: "explorer_views must not repeat a (grammar_id, variable) reference.")
            }
            guard Set(customViews).count == customViews.count else {
                throw ProjectSettingsError(reason: "explorer_views must not repeat a custom view id.")
            }
        }
        var sourceLabels: [SourceLabelLayout] = []
        if let labelsNode = root.value(for: "source_labels") {
            guard let items = labelsNode.listItems else {
                throw ProjectSettingsError(reason: "source_labels must be a YAML list of grammar layouts.")
            }
            for item in items {
                guard item.mapEntries != nil else {
                    throw ProjectSettingsError(reason: "each source_labels entry must be a mapping with grammar_id and rows.")
                }
                for entry in item.mapEntries ?? [] where entry.key != "grammar_id" && entry.key != "rows" {
                    throw ProjectSettingsError(reason: "unknown source_labels key \"\(entry.key)\"; expected grammar_id, rows.")
                }
                guard let grammarID = item.value(for: "grammar_id")?.scalarValue,
                      let rowsNode = item.value(for: "rows"),
                      let rowItems = rowsNode.listItems else {
                    throw ProjectSettingsError(reason: "each source_labels entry needs grammar_id and rows.")
                }
                var rows: [SourceLabelRow] = []
                for rowItem in rowItems {
                    guard rowItem.mapEntries != nil else {
                        throw ProjectSettingsError(reason: "each source_labels row must be a mapping with variables, font_size, weight, font, emphasis.")
                    }
                    for entry in rowItem.mapEntries ?? []
                        where entry.key != "variables" && entry.key != "font_size" && entry.key != "weight"
                            && entry.key != "font" && entry.key != "emphasis" {
                        throw ProjectSettingsError(reason: "unknown source_labels row key \"\(entry.key)\"; expected variables, font_size, weight, font, emphasis.")
                    }
                    guard let varsNode = rowItem.value(for: "variables"),
                          let varItems = varsNode.listItems else {
                        throw ProjectSettingsError(reason: "each source_labels row needs variables, font_size, weight, font, emphasis.")
                    }
                    var variables: [String] = []
                    for varItem in varItems {
                        guard let name = varItem.scalarValue else {
                            throw ProjectSettingsError(reason: "source_labels variable must be a nonempty identifier.")
                        }
                        variables.append(name)
                    }
                    guard let sizeStr = rowItem.value(for: "font_size")?.scalarValue,
                          let fontSize = Int(sizeStr),
                          let weight = rowItem.value(for: "weight")?.scalarValue,
                          let font = rowItem.value(for: "font")?.scalarValue,
                          let emphasis = rowItem.value(for: "emphasis")?.scalarValue else {
                        throw ProjectSettingsError(reason: "each source_labels row needs variables, font_size, weight, font, emphasis.")
                    }
                    rows.append(SourceLabelRow(
                        variables: variables, fontSize: fontSize,
                        weight: weight, font: font, emphasis: emphasis))
                }
                sourceLabels.append(SourceLabelLayout(grammarID: grammarID, rows: rows))
            }
            try validateSourceLabels(sourceLabels)
        }
        var profilesConfig = ProfilesConfig()
        if let profilesNode = root.value(for: "profiles") {
            guard let profileEntries = profilesNode.mapEntries else {
                throw ProjectSettingsError(reason: "profiles must be a mapping with enabled and disabled lists.")
            }
            var enabledList: [String]? = nil
            var disabledList: [String] = []
            for entry in profileEntries {
                switch entry.key {
                case "enabled":
                    guard let items = entry.value.listItems else {
                        throw ProjectSettingsError(reason: "profiles.enabled must be a list of profile ids.")
                    }
                    var list: [String] = []
                    for item in items {
                        guard let id = item.scalarValue else {
                            throw ProjectSettingsError(reason: "profiles.enabled entries must be scalar strings.")
                        }
                        list.append(id)
                    }
                    enabledList = list
                case "disabled":
                    guard let items = entry.value.listItems else {
                        throw ProjectSettingsError(reason: "profiles.disabled must be a list of profile ids.")
                    }
                    for item in items {
                        guard let id = item.scalarValue else {
                            throw ProjectSettingsError(reason: "profiles.disabled entries must be scalar strings.")
                        }
                        disabledList.append(id)
                    }
                default:
                    throw ProjectSettingsError(reason: "unknown profiles key \"\(entry.key)\"; expected enabled, disabled.")
                }
            }
            if let enabled = enabledList {
                let disabledSet = Set(disabledList)
                for id in enabled {
                    if disabledSet.contains(id) {
                        throw ProjectSettingsError(reason: "field `profiles`: profile id '\(id)' cannot be in both profiles.enabled and profiles.disabled")
                    }
                }
            }
            profilesConfig = ProfilesConfig(enabled: enabledList, disabled: disabledList)
        }

        var parsedGrammar: FilenameGrammar? = nil
        if let grammarNode = root.value(for: "grammar") {
            do {
                parsedGrammar = try FilenameGrammarEngine.parseSingleGrammar(node: grammarNode)
            } catch {
                throw ProjectSettingsError(reason: "config grammar is invalid: \(error.localizedDescription)")
            }
        }

        var treeGrouping: [String]? = nil
        if let groupingNode = root.value(for: "tree_grouping") {
            guard let items = groupingNode.listItems else {
                throw ProjectSettingsError(reason: "tree_grouping must be a list of grammar field names.")
            }
            var fields: [String] = []
            for item in items {
                guard let field = item.scalarValue, !field.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    throw ProjectSettingsError(reason: "tree_grouping entries must be non-empty strings.")
                }
                guard SourceTree.groupingTokens(level: field) != nil else {
                    throw ProjectSettingsError(reason: "tree_grouping level \"\(field)\" has an empty token; join grammar tokens with '+' and name each one.")
                }
                fields.append(field)
            }
            treeGrouping = fields
        }

        if let explorerNode = root.value(for: "explorer") {
            guard explorerNode.mapEntries != nil else {
                throw ProjectSettingsError(reason: "explorer must be a YAML mapping.")
            }
            for entry in explorerNode.mapEntries ?? [] {
                if entry.key != "grouping_mode" && entry.key != "grouping_fields" {
                    throw ProjectSettingsError(reason: "unknown explorer key \"\(entry.key)\"; expected grouping_mode, grouping_fields.")
                }
            }
            if let modeNode = explorerNode.value(for: "grouping_mode") {
                guard let mode = modeNode.scalarValue, mode == "grammar" || mode == "folder" else {
                    throw ProjectSettingsError(reason: "explorer.grouping_mode must be \"grammar\" or \"folder\".")
                }
            }
            if let fieldsNode = explorerNode.value(for: "grouping_fields") {
                guard let items = fieldsNode.listItems else {
                    throw ProjectSettingsError(reason: "explorer.grouping_fields must be a list of grammar field names.")
                }
                var fields: [String] = []
                for item in items {
                    guard let field = item.scalarValue, !field.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                        throw ProjectSettingsError(reason: "explorer.grouping_fields entries must be non-empty strings.")
                    }
                    guard SourceTree.groupingTokens(level: field) != nil else {
                        throw ProjectSettingsError(reason: "explorer.grouping_fields level \"\(field)\" has an empty token; join grammar tokens with '+' and name each one.")
                    }
                    fields.append(field)
                }
                if treeGrouping == nil {
                    treeGrouping = fields
                }
            }
        }

        return ProjectSettings(
            dataRoot: dataRoot, defaultView: defaultView, defaultPreset: defaultPreset,
            developerMode: developerMode, explorerViews: explorerViews, customViews: customViews,
            sourceLabels: sourceLabels,
            profiles: profilesConfig, grammar: parsedGrammar, treeGrouping: treeGrouping)
    }

    static func parseLegacy(text: String) throws -> ProjectSettings {
        let root: YAMLNode
        do {
            root = try YAMLParser.parse(text, allowIndentlessSequences: false)
        } catch let error as YAMLParseError {
            throw ProjectSettingsError(reason: "settings YAML parse error \(error.localizedDescription).")
        } catch {
            throw ProjectSettingsError(reason: "settings could not be parsed as YAML.")
        }
        guard root.mapEntries != nil else {
            throw ProjectSettingsError(reason: "settings must be a YAML mapping.")
        }
        guard let versionStr = root.value(for: "schema_version")?.scalarValue,
              let version = Int(versionStr),
              supportedLegacySchemaVersions.contains(version) else {
            throw ProjectSettingsError(reason: "schema_version must be 1, 2 or 3; found \"\(root.value(for: "schema_version")?.scalarValue ?? "")\".")
        }
        var allowedKeys: Set<String> = ["schema_version", "data_root", "default_view", "default_preset"]
        if version == 3 {
            allowedKeys.insert("developer_mode")
            allowedKeys.insert("explorer_views")
            allowedKeys.insert("source_labels")
        }
        for entry in root.mapEntries ?? [] where !allowedKeys.contains(entry.key) {
            throw ProjectSettingsError(reason: "unknown settings key \"\(entry.key)\" for schema_version \(version).")
        }
        guard let dataRoot = root.value(for: "data_root")?.scalarValue else {
            throw ProjectSettingsError(reason: "data_root is required and must be a quoted project-relative path.")
        }
        try validateDataRoot(dataRoot)
        guard let defaultView = root.value(for: "default_view")?.scalarValue, supportedDefaultViews.contains(defaultView) else {
            throw ProjectSettingsError(reason: "default_view must be \"tree\"; found \"\(root.value(for: "default_view")?.scalarValue ?? "")\".")
        }
        let defaultPreset = root.value(for: "default_preset")?.scalarValue ?? "nature-single"
        var developerMode = false
        if let modeNode = root.value(for: "developer_mode") {
            guard let raw = modeNode.scalarValue, raw == "true" || raw == "false" else {
                throw ProjectSettingsError(reason: "developer_mode must be true or false.")
            }
            developerMode = (raw == "true")
        }
        var explorerViews: [ExplorerViewDefinition] = []
        if let viewsNode = root.value(for: "explorer_views") {
            guard let items = viewsNode.listItems else {
                throw ProjectSettingsError(reason: "explorer_views must be a YAML list of grammar_id/variable references.")
            }
            for item in items {
                guard let entries = item.mapEntries else {
                    throw ProjectSettingsError(reason: "each explorer_views entry must be a mapping with grammar_id and variable.")
                }
                for entry in entries where entry.key != "grammar_id" && entry.key != "variable" {
                    throw ProjectSettingsError(reason: "unknown explorer_views key \"\(entry.key)\"; expected grammar_id, variable.")
                }
                guard let grammarID = item.value(for: "grammar_id")?.scalarValue,
                      let variable = item.value(for: "variable")?.scalarValue else {
                    throw ProjectSettingsError(reason: "each explorer_views entry needs grammar_id and variable.")
                }
                try validateViewToken(grammarID, field: "explorer_views grammar_id")
                try validateViewToken(variable, field: "explorer_views variable")
                explorerViews.append(ExplorerViewDefinition(grammarID: grammarID, variable: variable))
            }
            let seen = explorerViews.map { "\($0.grammarID)\0\($0.variable)" }
            guard Set(seen).count == seen.count else {
                throw ProjectSettingsError(reason: "explorer_views must not repeat a (grammar_id, variable) reference.")
            }
        }
        var sourceLabels: [SourceLabelLayout] = []
        if let labelsNode = root.value(for: "source_labels") {
            guard let items = labelsNode.listItems else {
                throw ProjectSettingsError(reason: "source_labels must be a YAML list of grammar layouts.")
            }
            for item in items {
                guard item.mapEntries != nil else {
                    throw ProjectSettingsError(reason: "each source_labels entry must be a mapping with grammar_id and rows.")
                }
                for entry in item.mapEntries ?? [] where entry.key != "grammar_id" && entry.key != "rows" {
                    throw ProjectSettingsError(reason: "unknown source_labels key \"\(entry.key)\"; expected grammar_id, rows.")
                }
                guard let grammarID = item.value(for: "grammar_id")?.scalarValue,
                      let rowsNode = item.value(for: "rows"),
                      let rowItems = rowsNode.listItems else {
                    throw ProjectSettingsError(reason: "each source_labels entry needs grammar_id and rows.")
                }
                var rows: [SourceLabelRow] = []
                for rowItem in rowItems {
                    guard rowItem.mapEntries != nil else {
                        throw ProjectSettingsError(reason: "each source_labels row must be a mapping with variables, font_size, weight, font, emphasis.")
                    }
                    for entry in rowItem.mapEntries ?? []
                        where entry.key != "variables" && entry.key != "font_size" && entry.key != "weight"
                            && entry.key != "font" && entry.key != "emphasis" {
                        throw ProjectSettingsError(reason: "unknown source_labels row key \"\(entry.key)\"; expected variables, font_size, weight, font, emphasis.")
                    }
                    guard let varsNode = rowItem.value(for: "variables"),
                          let varItems = varsNode.listItems else {
                        throw ProjectSettingsError(reason: "each source_labels row needs variables, font_size, weight, font, emphasis.")
                    }
                    var variables: [String] = []
                    for varItem in varItems {
                        guard let name = varItem.scalarValue else {
                            throw ProjectSettingsError(reason: "source_labels variable must be a nonempty identifier.")
                        }
                        variables.append(name)
                    }
                    guard let sizeStr = rowItem.value(for: "font_size")?.scalarValue,
                          let fontSize = Int(sizeStr),
                          let weight = rowItem.value(for: "weight")?.scalarValue,
                          let font = rowItem.value(for: "font")?.scalarValue,
                          let emphasis = rowItem.value(for: "emphasis")?.scalarValue else {
                        throw ProjectSettingsError(reason: "each source_labels row needs variables, font_size, weight, font, emphasis.")
                    }
                    rows.append(SourceLabelRow(
                        variables: variables, fontSize: fontSize,
                        weight: weight, font: font, emphasis: emphasis))
                }
                sourceLabels.append(SourceLabelLayout(grammarID: grammarID, rows: rows))
            }
            try validateSourceLabels(sourceLabels)
        }
        return ProjectSettings(
            dataRoot: dataRoot, defaultView: defaultView, defaultPreset: defaultPreset,
            developerMode: developerMode, explorerViews: explorerViews, sourceLabels: sourceLabels)
    }
}

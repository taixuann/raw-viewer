import XCTest
@testable import RawViewCore

final class CustomViewTrustTests: XCTestCase {
    private var root: URL!
    private var globalDir: URL!
    private var projectA: URL!
    private var projectB: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("rv-trust-\(UUID().uuidString)", isDirectory: true)
        globalDir = root.appendingPathComponent("global", isDirectory: true)
        projectA = root.appendingPathComponent("project-a", isDirectory: true)
        projectB = root.appendingPathComponent("project-b", isDirectory: true)
        try FileManager.default.createDirectory(at: projectA, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: projectB, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    func testProjectIsUntrustedByDefault() {
        XCTAssertFalse(CustomViewTrustStore.isTrusted(projectRoot: projectA, globalConfigDir: globalDir))
    }

    func testTrustPersistsAcrossReads() throws {
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        // A fresh call reads the file again, which stands in for an app restart.
        XCTAssertTrue(CustomViewTrustStore.isTrusted(projectRoot: projectA, globalConfigDir: globalDir))
    }

    func testTrustOnlyCoversTheTrustedProject() throws {
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertFalse(CustomViewTrustStore.isTrusted(projectRoot: projectB, globalConfigDir: globalDir))
    }

    func testTrustRecordIsStoredInGlobalConfigNotInProject() throws {
        let before = try projectContents(projectA)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let after = try projectContents(projectA)

        XCTAssertEqual(before, after, "trusting must not write anything into the project folder")
        XCTAssertTrue(
            CustomViewTrustStore.trustFileURL(globalConfigDir: globalDir).path.hasPrefix(globalDir.path),
            "trust record lives under the global config dir"
        )
        XCTAssertFalse(
            CustomViewTrustStore.trustFileURL(globalConfigDir: globalDir).path.hasPrefix(projectA.path),
            "trust record is never inside the project"
        )
        XCTAssertTrue(FileManager.default.fileExists(atPath: CustomViewTrustStore.trustFileURL(globalConfigDir: globalDir).path))
    }

    func testProjectCannotPreTrustItselfByWritingARecord() throws {
        // A hostile project may ship a file with the same name. It must not count.
        let planted = projectA.appendingPathComponent(CustomViewTrustStore.fileName)
        try #"{"trusted":["\#(projectA.standardizedFileURL.path)"]}"#.write(to: planted, atomically: true, encoding: .utf8)
        XCTAssertFalse(CustomViewTrustStore.isTrusted(projectRoot: projectA, globalConfigDir: globalDir))
    }

    func testTrailingSlashIsTheSameProject() throws {
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let withSlash = URL(fileURLWithPath: projectA.path + "/", isDirectory: true)
        XCTAssertTrue(CustomViewTrustStore.isTrusted(projectRoot: withSlash, globalConfigDir: globalDir))
    }

    func testMalformedTrustRecordCountsAsUntrusted() throws {
        try FileManager.default.createDirectory(at: globalDir, withIntermediateDirectories: true)
        try "{not json".write(to: CustomViewTrustStore.trustFileURL(globalConfigDir: globalDir), atomically: true, encoding: .utf8)
        XCTAssertFalse(CustomViewTrustStore.isTrusted(projectRoot: projectA, globalConfigDir: globalDir))
    }

    func testTrustingTwiceKeepsOneRecord() throws {
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(CustomViewTrustStore.loadRecords(globalConfigDir: globalDir).count, 1)
    }

    func testViewCSPBlocksEveryNetworkLoad() {
        let csp = CustomViewTrustStore.viewContentSecurityPolicy
        XCTAssertTrue(csp.contains("default-src 'none'"))
        XCTAssertTrue(csp.contains("connect-src 'none'"), "no fetch, XHR, or WebSocket")
        XCTAssertTrue(csp.contains("frame-src 'none'"))
        XCTAssertTrue(csp.contains("worker-src 'none'"))
        XCTAssertFalse(csp.contains("http:"), "no http origins")
        XCTAssertFalse(csp.contains("https:"), "no https origins")
        XCTAssertFalse(csp.contains("ws:"), "no ws origins")
        XCTAssertFalse(csp.contains("*"), "no wildcard sources")
    }

    func testChangedViewFileUntrustsTheProjectAgain() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(CustomViewTrustStore.status(projectRoot: projectA, globalConfigDir: globalDir), .trusted)

        try "<p>two</p>".write(to: views.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        XCTAssertEqual(
            CustomViewTrustStore.status(projectRoot: projectA, globalConfigDir: globalDir), .changed,
            "a view file changed after trust must not stay trusted")
        XCTAssertFalse(CustomViewTrustStore.isTrusted(projectRoot: projectA, globalConfigDir: globalDir))
    }

    func testAddedAssetChangesTheDigest() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        let before = try CustomViewTrustStore.viewDigest(projectRoot: projectA)
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "window.x = 1;".write(to: views.appendingPathComponent("assets/extra.js"), atomically: true, encoding: .utf8)
        XCTAssertNotEqual(try CustomViewTrustStore.viewDigest(projectRoot: projectA), before)
    }

    func testRetrustingAfterAChangeKeepsOneRecord() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        try "<p>two</p>".write(to: views.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(CustomViewTrustStore.status(projectRoot: projectA, globalConfigDir: globalDir), .trusted)
        XCTAssertEqual(CustomViewTrustStore.loadRecords(globalConfigDir: globalDir).count, 1)
    }

    func testPathOnlyRecordsFromTheOldFormatAreIgnored() throws {
        try FileManager.default.createDirectory(at: globalDir, withIntermediateDirectories: true)
        let old = #"{"trusted":["\#(projectA.standardizedFileURL.path)"]}"#
        try old.write(to: CustomViewTrustStore.trustFileURL(globalConfigDir: globalDir), atomically: true, encoding: .utf8)
        XCTAssertEqual(CustomViewTrustStore.status(projectRoot: projectA, globalConfigDir: globalDir), .untrusted)
    }

    func testProjectWithNoViewsHasAStableDigest() throws {
        let a = try CustomViewTrustStore.viewDigest(projectRoot: projectA)
        let b = try CustomViewTrustStore.viewDigest(projectRoot: projectA)
        XCTAssertEqual(a, b)
    }

    private func makeView(in project: URL, body: String) throws -> URL {
        let views = project.appendingPathComponent(".raw-viewer/views/probe", isDirectory: true)
        try FileManager.default.createDirectory(at: views, withIntermediateDirectories: true)
        try "schema_version: 1\nid: probe\ntitle: Probe\nlayout: hybrid\nentry: index.html\n"
            .write(to: views.appendingPathComponent("view.yaml"), atomically: true, encoding: .utf8)
        try body.write(to: views.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        return views
    }

    private func projectContents(_ dir: URL) throws -> [String] {
        let items = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        return items.sorted()
    }
}

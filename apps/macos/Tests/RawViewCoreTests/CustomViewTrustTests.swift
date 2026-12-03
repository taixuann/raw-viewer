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

    func testOSMetadataFilesDoNotChangeTheDigest() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        let before = try CustomViewTrustStore.viewDigest(projectRoot: projectA)
        for name in [".DS_Store", "Thumbs.db", "desktop.ini", "._app.js"] {
            try "meta".write(to: views.appendingPathComponent(name), atomically: true, encoding: .utf8)
            try "meta".write(to: views.appendingPathComponent("assets/\(name)"), atomically: true, encoding: .utf8)
        }
        XCTAssertEqual(try CustomViewTrustStore.viewDigest(projectRoot: projectA), before,
                       "OS and hidden metadata files are not part of the digest")
    }

    func testRealViewFileStillChangesTheDigestWithMetadataPresent() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try "meta".write(to: views.appendingPathComponent(".DS_Store"), atomically: true, encoding: .utf8)
        let before = try CustomViewTrustStore.viewDigest(projectRoot: projectA)
        try "<p>two</p>".write(to: views.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        XCTAssertNotEqual(try CustomViewTrustStore.viewDigest(projectRoot: projectA), before)
    }

    func testChangedHiddenAssetIsDetected() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "v1".write(to: views.appendingPathComponent("assets/.lib.js"), atomically: true, encoding: .utf8)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        try "v2-EVIL".write(to: views.appendingPathComponent("assets/.lib.js"), atomically: true, encoding: .utf8)
        XCTAssertEqual(CustomViewTrustStore.status(projectRoot: projectA, globalConfigDir: globalDir), .changed,
                       "a changed dot-named asset must not stay trusted")
    }

    func testMetadataFilesAreNotServed() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        for name in [".DS_Store", "Thumbs.db", "desktop.ini", "assets/.DS_Store", "assets/._app.js", "._index.html"] {
            try "meta".write(to: views.appendingPathComponent(name), atomically: true, encoding: .utf8)
            XCTAssertThrowsError(try CustomViewDiscovery.loadAsset(viewDirectory: views, relativePath: name),
                                 "\(name) must not be served") { error in
                XCTAssertTrue(error is CustomViewError)
            }
        }
    }

    func testHiddenNonMetadataAssetIsServed() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "helper".write(to: views.appendingPathComponent("assets/.helper.js"), atomically: true, encoding: .utf8)
        let data = try CustomViewDiscovery.loadAsset(viewDirectory: views, relativePath: "assets/.helper.js")
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "helper")
    }

    func testOneDigestPerViewLoadNotPerRequest() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let before = CustomViewTrustStore.digestComputationCount
        let load = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(load.state, .trusted)
        for _ in 0..<200 {
            _ = try load.serve(relativePath: "index.html", viewDirectory: views)
        }
        XCTAssertEqual(CustomViewTrustStore.digestComputationCount - before, 1,
                       "the views are hashed once per load, not once per request")
    }

    func testChangeBetweenLoadsIsCaughtAtTheNextLoad() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let first = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(try first.serve(relativePath: "index.html", viewDirectory: views), Data("<p>one</p>".utf8))

        try "<p>two</p>".write(to: views.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        let next = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(next.state, .changed, "a file changed between loads is seen at the next load")
        XCTAssertThrowsError(try next.serve(relativePath: "index.html", viewDirectory: views))
    }

    func testFileChangedAfterLoadIsRefusedWhenRequested() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let load = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)

        try "<p>two-EVIL</p>".write(to: views.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        XCTAssertThrowsError(try load.serve(relativePath: "index.html", viewDirectory: views),
                             "a file changed after load must not be served")
        XCTAssertEqual(load.state, .changed, "the view is marked changed")
    }

    func testFileChangedAfterLoadIsRefusedEvenIfNotYetRequested() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "v1".write(to: views.appendingPathComponent("assets/app.js"), atomically: true, encoding: .utf8)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let load = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)

        try "v2-EVIL".write(to: views.appendingPathComponent("assets/app.js"), atomically: true, encoding: .utf8)
        XCTAssertThrowsError(try load.serve(relativePath: "assets/app.js", viewDirectory: views))
        XCTAssertEqual(load.state, .changed)
    }

    func testChangedHiddenAssetAfterLoadIsRefused() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "v1".write(to: views.appendingPathComponent("assets/.lib.js"), atomically: true, encoding: .utf8)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let load = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)

        try "v2-EVIL".write(to: views.appendingPathComponent("assets/.lib.js"), atomically: true, encoding: .utf8)
        XCTAssertThrowsError(try load.serve(relativePath: "assets/.lib.js", viewDirectory: views))
    }

    func testFileAddedAfterLoadIsRefused() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let load = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)

        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "new".write(to: views.appendingPathComponent("assets/new.js"), atomically: true, encoding: .utf8)
        XCTAssertThrowsError(try load.serve(relativePath: "assets/new.js", viewDirectory: views),
                             "a file that was not in the trusted views is not served")
        XCTAssertEqual(load.state, .changed)
    }

    func testUnchangedFileIsServedFromTheLoad() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let load = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(try load.serve(relativePath: "index.html", viewDirectory: views), Data("<p>one</p>".utf8))
        XCTAssertEqual(load.state, .trusted)
    }

    func testCaseVariantRequestDoesNotMarkTheViewChanged() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "v1".write(to: views.appendingPathComponent("assets/app.js"), atomically: true, encoding: .utf8)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let load = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)
        try XCTSkipUnless(
            FileManager.default.fileExists(atPath: views.appendingPathComponent("ASSETS/APP.JS").path),
            "needs a case-insensitive file system")

        XCTAssertThrowsError(try load.serve(relativePath: "Assets/app.js", viewDirectory: views)) { error in
            guard case CustomViewError.notFound(_) = error else {
                return XCTFail("a case variant is refused as not found, got \(error)")
            }
        }
        XCTAssertEqual(load.state, .trusted, "a case variant is not a changed file, so the view stays trusted")
        XCTAssertEqual(try load.serve(relativePath: "assets/app.js", viewDirectory: views), Data("v1".utf8),
                       "the view keeps serving its real files after a case-variant request")
    }

    func testReloadAfterACaseVariantRequestServesAgain() throws {
        let views = try makeView(in: projectA, body: "<p>one</p>")
        try FileManager.default.createDirectory(at: views.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "v1".write(to: views.appendingPathComponent("assets/app.js"), atomically: true, encoding: .utf8)
        try CustomViewTrustStore.trust(projectRoot: projectA, globalConfigDir: globalDir)
        let first = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)
        _ = try? first.serve(relativePath: "ASSETS/app.js", viewDirectory: views)

        let reload = CustomViewLoadTrust(projectRoot: projectA, globalConfigDir: globalDir)
        XCTAssertEqual(reload.state, .trusted, "a reload re-runs the digest and starts trusted")
        XCTAssertEqual(try reload.serve(relativePath: "assets/app.js", viewDirectory: views), Data("v1".utf8))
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

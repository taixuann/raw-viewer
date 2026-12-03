import XCTest
@testable import RawViewCore

final class CustomViewResponseTests: XCTestCase {
    func testTextResponsesDeclareUTF8Charset() {
        for path in ["index.html", "app.js", "style.css", "data.json", "icon.svg", "notes.txt", "table.csv"] {
            XCTAssertTrue(
                CustomViewResponse.contentType(forPath: path).contains("charset=utf-8"),
                "\(path) must declare utf-8: \(CustomViewResponse.contentType(forPath: path))")
        }
    }

    func testBinaryResponsesHaveNoCharset() {
        XCTAssertEqual(CustomViewResponse.contentType(forPath: "image.png"), "image/png")
        XCTAssertFalse(CustomViewResponse.contentType(forPath: "image.png").contains("charset"))
    }

    func testEveryViewResponseCarriesTheNoNetworkPolicyAndLength() {
        let headers = CustomViewResponse.headerFields(forPath: "index.html", byteCount: 42)
        XCTAssertEqual(headers["Content-Security-Policy"], CustomViewTrustStore.viewContentSecurityPolicy)
        XCTAssertEqual(headers["Content-Length"], "42")
        XCTAssertEqual(headers["Content-Type"], "text/html; charset=utf-8")
    }
}

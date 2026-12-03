import Foundation

/// Response headers for custom view documents and assets.
public enum CustomViewResponse {
    /// Text types carry `charset=utf-8`. WebKit decodes a text response without a
    /// charset as windows-1252, which garbles non-ASCII text (verified in WKWebView).
    public static func contentType(forPath path: String) -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml; charset=utf-8"
        case "txt", "csv": return "text/plain; charset=utf-8"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "woff2": return "font/woff2"
        default: return "application/octet-stream"
        }
    }

    /// Every view response carries the no-network policy as a header.
    public static func headerFields(forPath path: String, byteCount: Int) -> [String: String] {
        [
            "Content-Type": contentType(forPath: path),
            "Content-Length": String(byteCount),
            "Content-Security-Policy": CustomViewTrustStore.viewContentSecurityPolicy,
        ]
    }
}

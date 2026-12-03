import Foundation
import SwiftUI
import WebKit
import RawViewCore

/// Shown in place of custom views until the user trusts this project.
struct CustomViewTrustPrompt: View {
    let projectName: String
    /// True when the project was trusted before, but its view files have changed since.
    var changed: Bool = false
    let onTrust: () -> Void

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.shield")
                .font(.system(size: 28))
                .foregroundStyle(.secondary)
            Text(changed ? "Custom views changed for \(projectName)" : "Custom views are off for \(projectName)")
                .font(.headline)
            Text(changed
                 ? "The view files in this project changed since you trusted it. Review them, then trust the project again to run them."
                 : "A project's view code can run and send data over the network. Trust this project to run its custom views. You are asked once, and the choice is remembered for this project.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
            Button("Trust Project") {
                onTrust()
            }
            .keyboardShortcut(.defaultAction)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct CustomViewWebContainer: NSViewRepresentable {
    let view: DiscoveredCustomView
    let projectRoot: URL
    let selectedPaths: [String]
    @ObservedObject var model: RawViewModel

    func makeCoordinator() -> Coordinator {
        Coordinator(model: model)
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        let schemeHandler = RawViewSchemeHandler()
        context.coordinator.schemeHandler = schemeHandler
        config.setURLSchemeHandler(schemeHandler, forURLScheme: "rawview-view")

        let contentController = WKUserContentController()
        contentController.add(context.coordinator, name: "rawview")

        let bridgeScript = WKUserScript(
            source: Self.bridgeBootstrapScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        contentController.addUserScript(bridgeScript)
        config.userContentController = contentController

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.setValue(false, forKey: "drawsBackground")
        context.coordinator.webView = webView
        loadViewIfNeeded(webView: webView, coordinator: context.coordinator)
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.model = model
        loadViewIfNeeded(webView: webView, coordinator: context.coordinator)
        context.coordinator.notifySelectionIfChanged(selectedPaths)
    }

    static func dismantleNSView(_ nsView: WKWebView, coordinator: Coordinator) {
        nsView.configuration.userContentController.removeScriptMessageHandler(forName: "rawview")
        coordinator.webView = nil
    }

    private func loadViewIfNeeded(webView: WKWebView, coordinator: Coordinator) {
        coordinator.schemeHandler?.activeView = view
        let key = "\(projectRoot.path)::\(view.id)::\(view.entryURL.path)"
        // A load whose trust went stale is loaded again, which re-runs the view digest.
        let stale = coordinator.schemeHandler?.loadTrust?.state != .trusted
        guard coordinator.loadedKey != key || stale else { return }
        let switched = coordinator.loadedKey != key
        coordinator.loadedKey = key
        coordinator.lastNotifiedSelection = nil
        // Trust is checked once per view load or switch: the views are hashed here, and each
        // later request re-checks only the file it asks for.
        let trust = CustomViewLoadTrust(projectRoot: projectRoot)
        coordinator.schemeHandler?.loadTrust = trust
        coordinator.schemeHandler?.onTrustChanged = { [weak coordinator] in
            coordinator?.model?.refreshCustomViewTrust()
        }
        // The same view still differing from its trust is not reloaded: the model's gate shows
        // the trust prompt instead, so the load does not repeat.
        if !switched && trust.state != .trusted { return }

        let entryPath = view.manifest.entry.hasPrefix("/")
            ? String(view.manifest.entry.dropFirst())
            : view.manifest.entry
        if let url = URL(string: "rawview-view://\(view.id)/\(entryPath)") {
            webView.load(URLRequest(url: url))
        }
    }

    final class RawViewSchemeHandler: NSObject, WKURLSchemeHandler {
        var activeView: DiscoveredCustomView?
        var loadTrust: CustomViewLoadTrust?
        /// Called on the main actor when a request shows that the view changed since it loaded.
        var onTrustChanged: (@MainActor () -> Void)?

        func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
            guard let url = urlSchemeTask.request.url,
                  url.scheme == "rawview-view",
                  let view = activeView,
                  url.host == view.id else {
                urlSchemeTask.didFailWithError(CustomViewError.pathEscape("Invalid custom view origin."))
                return
            }
            guard let loadTrust else {
                urlSchemeTask.didFailWithError(CustomViewError.ioError("Custom views are not trusted for this project."))
                return
            }

            var relPath = url.path
            if relPath.hasPrefix("/") {
                relPath.removeFirst()
            }
            if relPath.isEmpty {
                relPath = view.manifest.entry
            }

            do {
                let data = try loadTrust.serve(relativePath: relPath, viewDirectory: view.directoryURL)
                // Every view document carries the no-network CSP as a response header.
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: CustomViewResponse.headerFields(forPath: relPath, byteCount: data.count)
                )!
                urlSchemeTask.didReceive(response)
                urlSchemeTask.didReceive(data)
                urlSchemeTask.didFinish()
            } catch CustomViewError.notFound(_), CustomViewError.missingEntry(_) {
                // A plain 404 for this request only. The view stays trusted.
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 404,
                    httpVersion: "HTTP/1.1",
                    headerFields: [:]
                )!
                urlSchemeTask.didReceive(response)
                urlSchemeTask.didFinish()
            } catch {
                if loadTrust.state == .changed {
                    let notify = onTrustChanged
                    Task { @MainActor in notify?() }
                }
                urlSchemeTask.didFailWithError(error)
            }
        }

        func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
    }

    @MainActor
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        weak var model: RawViewModel?
        weak var webView: WKWebView?
        var schemeHandler: RawViewSchemeHandler?
        var loadedKey: String?
        var lastNotifiedSelection: [String]?

        init(model: RawViewModel) {
            self.model = model
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if url.scheme == "rawview-view" || url.absoluteString == "about:blank" {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }

        func notifySelectionIfChanged(_ paths: [String]) {
            guard lastNotifiedSelection != paths, let webView else { return }
            lastNotifiedSelection = paths
            guard let data = try? JSONSerialization.data(withJSONObject: paths),
                  let json = String(data: data, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.__rawviewNotifySelection(\(json));", completionHandler: nil)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "rawview",
                  let body = message.body as? [String: Any],
                  let requestID = body["id"] as? Int,
                  let method = body["method"] as? String else {
                return
            }
            let params = body["params"] as? [String: Any] ?? [:]

            Task { @MainActor [weak self] in
                guard let self, let model = self.model else {
                    self?.reject(id: requestID, message: "RawViewModel is unavailable.")
                    return
                }
                do {
                    switch method {
                    case "files":
                        let json = try model.customViewFilesJSON()
                        self.resolve(id: requestID, rawJSON: json)
                    case "readTrace":
                        guard let path = params["path"] as? String else {
                            throw CustomViewError.invalidManifest("readTrace requires a string path.")
                        }
                        let json = try await model.customViewReadTraceJSON(path: path)
                        self.resolve(id: requestID, rawJSON: json)
                    case "selectTraces":
                        let paths = params["paths"] as? [String] ?? []
                        let options = params["options"] as? [String: Any]
                        let preset = options?["preset"] as? String
                        let focused = options?["focused"] as? String
                        model.customViewSelectTraces(paths: paths, preset: preset, focused: focused)
                        self.resolve(id: requestID, rawJSON: "null")
                    case "renderPlot":
                        let spec = params["spec"] as? [String: Any] ?? [:]
                        let paths = spec["paths"] as? [String] ?? []
                        let preset = spec["preset"] as? String
                        let x = spec["x"] as? String
                        let y = spec["y"] as? [String]
                        model.customViewRenderPlot(paths: paths, preset: preset, x: x, y: y)
                        self.resolve(id: requestID, rawJSON: "null")
                    case "getContext":
                        let activeViewID = self.schemeHandler?.activeView?.id ?? ""
                        let json = try model.customViewContextJSON(activeViewID: activeViewID)
                        self.resolve(id: requestID, rawJSON: json)
                    default:
                        throw CustomViewError.invalidManifest("Unknown window.rawview method: \(method)")
                    }
                } catch {
                    self.reject(id: requestID, message: error.localizedDescription)
                }
            }
        }

        private func resolve(id: Int, rawJSON: String) {
            webView?.evaluateJavaScript("window.__rawviewResolve(\(id), \(rawJSON));", completionHandler: nil)
        }

        private func reject(id: Int, message: String) {
            let escaped: String
            if let data = try? JSONSerialization.data(withJSONObject: message),
               let str = String(data: data, encoding: .utf8) {
                escaped = str
            } else {
                escaped = "\"Unknown bridge error\""
            }
            webView?.evaluateJavaScript("window.__rawviewReject(\(id), \(escaped));", completionHandler: nil)
        }
    }

    private static let bridgeBootstrapScript = """
    (function() {
      if (window.rawview) return;
      var nextId = 1;
      var pending = new Map();
      var listeners = new Set();

      function invoke(method, params) {
        return new Promise(function(resolve, reject) {
          var id = nextId++;
          pending.set(id, { resolve: resolve, reject: reject });
          try {
            window.webkit.messageHandlers.rawview.postMessage({
              id: id,
              method: method,
              params: params || {}
            });
          } catch (err) {
            pending.delete(id);
            reject(err);
          }
        });
      }

      window.__rawviewResolve = function(id, payload) {
        var entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        entry.resolve(payload);
      };

      window.__rawviewReject = function(id, message) {
        var entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        entry.reject(new Error(String(message)));
      };

      window.__rawviewNotifySelection = function(paths) {
        var arr = Array.isArray(paths) ? paths : [];
        listeners.forEach(function(cb) {
          try { cb(arr); } catch (e) {}
        });
      };

      window.rawview = Object.freeze({
        files: function() {
          return invoke("files", {});
        },
        readTrace: function(path) {
          return invoke("readTrace", { path: path });
        },
        selectTraces: function(paths, options) {
          return invoke("selectTraces", { paths: paths || [], options: options || {} });
        },
        renderPlot: function(spec) {
          return invoke("renderPlot", { spec: spec || {} });
        },
        getContext: function() {
          return invoke("getContext", {});
        },
        onSelectionChanged: function(cb) {
          if (typeof cb !== "function") return function() {};
          listeners.add(cb);
          return function() { listeners.delete(cb); };
        }
      });
    })();
    """
}

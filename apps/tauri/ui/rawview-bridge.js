(function (global) {
  "use strict";

  var BRIDGE_CHANNEL = "rawview:bridge";

  function getTauriInvoke() {
    if (
      global.__TAURI__ &&
      global.__TAURI__.core &&
      typeof global.__TAURI__.core.invoke === "function"
    ) {
      return global.__TAURI__.core.invoke;
    }
    throw new Error("Tauri core.invoke is unavailable");
  }

  function validateRelativePath(path) {
    if (typeof path !== "string" || path.trim().length === 0) {
      throw new Error("Trace path must be a non-empty string");
    }
    var parts = path.split(/[\\/]+/);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === "..") {
        throw new Error("Trace path must not contain '..' segments");
      }
    }
    return path;
  }

  function mapMatchOutcome(item, outcome) {
    var tokens = (outcome && outcome.tokens) || {};
    var status = (outcome && outcome.status) || "no_match";
    var isGrammarMatched =
      status === "matched" || status === "grammar_matched_no_profile";

    return {
      id: item.relative_path,
      relative_path: item.relative_path,
      filename: item.file_name,
      byte_size: item.byte_size,
      mtime: 0,
      tokens: tokens,
      is_grammar_matched: isGrammarMatched,
      profile_id: outcome && outcome.profile_id ? outcome.profile_id : null,
      instrument_id:
        outcome && outcome.instrument_id ? outcome.instrument_id : null,
      application_mode:
        (outcome && outcome.variant) || tokens["application-mode"] || null,
      support_status: status === "matched" ? "supported" : status,
      validation_state: status === "matched" ? "valid" : status,
      error: outcome && outcome.reason ? outcome.reason : null,
    };
  }

  function createRawViewBridge(options) {
    var opts = options || {};
    var invoke = opts.invoke || getTauriInvoke;
    var state = {
      projectRoot: opts.projectRoot || "",
      projectName: opts.projectName || "",
      dataRoot: opts.dataRoot || "",
      activeViewId: opts.activeViewId || "",
      defaultPreset: opts.defaultPreset || "nature-single",
      selectedPaths: Array.isArray(opts.selectedPaths)
        ? opts.selectedPaths.slice()
        : [],
    };
    var listeners = new Set();
    // The one view document the bridge serves: its frame element, the token
    // that its markup was loaded with, and a load listener. Null when no view
    // is loaded or the frame has navigated away from the view.
    var viewFrame = null;
    var detachLoadListener = null;
    var onSelectionUpdate =
      typeof opts.onSelectionUpdate === "function"
        ? opts.onSelectionUpdate
        : null;
    var onPlotRequest =
      typeof opts.onPlotRequest === "function" ? opts.onPlotRequest : null;
    var onViewLost =
      typeof opts.onViewLost === "function" ? opts.onViewLost : null;

    // The bridge stopped serving the view (it reloaded or navigated away). The
    // host can tell the user to select the view again to reconnect.
    function notifyViewLost() {
      if (onViewLost) {
        try {
          onViewLost();
        } catch (_err) {
          // A failing host callback must not affect the bridge.
        }
      }
    }

    function notifyListeners(paths) {
      var snapshot = paths.slice();
      listeners.forEach(function (cb) {
        try {
          cb(snapshot);
        } catch (_err) {
          // Isolate listener errors from other subscribers.
        }
      });
      if (viewFrame && viewFrame.element.contentWindow) {
        try {
          viewFrame.element.contentWindow.postMessage(
            {
              channel: BRIDGE_CHANNEL,
              type: "selectionChanged",
              paths: snapshot,
            },
            "*"
          );
        } catch (_err) {
          // Ignore detached iframe windows.
        }
      }
    }

    function setContext(patch) {
      if (!patch || typeof patch !== "object") return;
      if (typeof patch.projectRoot === "string") {
        state.projectRoot = patch.projectRoot;
      }
      if (typeof patch.projectName === "string") {
        state.projectName = patch.projectName;
      }
      if (typeof patch.dataRoot === "string") {
        state.dataRoot = patch.dataRoot;
      }
      if (typeof patch.activeViewId === "string") {
        state.activeViewId = patch.activeViewId;
      }
      if (typeof patch.defaultPreset === "string") {
        state.defaultPreset = patch.defaultPreset;
      }
      if (Array.isArray(patch.selectedPaths)) {
        state.selectedPaths = patch.selectedPaths.slice();
        notifyListeners(state.selectedPaths);
      }
    }

    async function files() {
      if (!state.projectRoot) {
        throw new Error("No project is currently open");
      }
      var inv = invoke();
      var report = await inv("inventory", { root: state.projectRoot });
      var sources = Array.isArray(report && report.sources)
        ? report.sources
        : [];
      var enriched = await Promise.all(
        sources.map(async function (item) {
          try {
            var outcome = await inv("match_file", {
              root: state.projectRoot,
              relativePath: item.relative_path,
            });
            return mapMatchOutcome(item, outcome);
          } catch (err) {
            return mapMatchOutcome(item, {
              status: "no_match",
              reason: err && err.message ? err.message : String(err),
            });
          }
        })
      );
      return enriched;
    }

    async function readTrace(path) {
      if (!state.projectRoot) {
        throw new Error("No project is currently open");
      }
      var validPath = validateRelativePath(path);
      var inv = invoke();
      return inv("load_measurement", {
        root: state.projectRoot,
        relativePath: validPath,
      });
    }

    async function selectTraces(paths, selectOptions) {
      var list = Array.isArray(paths) ? paths.map(String) : [];
      var opt = selectOptions || {};
      state.selectedPaths = list.slice();
      notifyListeners(state.selectedPaths);
      if (onSelectionUpdate) {
        await onSelectionUpdate(state.selectedPaths, opt);
      }
      if (onPlotRequest) {
        await onPlotRequest({
          paths: state.selectedPaths,
          preset: opt.preset || state.defaultPreset,
          focused: opt.focused || null,
        });
      }
    }

    async function renderPlot(spec) {
      var s = spec || {};
      var paths = Array.isArray(s.paths)
        ? s.paths.map(String)
        : state.selectedPaths.slice();
      if (Array.isArray(s.paths)) {
        state.selectedPaths = paths.slice();
        notifyListeners(state.selectedPaths);
      }
      if (onPlotRequest) {
        await onPlotRequest({
          paths: paths,
          preset: s.preset || state.defaultPreset,
          x: s.x || null,
          y: Array.isArray(s.y) ? s.y.slice() : null,
        });
      }
    }

    async function getContext() {
      return {
        projectName: state.projectName,
        dataRoot: state.dataRoot,
        activeViewId: state.activeViewId,
        defaultPreset: state.defaultPreset,
        selectedPaths: state.selectedPaths.slice(),
      };
    }

    function onSelectionChanged(cb) {
      if (typeof cb !== "function") {
        return function () {};
      }
      listeners.add(cb);
      return function () {
        listeners.delete(cb);
      };
    }

    var api = Object.freeze({
      files: files,
      readTrace: readTrace,
      selectTraces: selectTraces,
      renderPlot: renderPlot,
      getContext: getContext,
      onSelectionChanged: onSelectionChanged,
    });

    // Loads the view markup into the frame and binds the bridge to that load.
    // The token is new for every load and sits only in this view's markup, so
    // a page the view navigates to cannot talk to the bridge. The binding is
    // made before srcdoc is set, so calls the view makes while it is still
    // parsing are answered.
    function loadViewFrame(iframeEl, html) {
      if (!iframeEl) {
        throw new Error("A view frame is required");
      }
      var token = createToken();
      if (detachLoadListener) {
        detachLoadListener();
        detachLoadListener = null;
      }
      var frame = { element: iframeEl, token: token, loaded: false, onLoad: null };
      frame.onLoad = function () {
        if (!frame.loaded) {
          // The view's own document finished loading.
          frame.loaded = true;
          return;
        }
        // Backstop: a later load means the frame navigated. The primary drop is the
        // view's own unload message, which comes at the first navigation.
        if (viewFrame === frame) {
          viewFrame = null;
          notifyViewLost();
        }
      };
      if (typeof iframeEl.addEventListener === "function") {
        iframeEl.addEventListener("load", frame.onLoad);
        detachLoadListener = function () {
          iframeEl.removeEventListener("load", frame.onLoad);
        };
      }
      viewFrame = frame;
      iframeEl.srcdoc = injectBridgeIntoHtml(html, token);
    }

    // A request counts only if it comes from the window of the loaded view
    // frame and carries that load's token. Other windows, and pages the view
    // navigated to, have no token and are ignored.
    function isFromViewFrame(event, msg) {
      if (!viewFrame || !event.source) {
        return false;
      }
      if (event.source !== viewFrame.element.contentWindow) {
        return false;
      }
      return typeof msg.token === "string" && msg.token === viewFrame.token;
    }

    function attachMessageBridge(targetWindow) {
      var win = targetWindow || global;
      win.addEventListener("message", async function (event) {
        var msg = event && event.data;
        if (msg && msg.channel === BRIDGE_CHANNEL && msg.type === "unload") {
          // The view document is being left, so this is the first navigation. Its
          // token stops working now, before any page the view navigated to can use it.
          if (isFromViewFrame(event, msg)) {
            viewFrame = null;
            notifyViewLost();
          }
          return;
        }
        if (!msg || msg.channel !== BRIDGE_CHANNEL || msg.type !== "request") {
          return;
        }
        if (!isFromViewFrame(event, msg)) {
          return;
        }
        var id = msg.id;
        var method = msg.method;
        var params = msg.params || {};
        try {
          var result;
          if (method === "files") {
            result = await api.files();
          } else if (method === "readTrace") {
            result = await api.readTrace(params.path);
          } else if (method === "selectTraces") {
            result = await api.selectTraces(params.paths, params.options);
          } else if (method === "renderPlot") {
            result = await api.renderPlot(params.spec);
          } else if (method === "getContext") {
            result = await api.getContext();
          } else {
            throw new Error("Unknown window.rawview method: " + method);
          }
          if (event.source) {
            event.source.postMessage(
              {
                channel: BRIDGE_CHANNEL,
                type: "response",
                id: id,
                ok: true,
                result: result === undefined ? null : result,
              },
              "*"
            );
          }
        } catch (err) {
          if (event.source) {
            event.source.postMessage(
              {
                channel: BRIDGE_CHANNEL,
                type: "response",
                id: id,
                ok: false,
                error: err && err.message ? err.message : String(err),
              },
              "*"
            );
          }
        }
      });
    }

    function configure(nextOpts) {
      if (!nextOpts || typeof nextOpts !== "object") return;
      if (typeof nextOpts.onSelectionUpdate === "function") {
        onSelectionUpdate = nextOpts.onSelectionUpdate;
      }
      if (typeof nextOpts.onPlotRequest === "function") {
        onPlotRequest = nextOpts.onPlotRequest;
      }
      if (typeof nextOpts.onViewLost === "function") {
        onViewLost = nextOpts.onViewLost;
      }
    }

    return {
      api: api,
      configure: configure,
      setContext: setContext,
      loadViewFrame: loadViewFrame,
      attachMessageBridge: attachMessageBridge,
    };
  }

  function createToken() {
    var c = global.crypto;
    if (!c || typeof c.getRandomValues !== "function") {
      throw new Error("A secure random source is required for the view bridge");
    }
    var bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    return Array.prototype.map
      .call(bytes, function (b) {
        return ("0" + b.toString(16)).slice(-2);
      })
      .join("");
  }

  function createIframeBootstrapScript(token) {
    return (
      "<script>(function(){" +
      "if(window.rawview)return;" +
      "var CH=" +
      JSON.stringify(BRIDGE_CHANNEL) +
      ";" +
      "var TK=" +
      JSON.stringify(token) +
      ";" +
      "var nextId=1,pending=new Map(),listeners=new Set();" +
      "function call(method,params){" +
      "return new Promise(function(resolve,reject){" +
      "var id=nextId++;pending.set(id,{resolve:resolve,reject:reject});" +
      "try{window.parent.postMessage({channel:CH,type:'request',id:id,method:method,params:params||{},token:TK},'*');}" +
      "catch(e){pending.delete(id);reject(e);}" +
      "});}" +
      "window.addEventListener('message',function(ev){" +
      "var d=ev&&ev.data;if(!d||d.channel!==CH)return;" +
      "if(d.type==='response'){" +
      "var p=pending.get(d.id);if(!p)return;pending.delete(d.id);" +
      "if(d.ok)p.resolve(d.result);else p.reject(new Error(d.error||'Bridge error'));" +
      "}else if(d.type==='selectionChanged'){" +
      "var arr=Array.isArray(d.paths)?d.paths:[];" +
      "listeners.forEach(function(cb){try{cb(arr);}catch(_e){}});" +
      "}});" +
      "window.addEventListener('pagehide',function(){try{window.parent.postMessage({channel:CH,type:'unload',token:TK},'*');}catch(_e){}});" +
      "window.rawview=Object.freeze({" +
      "files:function(){return call('files',{});}," +
      "readTrace:function(path){return call('readTrace',{path:path});}," +
      "selectTraces:function(paths,options){return call('selectTraces',{paths:paths||[],options:options||{}});}," +
      "renderPlot:function(spec){return call('renderPlot',{spec:spec||{}});}," +
      "getContext:function(){return call('getContext',{});}," +
      "onSelectionChanged:function(cb){if(typeof cb!=='function')return function(){};listeners.add(cb);return function(){listeners.delete(cb);};}" +
      "});" +
      "})();</script>"
    );
  }

  // View code gets no network at all: no fetch, XHR, WebSocket, or external
  // image, style, font, frame, or worker loads. Inline script stays allowed so
  // the view can run, and the bridge talks to the parent with postMessage only.
  // Meta CSP policies only intersect, so view code cannot loosen this tag.
  var VIEW_FRAME_CSP =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; " +
    "connect-src 'none'; frame-src 'none'; worker-src 'none'; " +
    "form-action 'none'; base-uri 'none'";

  function createViewFrameCspTag() {
    return (
      '<meta http-equiv="Content-Security-Policy" content="' +
      VIEW_FRAME_CSP +
      '">'
    );
  }

  // Per-user trust for custom-view projects. A record holds the project root
  // and the digest of its view files. If any view file changes, the status is
  // "changed" and the project must be trusted again. The caller passes the
  // storage (localStorage in the app), so the record never lives in the
  // project folder. Records written before the digest existed use another key
  // and are ignored, so existing trust is reset once.
  function canonicalizeRoot(root) {
    var s = String(root == null ? "" : root).trim();
    var stripped = s.replace(/[\\/]+$/, "");
    return stripped.length > 0 ? stripped : s;
  }

  var TRUST_KEY = "rawview.trustedProjects.v2";

  function createTrustStore(storage, key) {
    var storageKey = key || TRUST_KEY;

    function read() {
      try {
        var parsed = JSON.parse(storage.getItem(storageKey) || "[]");
        return Array.isArray(parsed)
          ? parsed.filter(function (x) {
              return (
                !!x && typeof x.root === "string" && typeof x.digest === "string"
              );
            })
          : [];
      } catch (_err) {
        return [];
      }
    }

    // "trusted", "changed" (trusted before, but the views differ), or "untrusted".
    function status(root, digest) {
      var c = canonicalizeRoot(root);
      if (!c) {
        return "untrusted";
      }
      var entry = read().filter(function (e) {
        return e.root === c;
      })[0];
      if (!entry) {
        return "untrusted";
      }
      return digest && entry.digest === String(digest) ? "trusted" : "changed";
    }

    return Object.freeze({
      status: status,
      isTrusted: function (root, digest) {
        return status(root, digest) === "trusted";
      },
      trust: function (root, digest) {
        var c = canonicalizeRoot(root);
        if (!c) {
          throw new Error("A project root is required to trust a project");
        }
        if (!digest) {
          throw new Error("A view digest is required to trust a project");
        }
        var list = read().filter(function (e) {
          return e.root !== c;
        });
        list.push({ root: c, digest: String(digest) });
        storage.setItem(storageKey, JSON.stringify(list));
      },
    });
  }

  // The CSP tag always comes first in a fresh head. Editing the view's own
  // <head> would let a comment such as "<!--<head>-->" move the policy out of
  // effect, so the view markup is only ever placed inside <body>.
  function injectBridgeIntoHtml(html, token) {
    if (typeof token !== "string" || token.length < 16) {
      throw new Error("A per-load bridge token is required");
    }
    var source = String(html || "");
    return (
      "<!doctype html><html><head>" +
      createViewFrameCspTag() +
      createIframeBootstrapScript(token) +
      "</head><body>" +
      source +
      "</body></html>"
    );
  }

  var defaultBridge = createRawViewBridge();
  defaultBridge.attachMessageBridge(global);
  if (!global.rawview) {
    global.rawview = defaultBridge.api;
  }

  global.RawViewBridge = Object.freeze({
    createRawViewBridge: createRawViewBridge,
    createIframeBootstrapScript: createIframeBootstrapScript,
    injectBridgeIntoHtml: injectBridgeIntoHtml,
    createTrustStore: createTrustStore,
    canonicalizeRoot: canonicalizeRoot,
    VIEW_FRAME_CSP: VIEW_FRAME_CSP,
    defaultBridge: defaultBridge,
  });
})(typeof window !== "undefined" ? window : globalThis);

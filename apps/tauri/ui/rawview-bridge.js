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
    var iframeTargets = new Set();
    var onSelectionUpdate =
      typeof opts.onSelectionUpdate === "function"
        ? opts.onSelectionUpdate
        : null;
    var onPlotRequest =
      typeof opts.onPlotRequest === "function" ? opts.onPlotRequest : null;

    function notifyListeners(paths) {
      var snapshot = paths.slice();
      listeners.forEach(function (cb) {
        try {
          cb(snapshot);
        } catch (_err) {
          // Isolate listener errors from other subscribers.
        }
      });
      iframeTargets.forEach(function (win) {
        try {
          win.postMessage(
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
      });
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

    // Only the one registered view frame may talk to the bridge. Any other
    // window (a spoofed message from another frame or window) is ignored.
    function registerIframe(iframeEl) {
      if (iframeEl && iframeEl.contentWindow) {
        iframeTargets.clear();
        iframeTargets.add(iframeEl.contentWindow);
      }
    }

    function attachMessageBridge(targetWindow) {
      var win = targetWindow || global;
      win.addEventListener("message", async function (event) {
        var msg = event && event.data;
        if (!msg || msg.channel !== BRIDGE_CHANNEL || msg.type !== "request") {
          return;
        }
        if (!event.source || !iframeTargets.has(event.source)) {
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
    }

    return {
      api: api,
      configure: configure,
      setContext: setContext,
      registerIframe: registerIframe,
      attachMessageBridge: attachMessageBridge,
    };
  }

  function createIframeBootstrapScript() {
    return (
      "<script>(function(){" +
      "if(window.rawview)return;" +
      "var CH=" +
      JSON.stringify(BRIDGE_CHANNEL) +
      ";" +
      "var nextId=1,pending=new Map(),listeners=new Set();" +
      "function call(method,params){" +
      "return new Promise(function(resolve,reject){" +
      "var id=nextId++;pending.set(id,{resolve:resolve,reject:reject});" +
      "try{window.parent.postMessage({channel:CH,type:'request',id:id,method:method,params:params||{}},'*');}" +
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

  // Per-user trust for custom-view projects. The caller passes the storage
  // (localStorage in the app), so the record never lives in the project folder.
  function canonicalizeRoot(root) {
    var s = String(root == null ? "" : root).trim();
    var stripped = s.replace(/[\\/]+$/, "");
    return stripped.length > 0 ? stripped : s;
  }

  function createTrustStore(storage, key) {
    var storageKey = key || "rawview.trustedProjects";

    function read() {
      try {
        var parsed = JSON.parse(storage.getItem(storageKey) || "[]");
        return Array.isArray(parsed)
          ? parsed.filter(function (x) {
              return typeof x === "string";
            })
          : [];
      } catch (_err) {
        return [];
      }
    }

    return Object.freeze({
      isTrusted: function (root) {
        var c = canonicalizeRoot(root);
        return c.length > 0 && read().indexOf(c) !== -1;
      },
      trust: function (root) {
        var c = canonicalizeRoot(root);
        if (!c) {
          throw new Error("A project root is required to trust a project");
        }
        var list = read();
        if (list.indexOf(c) === -1) {
          list.push(c);
          storage.setItem(storageKey, JSON.stringify(list));
        }
      },
    });
  }

  // The CSP tag always comes first in a fresh head. Editing the view's own
  // <head> would let a comment such as "<!--<head>-->" move the policy out of
  // effect, so the view markup is only ever placed inside <body>.
  function injectBridgeIntoHtml(html) {
    var source = String(html || "");
    return (
      "<!doctype html><html><head>" +
      createViewFrameCspTag() +
      createIframeBootstrapScript() +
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

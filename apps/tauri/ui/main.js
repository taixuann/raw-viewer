(function () {
  "use strict";

  var invoke = window.__TAURI__.core.invoke;
  var bridge = window.RawViewBridge.defaultBridge;

  var statusEl = document.getElementById("core-status");
  var rootInput = document.getElementById("project-root-input");
  var openBtn = document.getElementById("open-project-btn");
  var viewSwitcher = document.getElementById("view-switcher");
  var inventoryListEl = document.getElementById("builtin-inventory");
  var customViewFrame = document.getElementById("custom-view-frame");
  var plotPane = document.getElementById("plot-pane");
  var plotMeta = document.getElementById("plot-meta");
  var plotSvg = document.getElementById("plot-svg");

  var appState = {
    projectRoot: "",
    customViews: [],
    activeViewId: "__builtin__",
  };

  invoke("core_status").then(function (value) {
    statusEl.textContent = value;
  });

  function renderPlotSvg(measurements, preset) {
    while (plotSvg.firstChild) {
      plotSvg.removeChild(plotSvg.firstChild);
    }
    if (!measurements || measurements.length === 0) {
      return;
    }

    var colors = ["#2563eb", "#dc2626", "#16a34a", "#9333ea", "#d97706"];
    var allPoints = [];
    var seriesList = [];

    measurements.forEach(function (m) {
      var channels = Array.isArray(m.channels) ? m.channels : [];
      if (channels.length < 2) return;
      var xs = Array.isArray(channels[0].values) ? channels[0].values : [];
      var ys = Array.isArray(channels[1].values) ? channels[1].values : [];
      var count = Math.min(xs.length, ys.length);
      var pts = [];
      for (var i = 0; i < count; i++) {
        var x = Number(xs[i]);
        var y = Number(ys[i]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          pts.push([x, y]);
          allPoints.push([x, y]);
        }
      }
      if (pts.length > 0) {
        seriesList.push(pts);
      }
    });

    if (allPoints.length === 0) {
      plotMeta.textContent += " (no numeric series; preset=" + preset + ")";
      return;
    }

    var minX = allPoints[0][0];
    var maxX = allPoints[0][0];
    var minY = allPoints[0][1];
    var maxY = allPoints[0][1];
    allPoints.forEach(function (p) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    });
    var spanX = maxX - minX || 1;
    var spanY = maxY - minY || 1;
    var pad = 16;
    var w = 400 - pad * 2;
    var h = 240 - pad * 2;

    seriesList.forEach(function (pts, idx) {
      var polyline = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "polyline"
      );
      var coords = pts
        .map(function (p) {
          var sx = pad + ((p[0] - minX) / spanX) * w;
          var sy = pad + h - ((p[1] - minY) / spanY) * h;
          return sx.toFixed(1) + "," + sy.toFixed(1);
        })
        .join(" ");
      polyline.setAttribute("fill", "none");
      polyline.setAttribute("stroke", colors[idx % colors.length]);
      polyline.setAttribute("stroke-width", "1.5");
      polyline.setAttribute("points", coords);
      plotSvg.appendChild(polyline);
    });
  }

  async function updatePlotForPaths(spec) {
    var paths = Array.isArray(spec && spec.paths) ? spec.paths : [];
    var preset = (spec && spec.preset) || "nature-single";
    if (paths.length === 0) {
      plotMeta.textContent = "No trace selected (preset: " + preset + ")";
      renderPlotSvg([], preset);
      return;
    }
    plotMeta.textContent =
      "Loading " + paths.length + " trace(s) (preset: " + preset + ")...";
    try {
      var measurements = await Promise.all(
        paths.slice(0, 12).map(function (p) {
          return window.rawview.readTrace(p);
        })
      );
      plotMeta.textContent =
        paths.length + " trace(s) selected | preset: " + preset;
      renderPlotSvg(measurements, preset);
    } catch (err) {
      plotMeta.textContent =
        "Plot error: " + (err && err.message ? err.message : String(err));
      renderPlotSvg([], preset);
    }
  }

  bridge.configure({
    onPlotRequest: updatePlotForPaths,
  });

  window.rawview.onSelectionChanged(function (paths) {
    Array.prototype.forEach.call(inventoryListEl.children, function (li) {
      if (paths.indexOf(li.dataset.path) !== -1) {
        li.classList.add("selected");
      } else {
        li.classList.remove("selected");
      }
    });
  });

  function renderBuiltinInventory(items) {
    while (inventoryListEl.firstChild) {
      inventoryListEl.removeChild(inventoryListEl.firstChild);
    }
    items.forEach(function (item) {
      var li = document.createElement("li");
      li.dataset.path = item.relative_path;
      li.textContent = item.relative_path;
      li.addEventListener("click", function () {
        window.rawview.selectTraces([item.relative_path]);
      });
      inventoryListEl.appendChild(li);
    });
  }

  // A srcdoc frame resolves relative URLs against the app, not the view folder, so a
  // view's own stylesheets, scripts and SVG images are inlined here. Each is read through
  // read_custom_view_asset, which enforces containment. Any other reference (external,
  // absolute, or escaping the view folder) is removed, with a console warning.
  function resolveViewRef(baseDir, ref) {
    var clean = String(ref).split(/[?#]/)[0];
    if (!clean || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean) || /^[\/\\]/.test(clean) || clean.indexOf("\\") !== -1) {
      return null;
    }
    var stack = [];
    var parts = (baseDir + clean).split("/");
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === "" || parts[i] === ".") continue;
      if (parts[i] === "..") {
        if (stack.length === 0) return null;
        stack.pop();
      } else {
        stack.push(parts[i]);
      }
    }
    return stack.length > 0 ? stack.join("/") : null;
  }

  function htmlAttr(tag, name) {
    var m = new RegExp("\\s" + name + "\\s*=\\s*([\"'])(.*?)\\1", "i").exec(tag);
    return m ? m[2] : null;
  }

  function isStylesheet(tag) {
    return /\brel\s*=\s*["'][^"']*stylesheet/i.test(tag);
  }

  function assetRef(tag, name) {
    var lower = name.toLowerCase();
    var kind = lower === "script" ? "script" : lower === "link" ? "style" : "img";
    var ref = null;
    if (kind === "script") ref = htmlAttr(tag, "src");
    else if (kind === "style") ref = isStylesheet(tag) ? htmlAttr(tag, "href") : null;
    else ref = htmlAttr(tag, "src");
    // data: URIs are not view files. They render as they did in v0.4.0, so they are left intact.
    if (ref === null || /^data:/i.test(ref.trim())) return null;
    return { kind: kind, ref: ref };
  }

  async function readViewRef(baseDir, viewId, ref, kind) {
    var rel = resolveViewRef(baseDir, ref);
    if (rel === null) {
      console.warn("custom view reference skipped (outside the view folder): " + ref);
      return null;
    }
    if (kind === "img" && !/\.svg$/i.test(rel)) {
      console.warn("custom view image skipped (only SVG can be inlined): " + rel);
      return null;
    }
    try {
      return await invoke("read_custom_view_asset", {
        root: appState.projectRoot,
        viewId: viewId,
        relPath: rel,
      });
    } catch (err) {
      console.warn("custom view asset not loaded: " + rel + " (" + err + ")");
      return null;
    }
  }

  function escapeClosingTag(text, tagName) {
    return text.replace(new RegExp("</(" + tagName + ")", "gi"), "<\\/$1");
  }

  function isDataRef(ref) {
    return /^data:/i.test(String(ref).trim());
  }

  function isExternalUrl(ref) {
    var r = String(ref).trim();
    return !isDataRef(r) && /^([a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(r);
  }

  // srcset, iframe src and CSS url() can also fetch. They cannot be inlined, so srcset and
  // iframe src keep only data: values, and CSS url() keeps everything except external targets.
  function neutraliseExternalFetches(html) {
    var out = html.replace(/<(img|source)\b[^>]*>/gi, function (tag) {
      return tag.replace(/(\ssrcset\s*=\s*)(["'])(.*?)\2/i, function (all, prefix, quote, value) {
        // Keep the value only if nothing is left after removing data: URIs and width/density descriptors.
        var rest = value
          .replace(/data:[^\s,]*(,[^\s,]*)?/gi, "")
          .replace(/\s+\d+(\.\d+)?[wx]\b/gi, "")
          .replace(/[\s,]/g, "");
        return rest === "" ? all : "";
      });
    });
    out = out.replace(/<iframe\b[^>]*>/gi, function (tag) {
      return tag.replace(/(\ssrc\s*=\s*)(["'])(.*?)\2/i, function (all, prefix, quote, value) {
        return isDataRef(value) ? all : "";
      });
    });
    return out.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, function (block) {
      return block.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, function (all, quote, target) {
        return isExternalUrl(target) ? "url()" : all;
      });
    });
  }

  async function inlineViewAssets(html, entry, viewId) {
    var baseDir = entry.indexOf("/") === -1 ? "" : entry.slice(0, entry.lastIndexOf("/") + 1);
    var assetTags = /<(script|link|img)\b[^>]*>(?:\s*<\/script\s*>)?/gi;

    var jobs = [];
    html.replace(assetTags, function (tag, name) {
      var asset = assetRef(tag, name);
      if (asset !== null) jobs.push(asset);
      return tag;
    });

    var loaded = {};
    for (var i = 0; i < jobs.length; i++) {
      var key = jobs[i].kind + "\n" + jobs[i].ref;
      if (!Object.prototype.hasOwnProperty.call(loaded, key)) {
        loaded[key] = await readViewRef(baseDir, viewId, jobs[i].ref, jobs[i].kind);
      }
    }

    return html.replace(assetTags, function (tag, name) {
      var asset = assetRef(tag, name);
      if (asset === null) return tag;
      var content = loaded[asset.kind + "\n" + asset.ref];
      if (asset.kind === "script") {
        if (content === null) return "";
        var open = tag
          .replace(/\s+src\s*=\s*(["'])[^"']*\1/i, "")
          .replace(/<\/script\s*>$/i, "");
        return open + escapeClosingTag(content, "script") + "</script>";
      }
      if (asset.kind === "style") {
        return content === null ? "" : "<style>" + escapeClosingTag(content, "style") + "</style>";
      }
      if (content === null) {
        return tag.replace(/\s+src\s*=\s*(["'])[^"']*\1/i, "");
      }
      return tag.replace(/(\ssrc\s*=\s*)(["'])[^"']*\2/i, function (_all, prefix, quote) {
        return prefix + quote + "data:image/svg+xml;charset=utf-8," + encodeURIComponent(content) + quote;
      });
    });
  }

  async function switchView(viewId) {
    appState.activeViewId = viewId;
    if (viewId === "__builtin__") {
      customViewFrame.style.display = "none";
      customViewFrame.removeAttribute("srcdoc");
      inventoryListEl.style.display = "block";
      plotPane.classList.remove("hidden");
      bridge.setContext({ activeViewId: "" });
      var items = await window.rawview.files();
      renderBuiltinInventory(items);
      return;
    }

    var view = appState.customViews.find(function (v) {
      return v.id === viewId;
    });
    if (!view) return;

    inventoryListEl.style.display = "none";
    customViewFrame.style.display = "block";
    if (view.layout === "full") {
      plotPane.classList.add("hidden");
    } else {
      plotPane.classList.remove("hidden");
    }

    bridge.setContext({
      activeViewId: view.id,
      defaultPreset: view.default_preset || "nature-single",
    });

    var entry = view.entry || "index.html";
    var html = await invoke("read_custom_view_asset", {
      root: appState.projectRoot,
      viewId: view.id,
      relPath: entry,
    });
    html = neutraliseExternalFetches(await inlineViewAssets(html, entry, view.id));
    customViewFrame.srcdoc = window.RawViewBridge.injectBridgeIntoHtml(html);
    customViewFrame.onload = function () {
      bridge.registerIframe(customViewFrame);
    };
  }

  async function openProject(root) {
    var trimmed = String(root || "").trim();
    if (!trimmed) return;
    var summary = await invoke("open_project", { root: trimmed });
    var views = [];
    var skipped = [];
    var listError = "";
    try {
      var report = await invoke("list_custom_views_report", { root: trimmed });
      views = report && Array.isArray(report.views) ? report.views : [];
      skipped = report && Array.isArray(report.skipped) ? report.skipped : [];
    } catch (err) {
      // A broken custom view must not stop the project from opening; the built-in inventory still works.
      listError = String(err && err.message ? err.message : err);
    }

    appState.projectRoot = summary.root || trimmed;
    appState.customViews = views;
    if (listError) {
      plotMeta.textContent = "Custom views not loaded: " + listError;
    } else if (skipped.length > 0) {
      // Each skipped entry is named with its reason, so a stray file or broken view is visible.
      plotMeta.textContent =
        "Skipped custom view entries: " +
        skipped.map(function (s) { return s.name + " (" + s.reason + ")"; }).join("; ");
    }

    var parts = appState.projectRoot.split(/[\\/]+/).filter(Boolean);
    bridge.setContext({
      projectRoot: appState.projectRoot,
      projectName: parts[parts.length - 1] || "Project",
      dataRoot: summary.data_root || "",
      activeViewId: "",
      defaultPreset: "nature-single",
      selectedPaths: [],
    });

    while (viewSwitcher.firstChild) {
      viewSwitcher.removeChild(viewSwitcher.firstChild);
    }
    var builtinOpt = document.createElement("option");
    builtinOpt.value = "__builtin__";
    builtinOpt.textContent = "Inventory (Built-in)";
    viewSwitcher.appendChild(builtinOpt);

    appState.customViews.forEach(function (v) {
      var opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.title || v.id;
      viewSwitcher.appendChild(opt);
    });
    viewSwitcher.disabled = false;

    if (appState.customViews.length > 0) {
      viewSwitcher.value = appState.customViews[0].id;
      await switchView(appState.customViews[0].id);
    } else {
      viewSwitcher.value = "__builtin__";
      await switchView("__builtin__");
    }
  }

  openBtn.addEventListener("click", function () {
    openProject(rootInput.value).catch(function (err) {
      plotMeta.textContent =
        "Open project failed: " + (err && err.message ? err.message : String(err));
    });
  });

  viewSwitcher.addEventListener("change", function () {
    switchView(viewSwitcher.value).catch(function (err) {
      plotMeta.textContent =
        "Switch view failed: " + (err && err.message ? err.message : String(err));
    });
  });
})();

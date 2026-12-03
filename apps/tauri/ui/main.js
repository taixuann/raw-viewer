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

  // A project's custom views run only after the user trusts that project.
  // Trust lives in the app's own localStorage, never in the project folder.
  var trustStore = window.RawViewBridge.createTrustStore(window.localStorage);
  var trustBanner = null;

  function showTrustBanner(show) {
    if (!trustBanner) {
      trustBanner = document.createElement("div");
      trustBanner.id = "custom-view-trust";
      trustBanner.style.padding = "8px 12px";
      trustBanner.style.borderBottom = "1px solid rgba(128, 128, 128, 0.25)";
      var message = document.createElement("span");
      message.textContent =
        "This project's custom views are off. View code can run and send data over the network, so trust the project to run them. ";
      var trustBtn = document.createElement("button");
      trustBtn.id = "trust-project-btn";
      trustBtn.textContent = "Trust project";
      trustBtn.addEventListener("click", function () {
        trustStore.trust(appState.projectRoot);
        showTrustBanner(false);
        if (appState.customViews.length > 0) {
          viewSwitcher.value = appState.customViews[0].id;
          switchView(appState.customViews[0].id).catch(function (err) {
            plotMeta.textContent =
              "Switch view failed: " + (err && err.message ? err.message : String(err));
          });
        }
      });
      trustBanner.appendChild(message);
      trustBanner.appendChild(trustBtn);
      customViewFrame.parentNode.insertBefore(trustBanner, customViewFrame);
    }
    trustBanner.style.display = show ? "block" : "none";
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

    if (!trustStore.isTrusted(appState.projectRoot)) {
      showTrustBanner(true);
      viewSwitcher.value = "__builtin__";
      await switchView("__builtin__");
      return;
    }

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

    var html = await invoke("read_custom_view_asset", {
      root: appState.projectRoot,
      viewId: view.id,
      relPath: view.entry || "index.html",
    });
    customViewFrame.srcdoc = window.RawViewBridge.injectBridgeIntoHtml(html);
    customViewFrame.onload = function () {
      bridge.registerIframe(customViewFrame);
    };
  }

  async function openProject(root) {
    var trimmed = String(root || "").trim();
    if (!trimmed) return;
    var summary = await invoke("open_project", { root: trimmed });
    var views = await invoke("list_custom_views", { root: trimmed });

    appState.projectRoot = summary.root || trimmed;
    appState.customViews = Array.isArray(views) ? views : [];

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

    var hasCustomViews = appState.customViews.length > 0;
    var trusted = trustStore.isTrusted(appState.projectRoot);
    showTrustBanner(hasCustomViews && !trusted);
    if (hasCustomViews && trusted) {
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

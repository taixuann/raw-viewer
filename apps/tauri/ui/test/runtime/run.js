// Runtime check of the real Tauri UI in headless Chrome.
//   node apps/tauri/ui/test/runtime/run.js
// Serves the real index.html, main.js and rawview-bridge.js with the CSP from
// src-tauri/tauri.conf.json as a response header. Only the Tauri IPC is mocked.
// The probe view tries network access against a counting server.
// Chrome stands in for WKWebView/WebView2 here: this checks the CSP semantics
// the app relies on, not the native webview itself.
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const UI_DIR = path.resolve(__dirname, "..", "..");
const CONF = path.resolve(UI_DIR, "..", "src-tauri", "tauri.conf.json");
const CHROME =
  process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const APP_PORT = 18431;
const NET_PORT = 18432;
const NET = `http://127.0.0.1:${NET_PORT}`;

const csp = JSON.parse(fs.readFileSync(CONF, "utf8")).app.security.csp;
assert.ok(csp && csp.includes("connect-src"), "tauri.conf.json has a CSP");

const netHits = [];

const MOCK_JS = `
(function () {
  var params = new URLSearchParams(location.search);
  window.__TAURI__ = {
    core: {
      invoke: function (cmd) {
        switch (cmd) {
          case "core_status": return Promise.resolve("ready");
          case "open_project": return Promise.resolve({ root: "/test/project-a", data_root: "" });
          case "list_custom_views": return Promise.resolve([
            { id: "probe", title: "Probe", layout: "hybrid", entry: "index.html", default_preset: "nature-single" }
          ]);
          case "read_custom_view_asset": return fetch("/__test/probe-view.html").then(function (r) { return r.text(); });
          case "inventory": return Promise.resolve({ sources: [] });
          default: return Promise.resolve(null);
        }
      }
    }
  };
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (d && d.channel === "probe") {
      var out = document.createElement("pre");
      out.id = "probe-out";
      out.textContent = JSON.stringify(d.result);
      document.body.appendChild(out);
    }
  });
  document.addEventListener("DOMContentLoaded", function () {
    document.getElementById("project-root-input").value = "/test/project-a";
    document.getElementById("open-project-btn").click();
    if (params.get("clicktrust") === "1") {
      setTimeout(function () {
        var b = document.getElementById("trust-project-btn");
        if (b) b.click();
      }, 600);
    }
  });
})();
`;

function probeView() {
  return `<!doctype html><html><head>
<meta charset="utf-8">
<link rel="stylesheet" href="${NET}/style.css">
</head><body>
<img src="${NET}/img.png">
<script>
(function () {
  var NET = ${JSON.stringify(NET)};
  var result = { marker: "ran", attempts: {}, violations: [] };
  document.addEventListener("securitypolicyviolation", function (e) {
    result.violations.push(e.effectiveDirective);
  });
  function settle(name) {
    return {
      ok: function () { result.attempts[name] = "ok"; },
      blocked: function () { result.attempts[name] = result.attempts[name] || "blocked"; }
    };
  }
  try {
    var s = settle("fetch");
    fetch(NET + "/fetch").then(s.ok, s.blocked);
  } catch (e) { result.attempts.fetch = "threw"; }
  try {
    var x = new XMLHttpRequest();
    x.open("GET", NET + "/xhr");
    x.onload = function () { result.attempts.xhr = "ok"; };
    x.onerror = function () { result.attempts.xhr = result.attempts.xhr || "blocked"; };
    x.send();
  } catch (e) { result.attempts.xhr = "threw"; }
  try {
    var w = new WebSocket("ws://127.0.0.1:${NET_PORT}/ws");
    w.onopen = function () { result.attempts.websocket = "ok"; };
    w.onerror = function () { result.attempts.websocket = result.attempts.websocket || "blocked"; };
  } catch (e) { result.attempts.websocket = "threw"; }
  var img = new Image();
  img.onload = function () { result.attempts.image = "ok"; };
  img.onerror = function () { result.attempts.image = result.attempts.image || "blocked"; };
  img.src = NET + "/img2.png";
  result.attempts.ipc = "not-attempted";
  setTimeout(function () {
    parent.postMessage({ channel: "probe", result: result }, "*");
  }, 2500);
})();
</script>
</body></html>`;
}

function serveApp(req, res) {
  let body;
  let type = "text/plain";
  const pathname = req.url.split("?")[0];
  if (pathname === "/index.html" || pathname === "/") {
    const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
    body = html.replace(
      '<script src="rawview-bridge.js"></script>',
      '<script src="/__test/mock.js"></script>\n    <script src="rawview-bridge.js"></script>'
    );
    type = "text/html";
  } else if (pathname === "/__test/mock.js") {
    body = MOCK_JS;
    type = "application/javascript";
  } else if (pathname === "/__test/probe-view.html") {
    body = probeView();
    type = "text/html";
  } else if (/^\/(rawview-bridge|main)\.js$/.test(pathname)) {
    body = fs.readFileSync(path.join(UI_DIR, pathname.slice(1)), "utf8");
    type = "application/javascript";
  } else {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": `${type}; charset=utf-8`,
    "Content-Security-Policy": csp,
  });
  res.end(body);
}

function serveNet(req, res) {
  netHits.push(`${req.method} ${req.url}`);
  res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
  res.end("net");
}

const CDP_PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Opens the app in headless Chrome over the DevTools protocol, reads the page
// state after the probe has had time to run, then closes Chrome cleanly so the
// profile keeps its localStorage.
async function runChrome(profile, query) {
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--disable-background-networking",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  const exited = new Promise((resolve) => chrome.on("exit", resolve));
  try {
    let page = null;
    for (let i = 0; i < 100 && !page; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        page = list.find((t) => t.type === "page") || null;
      } catch (_e) {
        // Chrome is still starting.
      }
      if (!page) await sleep(200);
    }
    assert.ok(page, "Chrome exposed a page target");

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    let nextId = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });

    const logs = [];
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === "Network.loadingFailed") logs.push("FAILED " + m.params.errorText + " " + m.params.type);
      if (m.method === "Network.responseReceived") logs.push("RESP " + m.params.response.status + " " + m.params.response.url);
      if (m.method === "Log.entryAdded") logs.push("LOG " + m.params.entry.text);
      if (m.method === "Runtime.consoleAPICalled") logs.push("CONSOLE " + m.params.args.map((a) => a.value || a.description).join(" "));
    });
    await send("Network.enable");
    await send("Log.enable");
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Page.navigate", { url: `http://127.0.0.1:${APP_PORT}/index.html${query}` });
    await sleep(6000);
    const evalResult = await send("Runtime.evaluate", {
      returnByValue: true,
      expression: `JSON.stringify({
        href: location.href,
        title: document.title,
        probe: document.getElementById("probe-out") ? document.getElementById("probe-out").textContent : null,
        banner: document.getElementById("custom-view-trust") ? document.getElementById("custom-view-trust").style.display : null,
        srcdoc: document.getElementById("custom-view-frame") ? document.getElementById("custom-view-frame").hasAttribute("srcdoc") : null,
        core: document.getElementById("core-status") ? document.getElementById("core-status").textContent : null,
        trustBtn: !!document.getElementById("trust-project-btn"),
        frameDisplay: document.getElementById("custom-view-frame") ? getComputedStyle(document.getElementById("custom-view-frame")).display : null,
        viewValue: document.getElementById("view-switcher") ? document.getElementById("view-switcher").value : null,
        plotMeta: document.getElementById("plot-meta") ? document.getElementById("plot-meta").textContent : null,
        logs: window.__logs || null
      })`,
    });
    await send("Browser.close");
    ws.close();
    if (process.env.RV_DEBUG) console.error(logs.join("\n"));
    const value = evalResult.result && evalResult.result.result && evalResult.result.result.value;
    if (typeof value !== "string") {
      throw new Error("evaluate returned no value: " + JSON.stringify(evalResult).slice(0, 600));
    }
    return JSON.parse(value);
  } finally {
    await Promise.race([exited, sleep(5000)]);
    chrome.kill("SIGKILL");
    await Promise.race([exited, sleep(2000)]);
  }
}

function probeFromState(state) {
  return state.probe === null ? null : JSON.parse(state.probe);
}

function bannerShownFromState(state) {
  return state.banner === "block";
}

async function main() {
  const appServer = http.createServer(serveApp);
  const netServer = http.createServer(serveNet);
  netServer.on("upgrade", (req, socket) => {
    netHits.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  await new Promise((r) => appServer.listen(APP_PORT, "127.0.0.1", r));
  await new Promise((r) => netServer.listen(NET_PORT, "127.0.0.1", r));

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "rv-tauri-chrome-"));
  const report = {};
  try {
    // 1. Untrusted: the view must not run, the banner must show, no srcdoc is set.
    netHits.length = 0;
    const stateA = await runChrome(profile, "");
    report.untrusted = {
      probeRan: probeFromState(stateA) !== null,
      bannerShown: bannerShownFromState(stateA),
      srcdocSet: stateA.srcdoc,
      coreStatus: stateA.core === "ready",
      networkRequests: netHits.length,
    };
    assert.equal(report.untrusted.probeRan, false, "untrusted: view must not run");
    assert.equal(report.untrusted.bannerShown, true, "untrusted: trust banner shown");
    assert.equal(report.untrusted.srcdocSet, false, "untrusted: no srcdoc set");
    assert.equal(report.untrusted.networkRequests, 0);

    // 2. Click Trust: the view runs; its network attempts must all fail, and the server sees nothing.
    netHits.length = 0;
    const stateB = await runChrome(profile, "?clicktrust=1");
    const outB = probeFromState(stateB);
    if (process.env.RV_DEBUG) console.error("STATE_B " + JSON.stringify(stateB));
    report.afterTrust = {
      probeRan: outB !== null && outB.marker === "ran",
      attempts: outB ? outB.attempts : null,
      cspViolations: outB ? outB.violations.length : null,
      bannerShown: bannerShownFromState(stateB),
      networkRequests: netHits.slice(),
    };
    assert.equal(report.afterTrust.probeRan, true, "after trust: view runs");
    assert.equal(report.afterTrust.networkRequests.length, 0, "view network requests reach server: 0");
    assert.ok(report.afterTrust.cspViolations > 0, "CSP reported violations for blocked loads");
    for (const [name, state] of Object.entries(outB.attempts)) {
      assert.notEqual(state, "ok", `${name} must not succeed`);
    }

    // 3. Reload with no click: trust persisted in this profile's storage.
    netHits.length = 0;
    const stateC = await runChrome(profile, "");
    const outC = probeFromState(stateC);
    report.persisted = {
      probeRan: outC !== null && outC.marker === "ran",
      bannerShown: bannerShownFromState(stateC),
      networkRequests: netHits.length,
    };
    assert.equal(report.persisted.probeRan, true, "trust persists across reload");
    assert.equal(report.persisted.bannerShown, false, "banner hidden once trusted");
    assert.equal(report.persisted.networkRequests, 0);

    report.profileDirOutsideProject = !profile.startsWith("/test/project-a");
    console.log(JSON.stringify(report, null, 2));
    console.log("RUNTIME_PASS");
  } finally {
    appServer.close();
    netServer.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("RUNTIME_FAIL", err && err.message);
  process.exitCode = 1;
});

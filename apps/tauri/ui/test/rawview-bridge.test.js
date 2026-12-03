// Run with: node --test apps/tauri/ui/test/
// Loads the real rawview-bridge.js into a VM with a fake window.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const BRIDGE_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "rawview-bridge.js"),
  "utf8"
);

function fakeWindowTarget() {
  const posted = [];
  return {
    posted,
    postMessage(data, origin) {
      posted.push({ data, origin });
    },
  };
}

function loadBridge(invoke) {
  const listeners = [];
  const win = {
    addEventListener(type, cb) {
      if (type === "message") listeners.push(cb);
    },
    __TAURI__: { core: { invoke: invoke || (() => Promise.resolve(null)) } },
  };
  // Node's webcrypto stands in for the browser crypto the bridge expects.
  win.crypto = require("node:crypto").webcrypto;
  const ctx = { window: win };
  vm.createContext(ctx);
  vm.runInContext(BRIDGE_SOURCE, ctx);
  return {
    win,
    bridge: win.RawViewBridge,
    deliver(event) {
      listeners.forEach((cb) => cb(event));
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));


const TOKEN = "0123456789abcdef0123456789abcdef";
const DIGEST = "d1g3st";

function fakeFrame(contentWindow) {
  const listeners = {};
  return {
    contentWindow,
    srcdoc: "",
    addEventListener(type, cb) {
      (listeners[type] = listeners[type] || []).push(cb);
    },
    removeEventListener(type, cb) {
      listeners[type] = (listeners[type] || []).filter((x) => x !== cb);
    },
    fire(type) {
      (listeners[type] || []).slice().forEach((cb) => cb({ type }));
    },
  };
}

// The token the bridge put in the view markup for the latest load.
function tokenFrom(frame) {
  const m = /var TK=("[0-9a-f]+")/.exec(frame.srcdoc);
  assert.ok(m, "bootstrap carries the load token");
  return JSON.parse(m[1]);
}

test("a view frame's request is ignored when it lacks the load's token", async () => {
  const calls = [];
  const { bridge, deliver } = loadBridge(async (cmd) => {
    calls.push(cmd);
    return { sources: [] };
  });
  const viewWin = fakeWindowTarget();
  bridge.defaultBridge.loadViewFrame(fakeFrame(viewWin), "<p>v</p>");

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 1, method: "getContext", params: {} },
    source: viewWin,
  });
  await flush();
  assert.equal(viewWin.posted.length, 0, "request without token gets no response");
  assert.deepEqual(calls, []);
});

test("a message from another window is ignored even with a valid token", async () => {
  const { bridge, deliver } = loadBridge();
  const viewWin = fakeWindowTarget();
  const spoof = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<p>v</p>");
  const token = tokenFrom(frame);

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 1, method: "getContext", params: {}, token },
    source: spoof,
  });
  await flush();
  assert.equal(spoof.posted.length, 0, "spoofed source must get no response");
  assert.equal(viewWin.posted.length, 0);
});

test("a request made while the view is still loading is answered", async () => {
  const calls = [];
  const { bridge, deliver } = loadBridge(async (cmd) => {
    calls.push(cmd);
    return { sources: [] };
  });
  bridge.defaultBridge.setContext({ projectRoot: "/projects/a" });
  const viewWin = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<script>rawview.files()</script>");
  const token = tokenFrom(frame);

  // No load event has fired yet: this is the parse-time call from the view.
  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 2, method: "files", params: {}, token },
    source: viewWin,
  });
  await flush();
  assert.equal(viewWin.posted.length, 1, "parse-time request gets one response");
  assert.equal(viewWin.posted[0].data.ok, true);
  assert.equal(viewWin.posted[0].data.id, 2);
  assert.deepEqual(calls, ["inventory"]);
});

test("the view frame gets its response, and other windows get nothing", async () => {
  const { bridge, deliver } = loadBridge();
  const viewWin = fakeWindowTarget();
  const other = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<p>v</p>");
  const token = tokenFrom(frame);

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 3, method: "getContext", params: {}, token },
    source: viewWin,
  });
  await flush();

  assert.equal(viewWin.posted.length, 1);
  assert.equal(viewWin.posted[0].data.ok, true);
  assert.equal(viewWin.posted[0].data.id, 3);
  assert.equal(other.posted.length, 0);
});

test("a second load replaces the first: the old token no longer works", async () => {
  const { bridge, deliver } = loadBridge();
  const oldWin = fakeWindowTarget();
  const newWin = fakeWindowTarget();
  const oldFrame = fakeFrame(oldWin);
  const newFrame = fakeFrame(newWin);
  bridge.defaultBridge.loadViewFrame(oldFrame, "<p>old</p>");
  const oldToken = tokenFrom(oldFrame);
  bridge.defaultBridge.loadViewFrame(newFrame, "<p>new</p>");

  assert.notEqual(tokenFrom(newFrame), oldToken, "each load gets its own token");
  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 4, method: "getContext", params: {}, token: oldToken },
    source: oldWin,
  });
  await flush();
  assert.equal(oldWin.posted.length, 0, "replaced frame is no longer trusted");
});

test("after the frame navigates away, the navigated page gets no bridge access", async () => {
  const { bridge, deliver } = loadBridge();
  const viewWin = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<p>v</p>");
  const token = tokenFrom(frame);

  frame.fire("load"); // the view's own document
  frame.fire("load"); // the frame navigated to another page

  // The navigated page reuses the same window object but has no token.
  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 5, method: "getContext", params: {}, token },
    source: viewWin,
  });
  await flush();
  assert.equal(viewWin.posted.length, 0, "forged or replayed token after navigation gets no response");

  bridge.defaultBridge.setContext({ selectedPaths: ["a.csv"] });
  assert.equal(viewWin.posted.length, 0, "selection is not broadcast to a navigated page");
});

test("the first navigation ends the bridge: a token handed to the next page gets nothing", async () => {
  const { bridge, deliver } = loadBridge();
  const viewWin = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<p>v</p>");
  const token = tokenFrom(frame);

  // The view document reports it is being left, before the next page exists.
  deliver({
    data: { channel: "rawview:bridge", type: "unload", token },
    source: viewWin,
  });
  // The view handed its token to the page it navigated to. That page's request gets nothing.
  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 7, method: "getContext", params: {}, token },
    source: viewWin,
  });
  await flush();
  assert.equal(viewWin.posted.length, 0, "no response after the first navigation");

  bridge.defaultBridge.setContext({ selectedPaths: ["a.csv"] });
  assert.equal(viewWin.posted.length, 0, "no selection broadcast after the first navigation");
});

test("an unload carrying a stale token does not drop the current view", async () => {
  const { bridge, deliver } = loadBridge();
  const viewWin = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<p>v</p>");
  const token = tokenFrom(frame);

  deliver({
    data: { channel: "rawview:bridge", type: "unload", token: "ffffffffffffffffffffffffffffffff" },
    source: viewWin,
  });
  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 8, method: "getContext", params: {}, token },
    source: viewWin,
  });
  await flush();
  assert.equal(viewWin.posted.length, 1, "the live view is still answered");
});

test("a view that reloads or navigates away is reported as lost, and its token stops working", async () => {
  const lost = [];
  const { bridge, deliver } = loadBridge();
  bridge.defaultBridge.configure({ onViewLost: () => lost.push(true) });
  const viewWin = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<p>v</p>");
  const token = tokenFrom(frame);

  // location.reload() or a navigation: the view document reports unload.
  deliver({ data: { channel: "rawview:bridge", type: "unload", token }, source: viewWin });
  assert.equal(lost.length, 1, "the page is told the view was lost");

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 10, method: "getContext", params: {}, token },
    source: viewWin,
  });
  await flush();
  assert.equal(viewWin.posted.length, 0, "a lost view gets no answers");
});

test("selecting a view again after it was lost reconnects the bridge", async () => {
  const { bridge, deliver } = loadBridge();
  const oldWin = fakeWindowTarget();
  const oldFrame = fakeFrame(oldWin);
  bridge.defaultBridge.loadViewFrame(oldFrame, "<p>old</p>");
  const oldToken = tokenFrom(oldFrame);
  deliver({ data: { channel: "rawview:bridge", type: "unload", token: oldToken }, source: oldWin });

  const newWin = fakeWindowTarget();
  const newFrame = fakeFrame(newWin);
  bridge.defaultBridge.loadViewFrame(newFrame, "<p>new</p>");
  const newToken = tokenFrom(newFrame);
  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 11, method: "getContext", params: {}, token: newToken },
    source: newWin,
  });
  await flush();
  assert.equal(newWin.posted.length, 1, "the newly selected view is answered");
});

test("the view bootstrap reports its own unload before it is left", () => {
  const { bridge } = loadBridge();
  const out = bridge.injectBridgeIntoHtml("<p>v</p>", TOKEN);
  assert.match(out, /pagehide/, "bootstrap listens for pagehide");
  assert.match(out, /type:'unload'/, "bootstrap reports unload to the parent");
});

test("the view's own load does not drop the bridge", async () => {
  const { bridge, deliver } = loadBridge();
  const viewWin = fakeWindowTarget();
  const frame = fakeFrame(viewWin);
  bridge.defaultBridge.loadViewFrame(frame, "<p>v</p>");
  const token = tokenFrom(frame);
  frame.fire("load");

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 6, method: "getContext", params: {}, token },
    source: viewWin,
  });
  await flush();
  assert.equal(viewWin.posted.length, 1, "view still answered after its own load");
});

test("selection broadcasts reach only the loaded view frame", () => {
  const { bridge } = loadBridge();
  const viewWin = fakeWindowTarget();
  const spoof = fakeWindowTarget();
  bridge.defaultBridge.loadViewFrame(fakeFrame(viewWin), "<p>v</p>");
  bridge.defaultBridge.setContext({ selectedPaths: ["a.csv"] });

  assert.equal(viewWin.posted.length, 1);
  assert.equal(viewWin.posted[0].data.type, "selectionChanged");
  assert.equal(spoof.posted.length, 0);
});

// The viewer UI (main.js) on a small fake DOM. The dropdown behaves as a browser's does:
// picking the value it already shows fires no change event.
class FakeElement {
  constructor(id) {
    this.id = id || "";
    this.value = "";
    this.disabled = false;
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.classList = { add() {}, remove() {} };
    this.listeners = {};
    this.text = "";
  }
  get textContent() {
    return this.text;
  }
  set textContent(v) {
    this.text = String(v);
    this.children = [];
  }
  get firstChild() {
    return this.children[0] || null;
  }
  addEventListener(type, cb) {
    (this.listeners[type] = this.listeners[type] || []).push(cb);
  }
  removeEventListener(type, cb) {
    this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== cb);
  }
  fire(type) {
    (this.listeners[type] || []).slice().forEach((cb) => cb({ type, target: this }));
  }
  pick(value) {
    if (this.value === value) return;
    this.value = value;
    this.fire("change");
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    return child;
  }
  insertBefore(child) {
    return this.appendChild(child);
  }
  removeAttribute() {}
}

class FakeFrame extends FakeElement {
  constructor(contentWindow) {
    super("custom-view-frame");
    this.contentWindow = contentWindow;
    this.srcdoc = "";
  }
}

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function loadViewerUi(invoke) {
  const stored = new Map();
  const storage = {
    getItem: (k) => (stored.has(k) ? stored.get(k) : null),
    setItem: (k, v) => stored.set(k, String(v)),
    removeItem: (k) => stored.delete(k),
  };
  const elements = {
    "core-status": new FakeElement("core-status"),
    "project-root-input": new FakeElement("project-root-input"),
    "open-project-btn": new FakeElement("open-project-btn"),
    "view-switcher": new FakeElement("view-switcher"),
    "builtin-inventory": new FakeElement("builtin-inventory"),
    "custom-view-frame": new FakeFrame(fakeWindowTarget()),
    "plot-pane": new FakeElement("plot-pane"),
    "plot-meta": new FakeElement("plot-meta"),
    "plot-svg": new FakeElement("plot-svg"),
  };
  elements["custom-view-frame"].parentNode = new FakeElement("viewer");
  const document = {
    getElementById: (id) => elements[id] || null,
    createElement: () => new FakeElement(),
  };
  const listeners = [];
  const win = {
    addEventListener(type, cb) {
      if (type === "message") listeners.push(cb);
    },
    __TAURI__: { core: { invoke } },
    localStorage: storage,
    rawview: {
      onSelectionChanged() {},
      selectTraces() {},
      files: () => Promise.resolve([]),
    },
    crypto: require("node:crypto").webcrypto,
  };
  const ctx = { window: win, document };
  vm.createContext(ctx);
  vm.runInContext(BRIDGE_SOURCE, ctx);
  // The project is already trusted for this digest, so the view loads on open.
  win.RawViewBridge.createTrustStore(storage).trust("/p", DIGEST);
  vm.runInContext(MAIN_SOURCE, ctx);
  return {
    elements,
    deliver(event) {
      listeners.forEach((cb) => cb(event));
    },
  };
}

test("a lost custom view is rebound when the same view is picked again", async () => {
  const invoke = async (cmd) => {
    if (cmd === "core_status") return "ok";
    if (cmd === "open_project") return { root: "/p", data_root: "" };
    if (cmd === "list_custom_views") {
      return [{ id: "probe", title: "Probe", layout: "hybrid", entry: "index.html", project_digest: DIGEST }];
    }
    if (cmd === "read_custom_view_asset") return "<p>v</p>";
    throw new Error("unexpected command " + cmd);
  };
  const ui = loadViewerUi(invoke);
  ui.elements["project-root-input"].value = "/p";
  ui.elements["open-project-btn"].fire("click");
  await settle();

  const frame = ui.elements["custom-view-frame"];
  const oldToken = tokenFrom(frame);
  ui.deliver({
    data: { channel: "rawview:bridge", type: "unload", token: oldToken },
    source: frame.contentWindow,
  });
  assert.match(ui.elements["plot-meta"].textContent, /Select it again/, "the user is told to select the view again");

  // The user picks the same view again. The dropdown must report a new value.
  ui.elements["view-switcher"].pick("probe");
  await settle();
  const newToken = tokenFrom(frame);
  assert.notEqual(newToken, oldToken, "the view is loaded again with a new token");

  const before = frame.contentWindow.posted.length;
  ui.deliver({
    data: { channel: "rawview:bridge", type: "request", id: 30, method: "getContext", params: {}, token: newToken },
    source: frame.contentWindow,
  });
  await flush();
  assert.equal(frame.contentWindow.posted.length - before, 1, "the reconnected view is answered");
});

test("an old view unloading during a switch does not clear the view the user just picked", async () => {
  let releaseOther = null;
  const invoke = async (cmd, args) => {
    if (cmd === "core_status") return "ok";
    if (cmd === "open_project") return { root: "/p", data_root: "" };
    if (cmd === "list_custom_views") {
      return [
        { id: "probe", title: "Probe", layout: "hybrid", entry: "index.html", project_digest: DIGEST },
        { id: "other", title: "Other", layout: "hybrid", entry: "index.html", project_digest: DIGEST },
      ];
    }
    if (cmd === "read_custom_view_asset" && args.viewId === "other") {
      // The second view's HTML arrives only when the test releases it.
      return new Promise((resolve) => {
        releaseOther = resolve;
      });
    }
    if (cmd === "read_custom_view_asset") return "<p>v</p>";
    throw new Error("unexpected command " + cmd);
  };
  const ui = loadViewerUi(invoke);
  ui.elements["project-root-input"].value = "/p";
  ui.elements["open-project-btn"].fire("click");
  await settle();

  const frame = ui.elements["custom-view-frame"];
  const probeToken = tokenFrom(frame);

  // The user picks the other view; its HTML is still loading.
  ui.elements["view-switcher"].pick("other");
  await settle();
  assert.ok(releaseOther, "the switch is waiting for the other view's HTML");

  // The probe view unloads while the switch is in progress.
  ui.deliver({
    data: { channel: "rawview:bridge", type: "unload", token: probeToken },
    source: frame.contentWindow,
  });
  assert.equal(ui.elements["view-switcher"].value, "other", "the picked view stays selected");
  assert.doesNotMatch(
    ui.elements["plot-meta"].textContent,
    /Select it again/,
    "no lost-view notice for the view that is leaving"
  );

  releaseOther("<p>o</p>");
  await settle();
  assert.match(frame.srcdoc, /<p>o<\/p>/, "the other view is loaded");
  assert.equal(ui.elements["view-switcher"].value, "other", "the selection still matches the loaded view");
});

test("view frame CSP blocks every network load", () => {
  const { bridge } = loadBridge();
  const csp = bridge.VIEW_FRAME_CSP;
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(csp, /worker-src 'none'/);
  assert.match(csp, /img-src data: blob:/);
  assert.doesNotMatch(csp, /https?:/);
  assert.doesNotMatch(csp, /\*/);
});

test("injected HTML puts the CSP tag before any view markup", () => {
  const { bridge } = loadBridge();
  const out = bridge.injectBridgeIntoHtml("<p>hi</p><script>window.x=1</script>", TOKEN);
  const cspAt = out.indexOf('<meta http-equiv="Content-Security-Policy"');
  const viewAt = out.indexOf("<p>hi</p>");
  assert.ok(cspAt >= 0, "CSP meta present");
  assert.ok(cspAt < viewAt, "CSP before view markup");
  assert.ok(out.indexOf("<head>") < cspAt);
});

test("injection refuses to build a view without a per-load token", () => {
  const { bridge } = loadBridge();
  assert.throws(() => bridge.injectBridgeIntoHtml("<p>x</p>"));
  assert.throws(() => bridge.injectBridgeIntoHtml("<p>x</p>", "short"));
});

test("a view cannot move the CSP out of effect with a commented <head>", () => {
  const { bridge } = loadBridge();
  const hostile =
    "<!--<head>--><script>fetch('http://127.0.0.1:1/x')</script>";
  const out = bridge.injectBridgeIntoHtml(hostile, TOKEN);
  const cspAt = out.indexOf('<meta http-equiv="Content-Security-Policy"');
  const hostileAt = out.indexOf("<!--<head>-->");
  assert.ok(cspAt >= 0 && cspAt < hostileAt, "CSP precedes the hostile comment");
  assert.ok(out.indexOf("<body>") < hostileAt, "view markup sits inside body");
});

function memoryStorage(initial) {
  const data = Object.assign({}, initial || {});
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
  };
}

test("trust store: default untrusted, trust persists in the given storage only", () => {
  const { bridge } = loadBridge();
  const storage = memoryStorage();
  const store = bridge.createTrustStore(storage);
  assert.equal(store.status("/projects/a", DIGEST), "untrusted");
  store.trust("/projects/a", DIGEST);
  assert.equal(store.isTrusted("/projects/a", DIGEST), true);
  assert.equal(store.isTrusted("/projects/b", DIGEST), false);
  assert.deepEqual(Object.keys(storage.data), ["rawview.trustedProjects.v2"]);

  const reopened = bridge.createTrustStore(storage);
  assert.equal(reopened.isTrusted("/projects/a", DIGEST), true, "trust survives a new store instance");
});

test("trust is bound to the view digest: changed views are untrusted again", () => {
  const { bridge } = loadBridge();
  const store = bridge.createTrustStore(memoryStorage());
  store.trust("/projects/a", "digest-A");
  assert.equal(store.status("/projects/a", "digest-A"), "trusted");
  assert.equal(store.status("/projects/a", "digest-B"), "changed", "views changed after trust");
  assert.equal(store.isTrusted("/projects/a", "digest-B"), false);
  assert.equal(store.status("/projects/a", ""), "changed", "a missing digest is not trusted");
});

test("trust store canonicalizes trailing separators and rejects empty roots", () => {
  const { bridge } = loadBridge();
  const store = bridge.createTrustStore(memoryStorage());
  store.trust("/projects/a/", DIGEST);
  assert.equal(store.isTrusted("/projects/a", DIGEST), true);
  assert.equal(store.isTrusted("/projects/a//", DIGEST), true);
  assert.throws(() => store.trust("   ", DIGEST));
  assert.throws(() => store.trust("/projects/a", ""), "a digest is required");
});

test("trust store treats corrupt storage as untrusted", () => {
  const { bridge } = loadBridge();
  const storage = {
    getItem: () => "{not json",
    setItem: () => {},
  };
  const store = bridge.createTrustStore(storage);
  assert.equal(store.isTrusted("/projects/a", DIGEST), false);
});

test("records written before the digest existed are ignored (trust reset once)", () => {
  const { bridge } = loadBridge();
  const storage = memoryStorage({
    "rawview.trustedProjects": JSON.stringify(["/projects/a"]),
  });
  const store = bridge.createTrustStore(storage);
  assert.equal(store.isTrusted("/projects/a", DIGEST), false);
});

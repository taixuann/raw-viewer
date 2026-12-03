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

test("a message from a window that is not the registered view frame is ignored", async () => {
  const calls = [];
  const { bridge, deliver } = loadBridge(async (cmd) => {
    calls.push(cmd);
    return { sources: [] };
  });
  const viewFrame = fakeWindowTarget();
  const spoof = fakeWindowTarget();
  bridge.defaultBridge.registerIframe({ contentWindow: viewFrame });

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 1, method: "getContext", params: {} },
    source: spoof,
  });
  await flush();

  assert.equal(spoof.posted.length, 0, "spoofed source must get no response");
  assert.equal(viewFrame.posted.length, 0, "registered frame not addressed by spoof");
  assert.deepEqual(calls, []);
});

test("a request before any view frame is registered is ignored", async () => {
  const { bridge, deliver } = loadBridge();
  const anyWindow = fakeWindowTarget();
  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 2, method: "getContext", params: {} },
    source: anyWindow,
  });
  await flush();
  assert.equal(anyWindow.posted.length, 0);
  assert.ok(bridge);
});

test("the registered view frame gets its response, and only that frame", async () => {
  const { bridge, deliver } = loadBridge();
  const viewFrame = fakeWindowTarget();
  const other = fakeWindowTarget();
  bridge.defaultBridge.registerIframe({ contentWindow: viewFrame });

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 3, method: "getContext", params: {} },
    source: viewFrame,
  });
  await flush();

  assert.equal(viewFrame.posted.length, 1);
  assert.equal(viewFrame.posted[0].data.ok, true);
  assert.equal(viewFrame.posted[0].data.id, 3);
  assert.equal(other.posted.length, 0);
});

test("a second registration replaces the first view frame", async () => {
  const { bridge, deliver } = loadBridge();
  const oldFrame = fakeWindowTarget();
  const newFrame = fakeWindowTarget();
  bridge.defaultBridge.registerIframe({ contentWindow: oldFrame });
  bridge.defaultBridge.registerIframe({ contentWindow: newFrame });

  deliver({
    data: { channel: "rawview:bridge", type: "request", id: 4, method: "getContext", params: {} },
    source: oldFrame,
  });
  await flush();
  assert.equal(oldFrame.posted.length, 0, "replaced frame is no longer trusted");
});

test("selection broadcasts reach only the registered view frame", () => {
  const { bridge } = loadBridge();
  const viewFrame = fakeWindowTarget();
  const spoof = fakeWindowTarget();
  bridge.defaultBridge.registerIframe({ contentWindow: viewFrame });
  bridge.defaultBridge.setContext({ selectedPaths: ["a.csv"] });

  assert.equal(viewFrame.posted.length, 1);
  assert.equal(viewFrame.posted[0].data.type, "selectionChanged");
  assert.equal(spoof.posted.length, 0);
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
  const out = bridge.injectBridgeIntoHtml("<p>hi</p><script>window.x=1</script>");
  const cspAt = out.indexOf('<meta http-equiv="Content-Security-Policy"');
  const viewAt = out.indexOf("<p>hi</p>");
  assert.ok(cspAt >= 0, "CSP meta present");
  assert.ok(cspAt < viewAt, "CSP before view markup");
  assert.ok(out.indexOf("<head>") < cspAt);
});

test("a view cannot move the CSP out of effect with a commented <head>", () => {
  const { bridge } = loadBridge();
  const hostile =
    "<!--<head>--><script>fetch('http://127.0.0.1:1/x')</script>";
  const out = bridge.injectBridgeIntoHtml(hostile);
  const cspAt = out.indexOf('<meta http-equiv="Content-Security-Policy"');
  const hostileAt = out.indexOf("<!--<head>-->");
  assert.ok(cspAt >= 0 && cspAt < hostileAt, "CSP precedes the hostile comment");
  assert.ok(out.indexOf("<body>") < hostileAt, "view markup sits inside body");
});

test("trust store: default untrusted, trust persists in the given storage only", () => {
  const { bridge } = loadBridge();
  const data = {};
  const storage = {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
  };
  const store = bridge.createTrustStore(storage);
  assert.equal(store.isTrusted("/projects/a"), false);
  store.trust("/projects/a");
  assert.equal(store.isTrusted("/projects/a"), true);
  assert.equal(store.isTrusted("/projects/b"), false);
  assert.deepEqual(Object.keys(data), ["rawview.trustedProjects"]);

  const reopened = bridge.createTrustStore(storage);
  assert.equal(reopened.isTrusted("/projects/a"), true, "trust survives a new store instance");
});

test("trust store canonicalizes trailing separators and rejects empty roots", () => {
  const { bridge } = loadBridge();
  const data = {};
  const storage = {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
  };
  const store = bridge.createTrustStore(storage);
  store.trust("/projects/a/");
  assert.equal(store.isTrusted("/projects/a"), true);
  assert.equal(store.isTrusted("/projects/a//"), true);
  assert.throws(() => store.trust("   "));
});

test("trust store treats corrupt storage as untrusted", () => {
  const { bridge } = loadBridge();
  const storage = {
    getItem: () => "{not json",
    setItem: () => {},
  };
  const store = bridge.createTrustStore(storage);
  assert.equal(store.isTrusted("/projects/a"), false);
});

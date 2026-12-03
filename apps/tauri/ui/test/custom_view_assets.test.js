// Tests for custom view asset loading in the Tauri srcdoc frame (#130 repair).
// Runs the real apps/tauri/ui/main.js in a vm with a minimal DOM stub and a mocked
// Tauri invoke. Run with: node --test apps/tauri/ui/test/
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const MAIN_JS = path.join(__dirname, "..", "main.js");

// Keys are "<viewId>/<relPath>", the shape read_custom_view_asset receives.
const VIEW_FILES = {
  "crossbar/ui/index.html": [
    "<!doctype html><html><head>",
    '<link rel="stylesheet" href="style.css">',
    "</head><body>",
    '<img src="logo.svg">',
    '<script src="assets/app.js"></script>',
    '<script src="https://evil.example/x.js"></script>',
    '<script src="//cdn.example/y.js"></script>',
    '<script src="../../secret.js"></script>',
    "</body></html>",
  ].join(""),
  "crossbar/ui/style.css": "body{color:red}",
  "crossbar/ui/assets/app.js": "window.__ran=true;</script><p>x",
  "crossbar/ui/logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'><circle r='3'/></svg>",
  "crossbar/secret.js": "window.__secret=true;",
};

function makeEl() {
  const classes = new Set();
  return {
    value: "",
    textContent: "",
    disabled: false,
    style: {},
    srcdoc: undefined,
    onload: null,
    listeners: {},
    children: [],
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    get firstChild() {
      return this.children[0] || null;
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    removeChild(c) {
      this.children = this.children.filter((x) => x !== c);
      return c;
    },
    addEventListener(ev, fn) {
      (this.listeners[ev] = this.listeners[ev] || []).push(fn);
    },
    removeAttribute(name) {
      if (name === "srcdoc") this.srcdoc = undefined;
    },
  };
}

async function settle() {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
}

// Opens a project whose view entry is ui/index.html and returns what the frame received.
async function openView({ files = VIEW_FILES, skipped = [], listFails = false } = {}) {
  const src = fs.readFileSync(MAIN_JS, "utf8");
  const elements = {};
  const calls = [];
  const warnings = [];
  const getEl = (id) => (elements[id] = elements[id] || makeEl());
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "core_status":
        return "ok";
      case "open_project":
        return { root: args.root, data_root: "data/raw" };
      case "list_custom_views":
        return [{ id: "crossbar", title: "Crossbar", layout: "hybrid", entry: "ui/index.html" }];
      case "list_custom_views_report":
        if (listFails) throw new Error("views/notes.txt is not a view");
        return {
          views: [{ id: "crossbar", title: "Crossbar", layout: "hybrid", entry: "ui/index.html" }],
          skipped,
        };
      case "read_custom_view_asset": {
        const key = args.viewId + "/" + args.relPath;
        if (!(key in files)) throw new Error("asset not found: " + key);
        return files[key];
      }
      default:
        throw new Error("unexpected command " + cmd);
    }
  };
  const window = {
    __TAURI__: { core: { invoke } },
    RawViewBridge: {
      defaultBridge: { configure() {}, setContext() {}, registerIframe() {} },
      injectBridgeIntoHtml: (h) => h,
    },
    rawview: {
      onSelectionChanged() {},
      files: async () => [],
      readTrace: async () => null,
      selectTraces() {},
    },
  };
  const console = {
    log() {},
    warn: (msg) => warnings.push(String(msg)),
    error() {},
  };
  const sandbox = { window, document: { getElementById: getEl, createElement: () => makeEl() }, console, Promise };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "main.js" });

  getEl("project-root-input").value = "/projects/demo";
  (getEl("open-project-btn").listeners.click || []).forEach((fn) => fn());
  await settle();

  return {
    srcdoc: getEl("custom-view-frame").srcdoc || "",
    plotMeta: getEl("plot-meta").textContent,
    switcher: getEl("view-switcher").value,
    reads: calls.filter((c) => c.cmd === "read_custom_view_asset").map((c) => c.args.relPath),
    warnings,
  };
}

test("relative CSS, JS and SVG inside the view folder are inlined", async () => {
  const out = await openView();
  assert.match(out.srcdoc, /<style>body\{color:red\}<\/style>/);
  assert.ok(out.srcdoc.includes("window.__ran=true;"), "local script is inlined");
  assert.ok(out.srcdoc.includes("data:image/svg+xml"), "local SVG is inlined as a data URI");
});

test("a script body that contains a closing script tag is escaped", async () => {
  const out = await openView();
  assert.ok(out.srcdoc.includes("window.__ran=true;<\\/script><p>x"), "closing tag escaped");
});

test("a path outside the view folder is never read and never inlined", async () => {
  const out = await openView();
  assert.ok(!out.srcdoc.includes("window.__secret=true;"), "../../secret.js content must not appear");
  assert.ok(!out.reads.some((p) => p.includes("..")), "no read with .. in the path: " + JSON.stringify(out.reads));
});

test("external http(s) and protocol-relative scripts are removed", async () => {
  const out = await openView();
  assert.ok(!out.srcdoc.includes("evil.example"), "https script removed");
  assert.ok(!out.srcdoc.includes("cdn.example"), "protocol-relative script removed");
});

test("data: URIs in the view are left intact (images and scripts)", async () => {
  const html = [
    "<!doctype html><html><body>",
    '<img alt="chart" src="data:image/png;base64,iVBORw0KGgo=">',
    '<script src="data:text/javascript,var%20x=1"></script>',
    "</body></html>",
  ].join("");
  const out = await openView({ files: { ...VIEW_FILES, "crossbar/ui/index.html": html } });
  assert.ok(out.srcdoc.includes('src="data:image/png;base64,iVBORw0KGgo="'), "data: image survives");
  assert.ok(out.srcdoc.includes('src="data:text/javascript,var%20x=1"'), "data: script survives");
});

test("a failed list_custom_views_report does not block opening the project", async () => {
  const out = await openView({ listFails: true });
  assert.ok(!/Open project failed/.test(out.plotMeta), out.plotMeta);
  assert.equal(out.switcher, "__builtin__");
});

test("a skipped entry's name and reason are shown", async () => {
  const out = await openView({ skipped: [{ name: "notes.txt", reason: "not a folder", broken: false }] });
  assert.ok(out.plotMeta.includes("notes.txt") && out.plotMeta.includes("not a folder"), out.plotMeta);
});

// #130 repair 2: srcset, iframe src and CSS url() must not fetch external targets.
const EXTERNAL_HTML = [
  "<!doctype html><html><head>",
  '<link rel="stylesheet" href="style.css">',
  '<style>.hero{background:url(https://evil.example/bg.png)}</style>',
  "</head><body>",
  '<img alt="a" srcset="https://evil.example/a.png 1x, assets/local.png 2x" src="logo.svg">',
  '<picture><source srcset="//cdn.example/b.png 1x"><img alt="b" src="logo.svg"></picture>',
  '<iframe src="https://evil.example/frame.html"></iframe>',
  '<iframe src="http://evil.example/frame2.html"></iframe>',
  "</body></html>",
].join("");

test("external srcset, iframe src and CSS url() are neutralised, local SVG still inlined", async () => {
  const files = {
    ...VIEW_FILES,
    "crossbar/ui/index.html": EXTERNAL_HTML,
    "crossbar/ui/style.css": ".x{background:url(//cdn.example/c.png)}",
  };
  const out = await openView({ files });
  assert.ok(!/evil\.example|cdn\.example/.test(out.srcdoc), "an external fetch target remains: " + out.srcdoc.slice(0, 400));
  assert.ok(!/https?:\/\//.test(out.srcdoc), "an http(s) URL remains in the srcdoc");
  assert.ok(out.srcdoc.includes("data:image/svg+xml"), "local SVG is still inlined");
});

test("data: URIs in srcset, iframe src and CSS url() are kept", async () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const frame = "data:text/html;base64,PGgxPmk8L2gxPg==";
  const html = [
    "<!doctype html><html><head>",
    "<style>.a{background:url(" + png + ")}</style>",
    "</head><body>",
    '<img alt="c" srcset="' + png + ' 1x" src="' + png + '">',
    '<iframe src="' + frame + '"></iframe>',
    "</body></html>",
  ].join("");
  const out = await openView({ files: { ...VIEW_FILES, "crossbar/ui/index.html": html } });
  assert.ok(out.srcdoc.includes("url(" + png + ")"), "data: URI in CSS url() kept");
  assert.ok(out.srcdoc.includes('srcset="' + png + ' 1x"'), "data: URI in srcset kept");
  assert.ok(out.srcdoc.includes('src="' + frame + '"'), "data: URI in iframe src kept");
});

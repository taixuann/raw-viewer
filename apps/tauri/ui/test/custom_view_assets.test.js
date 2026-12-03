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

// #130 repair 3: data: URIs in srcset and CSS url() are kept. An iframe src is never kept:
// a data:text/html document is a nested page that can fetch on its own (changed from r2).
test("data: URIs in srcset and CSS url() are kept; an iframe data: document is removed", async () => {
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
  assert.ok(!out.srcdoc.includes("data:text/html"), "iframe data: document removed: " + out.srcdoc);
});

// #130 repair 3: the forms the security and change reviewers probed (cases A-Q, plus the
// entity and comment forms). Each page must reach the srcdoc without any external target.
async function srcdocFor(html) {
  const out = await openView({ files: { ...VIEW_FILES, "crossbar/ui/index.html": html } });
  return out.srcdoc;
}

const EXTERNAL_FORMS = [
  ["A unquoted script src", "<script src=https://evil.example/a.js></script>"],
  ["B unquoted img src", "<img src=https://evil.example/b.png>"],
  ["C unquoted link stylesheet", "<link rel=stylesheet href=https://evil.example/c.css>"],
  ["D link preload as script", '<link rel="preload" as="script" href="https://evil.example/d.js">'],
  ["E CSS hex escape in url()", '<style>.e{background:url(ht\\74 tps://evil.example/e.png)}</style>'],
  ["F CSS @import string", '<style>@import "https://evil.example/f.css";</style>'],
  ["G CSS image-set string", '<style>.g{background:image-set("https://evil.example/g.png" 1x)}</style>'],
  ["H CSS url with paren in quotes", '<style>.h{background:url("https://evil.example/)x.png")}</style>'],
  ["I inline style url", '<div style="background:url(https://evil.example/i.png)"></div>'],
  ["J unquoted srcset", "<img srcset=https://evil.example/j.png 1x src=logo.svg>"],
  ["K object data", '<object data="https://evil.example/k.svg"></object>'],
  ["L video src", '<video src="https://evil.example/l.mp4"></video>'],
  ["M SVG image href", '<svg><image href="https://evil.example/m.png"></image></svg>'],
  ["N meta refresh", '<meta http-equiv="refresh" content="0;url=https://evil.example/n">'],
  ["O iframe data document", '<iframe src="data:text/html;base64,PHNjcmlwdCBzcmM9Imh0dHBzOi8vZXZpbC5leGFtcGxlL28iPjwvc2NyaXB0Pg=="></iframe>'],
  ["P iframe srcdoc", '<iframe srcdoc="&lt;img src=https://evil.example/p.png&gt;"></iframe>'],
  ["Q quoted script src", '<script src="https://evil.example/q.js"></script>'],
  ["R entity-encoded scheme", '<img src="&#104;ttps://evil.example/r.png">'],
  ["S base href", '<base href="https://evil.example/">'],
  ["T embed src", '<embed src="https://evil.example/t.swf">'],
  ["U input image src", '<input type="image" src="https://evil.example/u.png">'],
  ["V audio source src", '<audio><source src="https://evil.example/v.mp3"></audio>'],
  ["W video poster", '<video poster="https://evil.example/w.png"></video>'],
  ["X link icon href", '<link rel="icon" href="https://evil.example/x.ico">'],
  ["Y CSS @import without quotes", "<style>@import url(https://evil.example/y.css);</style>"],
  ["Z CSS url in comment-split escape", "<style>.z{background:u\\rl(https://evil.example/z.png)}</style>"],
  ["AA tag hidden after comment", "<!-- <p> --><img src=https://evil.example/aa.png>"],
  ["AC svg use external href", '<svg><use href="https://evil.example/ac.svg#x"></use></svg>'],
  ["AD stylesheet from data URI", '<link rel="stylesheet" href="data:text/css,@import%20url(https://evil.example/ad.css)">'],
];

for (const [label, html] of EXTERNAL_FORMS) {
  test("external target removed: " + label, async () => {
    const srcdoc = await srcdocFor(html);
    assert.ok(!/evil\.example/.test(srcdoc), label + " left a target in the srcdoc: " + srcdoc);
  });
}

test("local use href fragments and the local stylesheet keep working", async () => {
  const srcdoc = await srcdocFor('<svg><use href="#icon"></use></svg><link rel="stylesheet" href="style.css">');
  assert.ok(srcdoc.includes('href="#icon"'), "fragment href kept");
  assert.ok(srcdoc.includes("<style>body{color:red}</style>"), "local stylesheet inlined");
});

test("a local stylesheet's external url() is removed before it is inlined", async () => {
  const files = { ...VIEW_FILES, "crossbar/ui/style.css": "@import 'https://evil.example/s.css';.s{background:url(https://evil.example/s.png)}" };
  const out = await openView({ files });
  assert.ok(!/evil\.example/.test(out.srcdoc), "local CSS target left: " + out.srcdoc);
  assert.ok(out.srcdoc.includes("<style>"), "the local stylesheet is still inlined");
});

// #130 repair 4 (change review, verifier): inline SVG must reach the srcdoc unchanged.
test("inline SVG self-closing tags are kept exactly", async () => {
  const svg = '<svg viewBox="0 0 9 9"><rect x="1" y="1" width="2" height="2"/><circle cx="5" cy="5" r="1"/><path d="M0 0 L9 9"/></svg>';
  const srcdoc = await srcdocFor("<!doctype html><html><body>" + svg + "</body></html>");
  assert.ok(srcdoc.includes(svg), "self-closing SVG changed: " + srcdoc);
});

test("self-closing SVG tags that carry a removed attribute keep their slash", async () => {
  const srcdoc = await srcdocFor('<svg><rect x="1" href="https://evil.example/r"/><circle r="2"/></svg>');
  assert.ok(!/evil\.example/.test(srcdoc), "external href left");
  assert.ok(srcdoc.includes('<circle r="2"/>'), "second shape lost: " + srcdoc);
  assert.ok(/<rect x="1"\s*\/>/.test(srcdoc), "rect lost its self-closing slash: " + srcdoc);
});

// #130 repair 4: an abrupt comment ("<!-->" and "<!--->") is empty and ends at once.
test("an abrupt empty comment does not drop the rest of the document", async () => {
  const srcdoc = await srcdocFor("<!doctype html><html><body><!--><p>after</p><!---><p>later</p></body></html>");
  assert.ok(srcdoc.includes("<p>after</p>"), "content after <!--> lost: " + srcdoc);
  assert.ok(srcdoc.includes("<p>later</p>"), "content after <!---> lost: " + srcdoc);
});

// #130 repair 4: a "<" inside a CSS string must not drop the whole style block.
test("a \"<\" inside a CSS string keeps the rest of the style block", async () => {
  const srcdoc = await srcdocFor('<!doctype html><html><head><style>p{color:red} q::before{content:"<"}</style></head><body></body></html>');
  assert.ok(srcdoc.includes("p{color:red}"), "style block lost: " + srcdoc);
  // The "<" is written as a CSS hex escape, so the string still means "<" and no "<" reaches the markup.
  assert.ok(/content:"\\3c ?"/.test(srcdoc), "string value not escaped: " + srcdoc);
});

// #130 repair 4: a "<" inside a style body must not start an element (an SVG context would parse it).
test("markup inside a style element is not an element in the srcdoc", async () => {
  const srcdoc = await srcdocFor("<!doctype html><html><head><style><img src=https://evil.example/ab.png></style></head><body></body></html>");
  assert.ok(!/<img/i.test(srcdoc), "an img element survived inside the style: " + srcdoc);
});

// #130 repair 4 (security): SVG and link attributes that name a URL, and SVG animation of a URL.
const SVG_URL_FORMS = [
  ["AE set attributeName=href on an image", '<svg><image><set attributeName="href" to="https://evil.example/ae.png"/></image></svg>'],
  ["AF animate xlink:href values", '<svg><image><animate attributeName="xlink:href" values="https://evil.example/af.png"/></image></svg>'],
  ["AG link preload imagesrcset", '<link rel="preload" as="image" imagesrcset="https://evil.example/ag.png 1x" href="data:image/png;base64,AA==">'],
  ["AH SVG cursor url()", '<svg><rect cursor="url(https://evil.example/ah.cur)" width="1" height="1"/></svg>'],
  ["AI SVG script href", '<svg><script href="https://evil.example/ai.js"/></svg>'],
  ["AJ SVG feImage href", '<svg><filter><feImage href="https://evil.example/aj.png"/></filter></svg>'],
  ["AK SVG filter attribute url()", '<svg><rect filter="url(https://evil.example/ak.svg#f)" width="1" height="1"/></svg>'],
  ["AL animateMotion on an external path", '<svg><image><animateMotion attributeName="href" values="https://evil.example/al.png"/></image></svg>'],
];

for (const [label, html] of SVG_URL_FORMS) {
  test("external target removed: " + label, async () => {
    const srcdoc = await srcdocFor(html);
    assert.ok(!/evil\.example/.test(srcdoc), label + " left a target in the srcdoc: " + srcdoc);
  });
}

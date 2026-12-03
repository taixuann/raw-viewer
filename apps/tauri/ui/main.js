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

  // Reference checks. A reference is read the way the browser reads it: HTML character
  // references are decoded, tabs and newlines are dropped, and edge control characters are
  // trimmed. Only data: is kept as written. Every other target is removed, or replaced by the
  // view's own file when that file is inlined.
  var NAMED_ENTITIES = {
    amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", colon: ":", sol: "/", period: ".",
    comma: ",", semi: ";", lpar: "(", rpar: ")", num: "#", quest: "?", equals: "=",
    excl: "!", percnt: "%", plus: "+", tab: "\t", newline: "\n",
  };

  function decodeEntities(text) {
    return String(text).replace(/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z]+);)/g, function (all, hex, dec, name) {
      if (name !== undefined) {
        return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : all;
      }
      var code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
      if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    });
  }

  // The URL as the browser sees it.
  function normalizeUrl(value) {
    return decodeEntities(value).replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+|[\u0000- ]+$/g, "");
  }

  function isDataUrl(value) {
    return /^data:/i.test(normalizeUrl(value));
  }

  // Raster images only: an SVG document loaded through object or embed can fetch on its own.
  function isRasterDataUrl(value) {
    return /^data:image\/(png|jpe?g|gif|webp)[;,]/i.test(normalizeUrl(value));
  }

  function isFragmentUrl(value) {
    return normalizeUrl(value).charAt(0) === "#";
  }

  // Decoded value of the first attribute with this name, or null. The browser also uses the first.
  function attrOf(tag, name) {
    for (var i = 0; i < tag.attrs.length; i++) {
      if (tag.attrs[i].name === name) return tag.attrs[i].value;
    }
    return null;
  }

  function isStylesheetRel(tag) {
    var rel = attrOf(tag, "rel");
    return rel !== null && decodeEntities(rel).toLowerCase().split(/\s+/).indexOf("stylesheet") !== -1;
  }

  // The local file a tag inlines, or null. Data and external targets are not local files.
  function localJob(tag) {
    if (tag.name === "script") {
      var src = attrOf(tag, "src");
      if (src !== null && !isDataUrl(src)) return { kind: "script", ref: normalizeUrl(src) };
    } else if (tag.name === "link" && isStylesheetRel(tag)) {
      var href = attrOf(tag, "href");
      if (href !== null && !isDataUrl(href)) return { kind: "style", ref: normalizeUrl(href) };
    } else if (tag.name === "img") {
      var imgSrc = attrOf(tag, "src");
      if (imgSrc !== null && !isDataUrl(imgSrc)) return { kind: "img", ref: normalizeUrl(imgSrc) };
    }
    return null;
  }

  // An attribute as HTML text, with the value's & and " escaped.
  function attrOut(rawName, value) {
    return rawName + "=\"" + String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;") + "\"";
  }

  // Functions whose arguments can name a file: a string inside them is a URL.
  var CSS_URL_FUNCTIONS = { url: true, "image-set": true, "-webkit-image-set": true, image: true, src: true, "cross-fade": true };

  function decodeCssEscapes(text) {
    return text.replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?|\\([\s\S])/g, function (all, hex, ch) {
      if (hex === undefined) return ch;
      var code = parseInt(hex, 16);
      if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    });
  }

  // Takes a decoded CSS URL value.
  function isDataCss(target) {
    return /^data:/i.test(target.replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+/, ""));
  }

  // Index just past a CSS identifier (escapes included), starting at start.
  function cssIdentEnd(css, start) {
    var j = start;
    while (j < css.length) {
      var c = css.charAt(j);
      if (c === "\\") {
        if (j + 1 >= css.length || /[\n\r\f]/.test(css.charAt(j + 1))) break;
        var hex = /^[0-9a-fA-F]{1,6}[ \t\n\r\f]?/.exec(css.slice(j + 1, j + 8));
        j += 1 + (hex ? hex[0].length : 1);
      } else if (/[a-zA-Z0-9_\-\u0080-￿]/.test(c)) {
        j++;
      } else {
        break;
      }
    }
    return j;
  }

  // Index just past the quoted string that starts at start (or the end of the text).
  function cssStringEnd(css, start) {
    var quote = css.charAt(start);
    var j = start + 1;
    while (j < css.length) {
      var c = css.charAt(j);
      if (c === "\\") {
        j += 2;
      } else if (c === quote) {
        return j + 1;
      } else if (c === "\n") {
        return j;
      } else {
        j++;
      }
    }
    return css.length;
  }

  // The decoded value of a quoted CSS string literal.
  function cssStringValue(literal) {
    var body = literal.slice(1);
    if (body.length > 0 && body.charAt(body.length - 1) === literal.charAt(0)) body = body.slice(0, -1);
    return decodeCssEscapes(body);
  }

  // CSS as the browser tokenizes it, so escapes and comments are handled the way the browser
  // handles them. A url() with an external target becomes url(). @import rules are removed.
  // A string inside image-set() and similar functions is emptied unless it is data:.
  function sanitizeCss(css) {
    var out = "";
    var stack = [];
    var n = css.length;
    var i = 0;
    while (i < n) {
      var ch = css.charAt(i);
      if (ch === "/" && css.charAt(i + 1) === "*") {
        var close = css.indexOf("*/", i + 2);
        var commentEnd = close === -1 ? n : close + 2;
        out += css.slice(i, commentEnd).replace(/</g, "");
        i = commentEnd;
      } else if (ch === "\"" || ch === "'") {
        var stringEnd = cssStringEnd(css, i);
        var literal = css.slice(i, stringEnd);
        var inUrlFunction = stack.some(function (name) { return CSS_URL_FUNCTIONS[name] === true; });
        // "<" inside a string becomes a CSS hex escape: the string keeps its meaning and no "<" reaches the markup.
        out += inUrlFunction && !isDataCss(cssStringValue(literal)) ? "\"\"" : literal.replace(/</g, "\\3c ");
        i = stringEnd;
      } else if (ch === "@") {
        var atEnd = cssIdentEnd(css, i + 1);
        if (decodeCssEscapes(css.slice(i + 1, atEnd)).toLowerCase() === "import") {
          var j = atEnd;
          while (j < n && css.charAt(j) !== ";") {
            var cj = css.charAt(j);
            if (cj === "\\") j += 2;
            else if (cj === "\"" || cj === "'") j = cssStringEnd(css, j);
            else j++;
          }
          i = Math.min(n, j + 1);
        } else {
          out += css.slice(i, Math.max(atEnd, i + 1));
          i = Math.max(atEnd, i + 1);
        }
      } else if (/[a-zA-Z_\-\u0080-￿\\]/.test(ch) && cssIdentEnd(css, i) > i) {
        var identEnd = cssIdentEnd(css, i);
        var name = decodeCssEscapes(css.slice(i, identEnd)).toLowerCase();
        if (css.charAt(identEnd) !== "(") {
          out += css.slice(i, identEnd);
          i = identEnd;
        } else if (name === "url") {
          var k = identEnd + 1;
          while (k < n && /\s/.test(css.charAt(k))) k++;
          var target;
          if (css.charAt(k) === "\"" || css.charAt(k) === "'") {
            var quotedEnd = cssStringEnd(css, k);
            target = cssStringValue(css.slice(k, quotedEnd));
            k = quotedEnd;
            while (k < n && css.charAt(k) !== ")") k++;
          } else {
            var unquotedStart = k;
            while (k < n && css.charAt(k) !== ")") k += css.charAt(k) === "\\" ? 2 : 1;
            target = decodeCssEscapes(css.slice(unquotedStart, k).trim());
          }
          var urlStop = Math.min(n, k + 1);
          // A data: target, or a fragment of this document (no request is made), is kept as written.
          out += isDataCss(target) || target.trim().charAt(0) === "#" ? css.slice(i, urlStop) : "url()";
          i = urlStop;
        } else {
          stack.push(name);
          out += css.slice(i, identEnd + 1);
          i = identEnd + 1;
        }
      } else if (ch === "(") {
        stack.push("");
        out += ch;
        i++;
      } else if (ch === ")") {
        stack.pop();
        out += ch;
        i++;
      } else if (ch === "<") {
        // Not valid CSS outside a string or comment. In an SVG context it could open markup, so it is removed.
        i++;
      } else {
        out += ch;
        i++;
      }
    }
    return out;
  }

  // Style text that is inlined into a document. sanitizeCss removes or escapes every "<", so
  // the rest of the block is kept.
  function sanitizeStyleText(text) {
    return sanitizeCss(text);
  }

  // Candidates of a srcset value, as the browser splits them: url and descriptors.
  function srcsetCandidates(value) {
    var out = [];
    var s = value;
    var n = s.length;
    var i = 0;
    while (i < n) {
      while (i < n && /[\s,]/.test(s.charAt(i))) i++;
      if (i >= n) break;
      var start = i;
      while (i < n && !/\s/.test(s.charAt(i))) i++;
      var url = s.slice(start, i);
      var descriptors = "";
      if (/,$/.test(url)) {
        url = url.replace(/,+$/, "");
      } else {
        var dStart = i;
        var depth = 0;
        while (i < n) {
          var c = s.charAt(i);
          if (c === "(") depth++;
          else if (c === ")") depth--;
          else if (c === "," && depth <= 0) break;
          i++;
        }
        descriptors = s.slice(dStart, i).trim();
        if (i < n) i++;
      }
      out.push({ url: url, descriptors: descriptors });
    }
    return out;
  }

  var URL_DATA_ONLY = {
    poster: true, background: true, lowsrc: true, dynsrc: true, action: true,
    formaction: true, codebase: true, archive: true, manifest: true, ping: true,
  };

  // Presentation attributes whose value may hold a url(); they are judged as CSS.
  var CSS_VALUE_ATTRS = {
    cursor: true, filter: true, mask: true, "clip-path": true, fill: true, stroke: true,
    "marker-start": true, "marker-mid": true, "marker-end": true, "list-style-image": true,
  };

  // SVG animation elements. Their attributeName names the attribute they set, and their values
  // are judged as CSS. An animation of a URL-bearing attribute is removed outright.
  var ANIMATION_ELEMENTS = { set: true, animate: true, animatemotion: true, animatetransform: true, animatecolor: true };
  var ANIMATED_VALUE_ATTRS = { values: true, to: true, from: true, by: true };
  var URL_ATTRIBUTE_NAMES = {
    href: true, "xlink:href": true, src: true, srcset: true, imagesrcset: true, data: true,
    srcdoc: true, poster: true, background: true, lowsrc: true, dynsrc: true, action: true,
    formaction: true, codebase: true, archive: true, manifest: true, ping: true,
  };

  // One attribute of an opening tag: its text to keep, or null to remove it.
  function attrRule(tag, a) {
    var value = a.value;
    if (a.name === "srcdoc") return null;
    if (a.name === "style") {
      var css = sanitizeCss(value);
      return css === value ? a.raw : attrOut(a.rawName, css);
    }
    if (a.name === "srcset" || a.name === "imagesrcset") {
      var kept = srcsetCandidates(value)
        .filter(function (c) { return isDataUrl(c.url); })
        .map(function (c) { return c.url + (c.descriptors ? " " + c.descriptors : ""); });
      return kept.length === 0 ? null : attrOut(a.rawName, kept.join(", "));
    }
    // Presentation attributes and animation values can carry a url(): they are judged as CSS.
    if (CSS_VALUE_ATTRS[a.name] === true || (ANIMATION_ELEMENTS[tag.name] === true && ANIMATED_VALUE_ATTRS[a.name] === true)) {
      var cssValue = sanitizeCss(value);
      return cssValue === value ? a.raw : attrOut(a.rawName, cssValue);
    }
    if (a.name === "href" || a.name === "xlink:href") {
      if (tag.name === "a" || tag.name === "area") return a.raw;
      return isDataUrl(value) || isFragmentUrl(value) ? a.raw : null;
    }
    if (a.name === "src" || a.name === "data") {
      if (tag.name === "iframe" || tag.name === "frame") return null;
      if (tag.name === "embed" || tag.name === "object") return isRasterDataUrl(value) ? a.raw : null;
      return isDataUrl(value) ? a.raw : null;
    }
    if (URL_DATA_ONLY[a.name] === true) return isDataUrl(value) ? a.raw : null;
    return a.raw;
  }

  // Attributes of an opening tag after the rules. srcOverride, when given, replaces the first src.
  function attrParts(tag, srcOverride) {
    var parts = [];
    var overridden = false;
    tag.attrs.forEach(function (a) {
      if (a.name === "src" && srcOverride !== undefined) {
        if (!overridden) parts.push(attrOut(a.rawName, srcOverride));
        overridden = true;
        return;
      }
      var kept = attrRule(tag, a);
      if (kept !== null) parts.push(kept);
    });
    return parts;
  }

  // The opening tag with the given attribute parts. A tag whose attributes all survive unchanged
  // is returned as written; otherwise it is rebuilt with its self-closing syntax kept.
  function buildOpen(tag, parts) {
    var unchanged = parts.length === tag.attrs.length && parts.every(function (p, k) { return p === tag.attrs[k].raw; });
    if (unchanged) return tag.raw;
    return "<" + tag.tagName + parts.map(function (p) { return " " + p; }).join("") + (tag.selfClosing ? "/>" : ">");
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

  // Walks the HTML in source order as the browser tokenizes it. Comments are dropped, since a
  // browser never loads from them. The body of a script or style element is passed to visit as
  // its own item (body: true). visit returns the text that replaces each item.
  function rewriteHtml(html, visit) {
    var TAG_START = /<(\/?)([a-zA-Z][^\s\/>]*)/y;
    var out = "";
    var i = 0;
    var n = html.length;
    while (i < n) {
      var lt = html.indexOf("<", i);
      if (lt === -1) {
        out += html.slice(i);
        break;
      }
      out += html.slice(i, lt);
      i = lt;
      if (html.startsWith("<!--", i)) {
        // "<!-->" and "<!--->" are complete, empty comments. Any other comment ends at "-->" or "--!>".
        if (html.startsWith("<!-->", i)) {
          i += 5;
          continue;
        }
        if (html.startsWith("<!--->", i)) {
          i += 6;
          continue;
        }
        var closeComment = /--!?>/.exec(html.slice(i + 4));
        i = closeComment === null ? n : i + 4 + closeComment.index + closeComment[0].length;
        continue;
      }
      TAG_START.lastIndex = i;
      var start = TAG_START.exec(html);
      if (start === null) {
        var marker = html.charAt(i + 1);
        if (marker !== "!" && marker !== "?" && marker !== "/") {
          out += "<";
          i++;
          continue;
        }
        // A doctype is kept, since it selects the rendering mode. Other declarations and
        // bogus comments are dropped, since a browser never loads from them.
        var gt = html.indexOf(">", i);
        var stop = gt === -1 ? n : gt + 1;
        if (/^<!doctype/i.test(html.slice(i, i + 9))) out += html.slice(i, stop);
        i = stop;
        continue;
      }
      var pos = TAG_START.lastIndex;
      var attrs = [];
      while (pos < n) {
        var c = html.charAt(pos);
        if (/[\s\/]/.test(c)) {
          pos++;
          continue;
        }
        if (c === ">") {
          pos++;
          break;
        }
        var nameStart = pos;
        pos++;
        while (pos < n && !/[\s\/>=]/.test(html.charAt(pos))) pos++;
        var attrName = html.slice(nameStart, pos);
        var afterName = pos;
        while (pos < n && /\s/.test(html.charAt(pos))) pos++;
        var rawValue = null;
        if (html.charAt(pos) === "=") {
          pos++;
          while (pos < n && /\s/.test(html.charAt(pos))) pos++;
          var quote = html.charAt(pos);
          if (quote === "\"" || quote === "'") {
            var closeQuote = html.indexOf(quote, pos + 1);
            rawValue = html.slice(pos + 1, closeQuote === -1 ? n : closeQuote);
            pos = closeQuote === -1 ? n : closeQuote + 1;
          } else {
            var unquotedStart = pos;
            while (pos < n && !/[\s>]/.test(html.charAt(pos))) pos++;
            rawValue = html.slice(unquotedStart, pos);
          }
        } else {
          pos = afterName;
        }
        attrs.push({
          name: attrName.toLowerCase(),
          rawName: attrName,
          value: rawValue === null ? "" : decodeEntities(rawValue),
          hasValue: rawValue !== null,
          raw: html.slice(nameStart, pos),
        });
      }
      var tag = {
        name: start[2].toLowerCase(),
        tagName: start[2],
        closing: start[1] === "/",
        attrs: attrs,
        raw: html.slice(i, pos),
        // SVG (foreign content) honours "/>"; it is kept so rebuilt tags keep their syntax.
        selfClosing: /\/>$/.test(html.slice(i, pos)),
      };
      out += visit(tag);
      i = pos;
      if (!tag.closing && (tag.name === "script" || tag.name === "style")) {
        var closer = new RegExp("</" + tag.name + "[\\s/>]", "ig");
        closer.lastIndex = i;
        var closing = closer.exec(html);
        var bodyEnd = closing === null ? n : closing.index;
        out += visit({ name: tag.name, body: true, raw: html.slice(i, bodyEnd) });
        i = bodyEnd;
      }
    }
    return out;
  }

  // Each local file is read once, through read_custom_view_asset. Every external or unsafe
  // reference is removed, and every data: reference is kept as written.
  async function inlineViewAssets(html, entry, viewId) {
    var baseDir = entry.indexOf("/") === -1 ? "" : entry.slice(0, entry.lastIndexOf("/") + 1);

    var jobs = [];
    rewriteHtml(html, function (tag) {
      if (!(tag.body || tag.closing)) {
        var job = localJob(tag);
        if (job !== null) jobs.push(job);
      }
      return "";
    });

    var loaded = {};
    for (var i = 0; i < jobs.length; i++) {
      var key = jobs[i].kind + "\n" + jobs[i].ref;
      if (!Object.prototype.hasOwnProperty.call(loaded, key)) {
        loaded[key] = await readViewRef(baseDir, viewId, jobs[i].ref, jobs[i].kind);
      }
    }

    function loadedFor(job) {
      var content = loaded[job.kind + "\n" + job.ref];
      return content === undefined ? null : content;
    }

    // True while the body and closing tag of a script whose file is inlined are being skipped.
    var dropBody = false;

    function sanitizeOpenTag(tag) {
      var job = localJob(tag);
      if (tag.name === "base") return "";
      // An animation that sets a URL-bearing attribute (href, src, ...) would bypass the rules
      // above, so the element is removed.
      var animated = attrOf(tag, "attributename");
      if (ANIMATION_ELEMENTS[tag.name] === true && animated !== null && URL_ATTRIBUTE_NAMES[decodeEntities(animated).trim().toLowerCase()] === true) {
        return "";
      }
      var equiv = attrOf(tag, "http-equiv");
      if (tag.name === "meta" && equiv !== null && equiv.trim().toLowerCase() === "refresh") return "";
      if (tag.name === "script" && job !== null) {
        var script = loadedFor(job);
        dropBody = true;
        if (script === null) return "";
        return buildOpen(tag, attrParts(tag)) + escapeClosingTag(script, "script") + "</script>";
      }
      if (tag.name === "link" && isStylesheetRel(tag)) {
        var sheet = job === null ? null : loadedFor(job);
        return sheet === null ? "" : "<style>" + escapeClosingTag(sanitizeStyleText(sheet), "style") + "</style>";
      }
      if (tag.name === "img" && job !== null) {
        var image = loadedFor(job);
        if (image !== null) {
          return buildOpen(tag, attrParts(tag, "data:image/svg+xml;charset=utf-8," + encodeURIComponent(image)));
        }
      }
      return buildOpen(tag, attrParts(tag));
    }

    return rewriteHtml(html, function (tag) {
      if (tag.body) {
        if (dropBody) return "";
        return tag.name === "style" ? sanitizeStyleText(tag.raw) : tag.raw;
      }
      if (tag.closing) {
        if (dropBody && tag.name === "script") {
          dropBody = false;
          return "";
        }
        return tag.raw;
      }
      dropBody = false;
      return sanitizeOpenTag(tag);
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
    html = await inlineViewAssets(html, entry, view.id);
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

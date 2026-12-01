// Evidence file upload and preview (docs/evidence-preview-2026-11-07) against a stubbed API. Nothing reaches a server.
//   1. drop zone: idle, drag-over, uploading and done states; a dropped file and a keyboard upload (Enter opens the
//      picker); progress driven by the request's upload events; Cancel aborts the request (by keyboard) and focus
//      comes back; a server error shows reviewed wording (never the raw server text) with a working retry
//   2. preview: PNG and JPG in an <img> from a blob URL fetched through the API with the session; PDF rendered to a
//      single <canvas> by lazy-loaded, own-origin pdf.js (never loaded before a PDF opens, no blob URL, page navigation,
//      fit-to-width and zoom controls, clean teardown); DOCX shows details and Download only (no bytes fetched); a
//      skeleton while loading; an error state with a retry; image blob URLs revoked on close; Escape and the close
//      button return focus to the row's Preview button; Download uses the attachment-only link; no storage URL ever
//      appears in the page and nothing requests the storage host
//   3. the production security policy (vercel.json) served on every same-origin response: images preview, multi-page
//      PDF (standard font, embedded TrueType font, vector shapes) renders with zero CSP violations, JPX PDF decodes via
//      the same-origin non-WASM JavaScript fallback with zero CSP violations, and corrupt PDFs show the reviewed fallback
//      and Download
//   4. when dist/ exists, a production-bundle smoke pass under the exact vercel.json CSP (built worker + /pdfjs/ decoders)
//   5. layouts at 1440, 390 and 320: no horizontal scroll, the dialog full screen on phones with the close control
//      visible and 44px targets (including PDF toolbar buttons)
//   6. reduced motion: the check, the new row, the progress bar and the dialog change instantly
//   7. no verdict language in any state
// EVIDENCE_PREVIEW_SHOTS=<dir> also saves JPEG screenshots of the dialog for PNG, PDF and DOCX at 390 and 320 there
// (each must be under 150 KB).
import assert from "node:assert/strict";
import { createServer } from "vite";
import http from "node:http";
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const frontend = fileURLToPath(new URL("..", import.meta.url));
process.chdir(frontend);
import { DISCLAIMER, BANNED, ORG_ZONE, BROWSER_ZONE, user, org, domain, overview, members, freshQuestions } from "./lib/compliance-fixtures.mjs";
import { PDFJS_VERSION } from "./vite-pdfjs-decoders.mjs";

const CLAIM_WORDS = [...new Set([...BANNED, "compliant", "certified", "certification", "satisfies", "adequate", "guarantee",
  "passes audit", "compliance score", "meets the requirement"])];
const STORAGE_HOST = "files.example.test";
const SHOTS = process.env.EVIDENCE_PREVIEW_SHOTS ? path.resolve(frontend, "..", process.env.EVIDENCE_PREVIEW_SHOTS) : null;
const MAX_SHOT_BYTES = 150 * 1024;
const PROD_CSP = (() => {
  const conf = JSON.parse(fs.readFileSync(path.join(frontend, "..", "vercel.json"), "utf8"));
  for (const block of conf.headers || []) for (const h of block.headers || []) if (h.key === "Content-Security-Policy") return h.value;
  throw new Error("vercel.json has no Content-Security-Policy");
})();

// ── Real sample bytes ─────────────────────────────────────────────────────────
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function makePng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const i = y * (width * 3 + 1) + 1 + x * 3;
      const band = y > height * 0.2 && y < height * 0.32 && x > width * 0.1 && x < width * 0.7;
      const line = y > height * 0.45 && (y % 18 < 4) && x > width * 0.1 && x < width * (0.9 - (y % 54) / 200);
      const [r, g, b] = band ? [198, 58, 20] : line ? [87, 82, 68] : [248, 246, 240];
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const FIXTURES = path.join(frontend, "scripts", "fixtures");
const PNG = makePng(480, 300);
const PDF_SAMPLE = fs.readFileSync(path.join(FIXTURES, "evidence-sample.pdf"));
const PDF_JPX = fs.readFileSync(path.join(FIXTURES, "evidence-jpx.pdf"));
const PDF_CORRUPT = Buffer.from("%PDF-1.4\ncorrupted-bytes-for-fallback-check\n", "latin1");
const BYTES = {
  "ef-png": [PNG, "image/png"],
  "ef-pdf": [PDF_SAMPLE, "application/pdf"],
  "ef-pdf-jpx": [PDF_JPX, "application/pdf"],
  "ef-pdf-bad": [PDF_CORRUPT, "application/pdf"],
};

const KEY = "dpo.designated";
const row = (id, name, content_type, type_label, size_bytes, uploaded_at) => ({ id, question_key: KEY, attestation_id: "a-dpo", display_name: name,
  content_type, type_label, size_bytes, sha256: "e".repeat(64), uploaded_at, uploaded_by: "Ada Obi" });
const freshFiles = (includeExtraPdfs = false) => [
  row("ef-png", "office-signage-photo.png", "image/png", "PNG image", PNG.length, "2026-10-21T09:00:00Z"),
  row("ef-pdf", "dpo-appointment-letter.pdf", "application/pdf", "PDF", PDF_SAMPLE.length, "2026-10-17T09:00:00Z"),
  ...(includeExtraPdfs ? [
    row("ef-pdf-jpx", "scanned-certificate-jpx.pdf", "application/pdf", "PDF", PDF_JPX.length, "2026-10-16T09:00:00Z"),
    row("ef-pdf-bad", "corrupt-upload.pdf", "application/pdf", "PDF", PDF_CORRUPT.length, "2026-10-15T09:00:00Z"),
  ] : []),
  row("ef-docx", "board-minutes-october.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word document (DOCX)", 48213, "2026-10-12T09:00:00Z"),
];
const KIND_OF = { pdf: ["application/pdf", "PDF"], png: ["image/png", "PNG image"], jpg: ["image/jpeg", "JPEG image"], jpeg: ["image/jpeg", "JPEG image"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word document (DOCX)"] };

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepEqual(a, b, msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let files = freshFiles();
const state = { uploadMode: "ok", pending: null, contentDelay: 0, failContent: 0, csp: false };
const log = { content: [], download: [], uploads: [], storage: [], external: [], serverPaths: [], failedBlobs: [] };

const sendJson = (res, status, body) => {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const saveUpload = (res, key, name) => {
  const ext = name.split(".").pop().toLowerCase();
  const [content_type, type_label] = KIND_OF[ext] || KIND_OF.pdf;
  const made = { ...row(`ef-new-${log.uploads.length}`, name, content_type, type_label, 14, new Date().toISOString()), question_key: key, uploaded_by: "Compliance Review" };
  files.unshift(made);
  sendJson(res, 201, made);
};

// Stubbed /api/ routes served directly by our local test HTTP/Vite server (so Puppeteer never intercepts or pauses
// dedicated Web Worker dynamic imports such as /pdfjs/<version>/openjpeg_nowasm_fallback.js).
function handleApi(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const p = url.pathname;
  const method = req.method || "GET";
  if (p.endsWith("/auth/bootstrap")) return sendJson(res, 200, { user, email_verified: true, memberships: [{ org: { ...org, plan: "growth" }, role: "owner", domains: [domain] }] });
  if (p.endsWith("/compliance/overview")) return sendJson(res, 200, overview("growth"));
  if (p.endsWith("/compliance/questionnaire")) {
    const questions = freshQuestions();
    return sendJson(res, 200, { disclaimer: DISCLAIMER, version: "ndpa-gaid-questionnaire-v1", register_version: "x", display_timezone: ORG_ZONE,
      answered: questions.filter((q) => q.shown && q.answer_state !== "unanswered").length, questions });
  }
  if (p.includes("/compliance/evidence-files")) {
    const one = p.match(/\/evidence-files\/([^/]+)(\/download|\/content)?$/);
    if (!one && method === "GET") {
      return sendJson(res, 200, { files, usage: { files: files.length, bytes: 1 }, uploads_available: true,
        limits: { max_bytes: 10 * 1024 * 1024, max_files: 100, max_total_bytes: 500 * 1024 * 1024, extensions: ["docx", "jpeg", "jpg", "pdf", "png"], label: "x" } });
    }
    if (!one && method === "POST") {
      const key = url.searchParams.get("question_key");
      const name = decodeURIComponent(String(req.headers["x-file-name"] || ""));
      log.uploads.push({ key, name, auth: req.headers.authorization });
      req.resume(); // drain request body cleanly
      if (state.uploadMode === "hold") {
        req.on("end", () => { state.pending = { res, key, name }; });
        return;
      }
      if (state.uploadMode === "fail500") { state.uploadMode = "ok"; return sendJson(res, 500, { detail: "Internal Server Error: psycopg.OperationalError at line 42" }); }
      if (state.uploadMode === "raw422") { state.uploadMode = "ok"; return sendJson(res, 422, { detail: "Traceback (most recent call last): secret internals" }); }
      return void setTimeout(() => saveUpload(res, key, name), 150);
    }
    if (one && one[2] === "/content" && method === "GET") {
      log.content.push({ id: one[1], auth: req.headers.authorization, cache: req.headers["cache-control"] || "" });
      const respond = () => {
        if (res.writableEnded) return;
        if (state.failContent > 0) { state.failContent--; return sendJson(res, 502, { detail: "The preview could not be loaded. Try again." }); }
        const found = BYTES[one[1]];
        if (!found) return sendJson(res, 415, { detail: "This type of file cannot be previewed. Download it instead." });
        res.writeHead(200, { "Content-Type": found[1], "Content-Disposition": "attachment", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(found[0]);
      };
      return void (state.contentDelay ? setTimeout(respond, state.contentDelay) : respond());
    }
    if (one && one[2] === "/download" && method === "GET") {
      log.download.push(one[1]);
      const f = files.find((x) => x.id === one[1]);
      return sendJson(res, 200, { url: `https://${STORAGE_HOST}/object/sign/${one[1]}?token=t&download=x`, expires_in: 60, display_name: f?.display_name || "x" });
    }
    if (one && method === "DELETE") { files = files.filter((f) => f.id !== one[1]); return sendJson(res, 200, { id: one[1], removed: true }); }
  }
  if (p.endsWith("/api/v1/members")) return sendJson(res, 200, members);
  if (p.endsWith("/remediation")) return sendJson(res, 200, { tasks: [], total: 0 });
  if (p.endsWith("/domains")) return sendJson(res, 200, [domain]);
  if (p.includes("/notifications")) return sendJson(res, 200, { notifications: [], unread_count: 0 });
  if (p.includes("/platform/")) return sendJson(res, 403, { detail: "no" });
  return sendJson(res, 200, {});
}

const server = await createServer({ root: frontend, server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
// Stub /api/ locally, record every same-origin path (including worker-initiated imports), and apply the exact
// vercel.json CSP + nosniff to every same-origin response when state.csp is on.
server.middlewares.stack.unshift({
  route: "",
  handle(req, res, next) {
    const pathname = (req.url || "").split("?")[0];
    if (pathname.startsWith("/api/")) return void handleApi(req, res);
    log.serverPaths.push(pathname);
    if (state.csp) {
      res.setHeader("Content-Security-Policy", PROD_CSP);
      res.setHeader("X-Content-Type-Options", "nosniff");
    }
    next();
  },
});

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json",
  ".woff2": "font/woff2", ".ico": "image/x-icon" };

function startDistServer(distDir) {
  const distPaths = [];
  const srv = http.createServer((req, res) => {
    const pathname = decodeURIComponent((req.url || "/").split("?")[0]);
    if (pathname.startsWith("/api/")) return void handleApi(req, res);
    distPaths.push(pathname);
    res.setHeader("Content-Security-Policy", PROD_CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    const rel = pathname.replace(/^\/+/, "");
    const candidate = path.resolve(distDir, rel);
    const file = candidate.startsWith(distDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate : path.join(distDir, "app.html");
    const ext = path.extname(file);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, origin: `http://127.0.0.1:${srv.address().port}`, paths: distPaths })));
}

let browser;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cyph-evidence-"));
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  // Resolve every non-loopback host to NOTFOUND so nothing (page or Web Worker) can ever touch the network.
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/chromium",
    headless: true,
    args: ["--no-sandbox", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  let activeOrigin = origin;
  const reset = (includeExtraPdfs = false) => {
    if (state.pending && !state.pending.res.writableEnded) state.pending.res.destroy();
    files = freshFiles(includeExtraPdfs);
    Object.assign(state, { uploadMode: "ok", pending: null, contentDelay: 0, failContent: 0 });
    for (const k of Object.keys(log)) log[k].length = 0;
  };

  page.on("request", (request) => {
    let url;
    try { url = new URL(request.url()); } catch { return; }
    if (url.hostname === STORAGE_HOST) log.storage.push(url.href);
    else if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== activeOrigin) log.external.push(url.href);
  });
  page.on("requestfailed", (request) => {
    if (request.url().startsWith("blob:")) log.failedBlobs.push(request.url());
  });

  await page.emulateTimezone(BROWSER_ZONE);
  await page.evaluateOnNewDocument((u) => {
    localStorage.setItem(`cyphward-tour-v1:${u.id}`, "done");
    localStorage.setItem("cyphward-session", JSON.stringify({ access_token: "t", refresh_token: "r", user: u, _expires_at: Date.now() + 864000000 }));
    localStorage.setItem("cyphward-welcome-sent", u.id);
    localStorage.setItem("cyphward-theme", "light");
    localStorage.setItem("cyphward-cookie-consent", "accepted");
    // Probes: blob URLs made and revoked, the upload request and its aborts, links the page follows, CSP violations.
    window.__blobs = { made: [], revoked: [] };
    const make = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (b) => { const url = make(b); window.__blobs.made.push(url); return url; };
    URL.revokeObjectURL = (url) => { window.__blobs.revoked.push(url); return revoke(url); };
    window.__xhr = null; window.__aborts = 0; window.__holdUploadProgress = false;
    const send = XMLHttpRequest.prototype.send, abort = XMLHttpRequest.prototype.abort;
    XMLHttpRequest.prototype.send = function (...args) {
      window.__xhr = this;
      if (window.__holdUploadProgress && this.upload?.onprogress) {
        const orig = this.upload.onprogress;
        this.upload.onprogress = function (ev) { if (!ev.isTrusted) return orig.call(this, ev); };
      }
      return send.apply(this, args);
    };
    XMLHttpRequest.prototype.abort = function () { window.__aborts++; return abort.call(this); };
    window.__followed = [];
    window.__violations = [];
    document.addEventListener("securitypolicyviolation", (e) => window.__violations.push([e.effectiveDirective, String(e.blockedURI).slice(0, 60)]));
    HTMLAnchorElement.prototype.click = function () { window.__followed.push([this.href, this.getAttribute("download")]); };
  }, user);

  const fq = `[data-testid="question-${KEY}"]`;
  const zone = `[data-testid="drop-zone-${KEY}"]`;
  const attach = `[data-testid="attach-${KEY}"]`;
  const dialogSel = '[role="dialog"]';
  const zoneState = () => page.$eval(zone, (z) => z.dataset.state);
  const active = () => page.evaluate(() => {
    const a = document.activeElement;
    return { testid: a?.getAttribute("data-testid") || "", focus: a?.getAttribute("data-focus") || "", previewFor: a?.getAttribute("data-preview-for") || "", inDialog: !!a?.closest('[role="dialog"]'), tag: a?.tagName };
  });
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const noClaims = async (where) => {
    const text = (await page.evaluate(() => document.body.innerText)).toLowerCase();
    for (const phrase of CLAIM_WORDS) ok(!text.includes(phrase), `${where}: claim wording "${phrase}"`);
  };
  const noStorageUrlInPage = async (where) => {
    const hits = await page.evaluate((host) => {
      const found = [];
      for (const el of document.querySelectorAll("*")) {
        for (const attr of el.getAttributeNames()) {
          const v = el.getAttribute(attr) || "";
          if (v.includes(host) || /\/storage\/v1\/object/.test(v)) found.push(`${el.tagName}.${attr}`);
        }
      }
      return found.concat([...document.querySelectorAll("iframe, embed, frame, object")].map((e) => `${e.tagName} present`));
    }, STORAGE_HOST);
    eq(hits, [], `${where}: no storage URL, object or frame in the page`);
    eq(log.storage, [], `${where}: nothing requested from the storage host`);
  };
  const dropFile = (selector, name, body, type) => page.evaluate((sel, n, b, t) => {
    const target = document.querySelector(sel);
    const dt = new DataTransfer();
    dt.items.add(new File([b], n, { type: t }));
    for (const kind of ["dragenter", "dragover", "drop"]) target.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, selector, name, body, type);
  const tempFile = (name, bytes) => { const full = path.join(tmp, name); fs.writeFileSync(full, bytes); return full; };
  const keyboardUpload = async (name, bytes) => {
    await page.$eval(attach, (b) => b.focus());
    const chooserP = page.waitForFileChooser({ timeout: 5000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    await page.keyboard.press("Enter");
    const chooser = await chooserP;
    await chooser.accept([tempFile(name, bytes)]);
  };
  const openComply = async (baseOrigin = origin) => {
    activeOrigin = baseOrigin;
    await page.goto(`${baseOrigin}/comply`, { waitUntil: "networkidle0" });
    await page.waitForSelector('[data-testid="compliance-disclaimer"]', { timeout: 10000 });
    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((b) => b.getAttribute("aria-label") === "Answer questions")?.click());
    await page.waitForFunction(() => [...document.querySelectorAll('nav[aria-label="Question groups"] button')].some((b) => b.textContent.trim() === "2. Data protection officer"), { timeout: 10000 });
    await page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Question groups"] button')].find((b) => b.textContent.trim() === "2. Data protection officer").click());
    await page.waitForSelector(`${fq} [data-testid="file-ef-png"]`, { timeout: 10000 });
    // Clear external requests made by index.html itself (Google Fonts stylesheet) so any later external call fails.
    log.external.length = 0;
  };
  const openPreviewByKeyboard = async (id) => {
    await page.$eval(`[data-preview-for="${id}"]`, (b) => { b.scrollIntoView({ block: "center" }); b.focus(); });
    await page.keyboard.press("Enter");
    await page.waitForSelector(`${dialogSel} [data-testid="evidence-preview"]`, { timeout: 5000 });
  };
  const waitPdfRendered = (expectedPage = 1, expectedZoom = null) => page.waitForFunction(
    (p, z) => {
      const c = document.querySelector('[data-testid="preview-pdf-canvas"]');
      const wrap = document.querySelector('[data-testid="preview-pdf"]');
      if (!c || !wrap) return false;
      if (c.getAttribute("data-rendered") !== "true") return false;
      if (Number(c.getAttribute("data-page")) !== p) return false;
      if (z !== null && Number(wrap.getAttribute("data-zoom")) !== z) return false;
      return c.width > 0 && c.height > 0;
    },
    { timeout: 25000 },
    expectedPage,
    expectedZoom,
  );
  const sampleCanvas = () => page.evaluate(() => {
    const c = document.querySelector('[data-testid="preview-pdf-canvas"]');
    const ctx = c.getContext("2d");
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    let nonWhite = 0;
    let accent = 0;
    let hash = 2166136261;
    // Sample every 16th pixel for speed while still covering ink, accents and page differences.
    for (let i = 0; i < data.length; i += 64) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r < 240 || g < 240 || b < 240) nonWhite++;
      if (r > 150 && g < 100 && b < 60) accent++;
      hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619) >>> 0;
    }
    const rect = c.getBoundingClientRect();
    return { width, height, cssW: Math.round(rect.width), cssH: Math.round(rect.height), nonWhite, accent, hash,
      canvases: document.querySelectorAll('[role="dialog"] canvas').length };
  });
  const waitClosed = () => page.waitForFunction(() => !document.querySelector('[role="dialog"]'), { timeout: 5000 });
  const shot = async (label, settleMs = 350) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    const file = path.join(SHOTS, `${label}.jpg`);
    await page.mouse.move(1, page.viewport().height - 1); // no hover state on the close button
    await sleep(settleMs);
    await page.screenshot({ path: file, type: "jpeg", quality: 72 });
    const size = fs.statSync(file).size;
    ok(size < MAX_SHOT_BYTES, `${label}: screenshot is ${size} bytes (limit ${MAX_SHOT_BYTES})`);
  };
  const pdfPaths = (paths) => paths.filter((p) => /EvidencePdfPreview|pdfjs-dist|pdf\.worker|\/pdfjs\//i.test(p));
  const results = {};

  for (const [name, width, height] of [["desktop", 1440, 900], ["mobile-390", 390, 844], ["mobile-320", 320, 640]]) {
    reset();
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
    await page.setViewport({ width, height, isMobile: width < 768, hasTouch: width < 768 });
    await openComply();
    const phone = width < 768;

    // ── 1. Drop zone ────────────────────────────────────────────────────────
    const z = await page.$eval(attach, (b) => ({ tag: b.tagName, type: b.type, tab: b.tabIndex, text: b.textContent.replace(/\s+/g, " ").trim(),
      described: document.getElementById(b.getAttribute("aria-describedby") || "")?.textContent || "", h: b.getBoundingClientRect().height }));
    eq([z.tag, z.type, z.tab], ["BUTTON", "button", 0], `${name}: the drop zone is a real, focusable button`);
    ok(z.text.startsWith("ATTACH EVIDENCE") && /Drop a file here, or choose one/.test(z.text), `${name}: zone label and hint (${z.text})`);
    ok(/PDF, PNG, JPG or DOCX, up to 10\.0 MB/.test(z.described) && /does not read or review it/.test(z.described), `${name}: the zone is described by the limits`);
    ok(z.h >= 44, `${name}: zone is at least 44px tall (${z.h})`);
    eq(await zoneState(), "idle", `${name}: idle state`);
    // Drag over and leave.
    await page.evaluate((sel) => {
      const dt = new DataTransfer(); dt.items.add(new File(["%PDF-1.4"], "x.pdf", { type: "application/pdf" }));
      document.querySelector(sel).dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, zone);
    await page.waitForFunction((sel) => document.querySelector(sel).dataset.state === "dragover", { timeout: 3000 }, zone);
    ok(/Release to attach this file/.test(await page.$eval(`${zone} [data-testid="drop-hint"]`, (e) => e.textContent)), `${name}: drag-over wording`);
    await page.evaluate((sel) => document.querySelector(sel).dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: null })), zone);
    await page.waitForFunction((sel) => document.querySelector(sel).dataset.state === "idle", { timeout: 3000 }, zone);
    ok(true, `${name}: drag leave returns to idle`);

    // Drop a file; progress follows the request's upload events; then done, the check and the new row.
    state.uploadMode = "hold";
    await page.evaluate(() => { window.__holdUploadProgress = true; });
    await dropFile(zone, "dropped-register.pdf", "%PDF-1.4 hello", "application/pdf");
    await page.waitForSelector(`${fq} [data-testid="upload-progress"]`, { timeout: 5000 });
    eq(await zoneState(), "uploading", `${name}: uploading state`);
    const up = await page.$eval(`${fq} [data-testid="upload-progress"]`, (e) => e.innerText.replace(/\s+/g, " "));
    ok(/Uploading dropped-register\.pdf/.test(up) && /PDF · 14 B/.test(up), `${name}: file name, type and size during upload (${up})`);
    await page.waitForFunction(() => !!window.__xhr, { timeout: 5000 });
    for (let i = 0; i < 50 && !state.pending; i++) await sleep(20);
    for (const [loaded, want] of [[3, "30"], [7, "70"]]) {
      await page.evaluate((l) => window.__xhr.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: l, total: 10 })), loaded);
      await page.waitForFunction((sel, w) => document.querySelector(`${sel} [data-testid="upload-bar"]`)?.getAttribute("aria-valuenow") === w, { timeout: 3000 }, fq, want);
      ok((await page.$eval(`${fq} [data-testid="upload-percent"]`, (e) => e.textContent)).includes(`${want}%`), `${name}: ${want}% shown from a progress event`);
    }
    if (phone) {
      await page.$eval(`${fq} [data-testid="upload-progress"]`, (e) => e.scrollIntoView({ block: "center" }));
      await shot(`upload-progress-${width}`, 300);
    }
    const bar = await page.$eval(`${fq} [data-testid="upload-bar"] > span`, (s) => s.style.transform);
    eq(bar, "scaleX(0.7)", `${name}: the bar fills to the reported fraction`);
    await page.evaluate(() => window.__xhr.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: 10, total: 10 })));
    await page.waitForFunction((sel) => /Checking the file/.test(document.querySelector(`${sel} [data-testid="upload-percent"]`)?.textContent || ""), { timeout: 3000 }, fq);
    ok(true, `${name}: all bytes sent shows "checking"`);
    await page.evaluate(() => { window.__holdUploadProgress = false; });
    state.uploadMode = "ok";
    const pending = state.pending;
    state.pending = null;
    saveUpload(pending.res, pending.key, pending.name);
    await page.waitForFunction((sel) => document.querySelector(sel)?.dataset.state === "done", { timeout: 5000 }, zone);
    ok(await page.$(`${zone} .evf-check`) !== null, `${name}: the done state shows the check`);
    ok(/“dropped-register\.pdf” attached/.test(await page.$eval(`${zone} [data-testid="drop-hint"]`, (e) => e.textContent)), `${name}: done wording`);
    await page.waitForSelector(`${fq} li.evf-row-new`, { timeout: 5000 });
    ok(/dropped-register\.pdf/.test(await page.$eval(`${fq} li.evf-row-new`, (li) => li.textContent)), `${name}: the new row is the uploaded file`);
    const motion = await page.evaluate((sel) => {
      const rowStyle = getComputedStyle(document.querySelector(`${sel} li.evf-row-new`));
      const check = getComputedStyle(document.querySelector(".evf-check path"));
      return { row: [rowStyle.animationName, rowStyle.animationDuration], check: [check.animationName, check.animationDuration] };
    }, fq);
    eq(motion, { row: ["evfRowIn", "0.22s"], check: ["evfCheckDraw", "0.32s"] }, `${name}: the new row slides in and the check draws with the motion tokens`);
    ok((await page.$eval(`${fq} [data-testid="upload-announce"]`, (e) => e.textContent)) === "dropped-register.pdf attached.", `${name}: success is announced`);
    eq(log.uploads.at(-1), { key: KEY, name: "dropped-register.pdf", auth: "Bearer t" }, `${name}: the dropped file was sent with the session`);
    await page.waitForFunction((sel) => document.querySelector(sel)?.dataset.state === "idle", { timeout: 5000 }, zone);
    ok(true, `${name}: done settles back to idle`);

    // Keyboard upload, then Cancel by keyboard: the request is aborted and focus comes back to the zone.
    state.uploadMode = "hold";
    const abortsBefore = await page.evaluate(() => window.__aborts);
    await keyboardUpload("keyboard-upload.png", PNG);
    await page.waitForSelector(`${fq} [data-testid="upload-cancel"]`, { timeout: 5000 });
    eq((await active()).focus, "cancel", `${name}: focus moves to Cancel while uploading`);
    ok(/PNG image · \d+(\.\d)? KB/.test(await page.$eval(`${fq} [data-testid="upload-meta"]`, (e) => e.textContent)), `${name}: type and size for a keyboard upload`);
    await page.keyboard.press("Enter");
    await page.waitForFunction((sel) => document.querySelector(sel)?.dataset.state === "idle", { timeout: 5000 }, zone);
    eq(await page.evaluate(() => window.__aborts), abortsBefore + 1, `${name}: Cancel aborts the request`);
    eq((await active()).focus, "zone", `${name}: focus returns to the drop zone after Cancel`);
    ok(!(await page.$(`${fq} [data-testid="file-error"]`)), `${name}: a cancel is not an error`);
    eq(await page.$eval(`${fq} [data-testid="upload-announce"]`, (e) => e.textContent), "Upload cancelled.", `${name}: the cancel is announced`);
    if (state.pending) { state.pending.res.destroy(); state.pending = null; }
    state.uploadMode = "ok";

    // A server error: reviewed wording only, then a retry that works, by keyboard.
    for (const [mode, wording, control] of [["fail500", "The file could not be attached. Try again.", "upload-retry"],
      ["raw422", "This file was not accepted. Check the file, or choose another one.", "upload-choose-again"]]) {
      state.uploadMode = mode;
      await keyboardUpload(`retry-${mode}.pdf`, "%PDF-1.4 retry");
      await page.waitForSelector(`${fq} [data-testid="file-error"]`, { timeout: 5000 });
      const err = await page.$eval(`${fq} [data-testid="file-error-text"]`, (e) => e.textContent);
      eq(err, wording, `${name}: ${mode} shows the reviewed message, not the server's text`);
      const focused = await active();
      eq([focused.focus, focused.testid], ["retry", control], `${name}: focus moves to the recovery action after ${mode}`);
      if (control === "upload-retry") await page.keyboard.press("Enter");
      else {
        const chooserP = page.waitForFileChooser({ timeout: 5000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
        await page.keyboard.press("Enter");
        const chooser = await chooserP;
        await chooser.accept([tempFile("replacement.pdf", "%PDF-1.4 ok")]);
      }
      await page.waitForFunction((sel) => document.querySelector(sel)?.dataset.state === "done", { timeout: 5000 }, zone);
      ok(!(await page.$(`${fq} [data-testid="file-error"]`)), `${name}: recovery after ${mode} succeeds`);
      await page.waitForFunction((sel) => document.querySelector(sel)?.dataset.state === "idle", { timeout: 5000 }, zone);
    }
    // A refused type offers another file, not a pointless retry.
    await keyboardUpload("tool.exe", "MZ");
    await page.waitForSelector(`${fq} [data-testid="upload-choose-again"]`, { timeout: 5000 });
    ok(/Only PDF, PNG, JPG\/JPEG or DOCX/.test(await page.$eval(`${fq} [data-testid="file-error-text"]`, (e) => e.textContent)), `${name}: a refused type says why`);
    await noClaims(`${name} upload states`);
    ok(await overflow() <= 0, `${name}: no horizontal scroll with the upload states`);

    // ── 2. Preview ──────────────────────────────────────────────────────────
    const rowButtons = await page.$eval(`${fq} [data-testid="file-ef-png"]`, (li) => [...li.querySelectorAll("button")].map((b) => [b.textContent.trim(), Math.round(b.getBoundingClientRect().height)]));
    eq(rowButtons.map((b) => b[0]), ["PREVIEW", "DOWNLOAD", "REMOVE"], `${name}: row actions`);
    if (phone) ok(rowButtons.every((b) => b[1] >= 44), `${name}: row actions are 44px on phones (${JSON.stringify(rowButtons)})`);

    // PNG: skeleton, then the image from a blob URL fetched through the API.
    state.contentDelay = 600;
    await openPreviewByKeyboard("ef-png");
    ok(await page.$(`${dialogSel} [data-testid="state-loading"]`) !== null, `${name}: a skeleton while the preview loads`);
    await page.waitForFunction(() => document.querySelector('[data-testid="preview-image"]')?.complete && document.querySelector('[data-testid="preview-image"]').naturalWidth > 0, { timeout: 5000 });
    state.contentDelay = 0;
    const img = await page.$eval('[data-testid="preview-image"]', (i) => ({ src: i.getAttribute("src"), alt: i.alt, w: i.naturalWidth }));
    ok(img.src.startsWith("blob:") && img.alt === "office-signage-photo.png" && img.w === 480, `${name}: PNG shown from a blob URL with the file name as alt (${JSON.stringify(img)})`);
    eq(log.content.map((c) => [c.id, c.auth]), [["ef-png", "Bearer t"]], `${name}: the bytes came through the API with the session`);
    eq(log.download, [], `${name}: a preview never asks for a storage link`);
    const meta = await page.$eval('[data-testid="preview-meta"]', (e) => e.textContent);
    ok(/PNG image · \d+(\.\d)? KB · 21 Oct 2026/.test(meta), `${name}: preview shows type, size and date (${meta})`);
    await noStorageUrlInPage(`${name} PNG preview`);
    await noClaims(`${name} PNG preview`);
    const layout = await page.evaluate(() => {
      const panel = document.querySelector('[role="dialog"]').getBoundingClientRect();
      const close = document.querySelector('[role="dialog"] .dialog-close').getBoundingClientRect();
      const dl = document.querySelector('[data-testid="preview-download"]').getBoundingClientRect();
      const body = document.querySelector('[role="dialog"] .dialog-body');
      const imgBox = document.querySelector('[data-testid="preview-image"]').getBoundingClientRect();
      return { panel: [panel.left, panel.top, panel.width, panel.height], close: [close.top, close.bottom, close.width, close.height], dl: dl.height,
        bodyOverflow: body.scrollWidth - body.clientWidth, imgRight: imgBox.right, vw: innerWidth, vh: innerHeight, page: document.documentElement.scrollWidth - innerWidth };
    });
    if (phone) eq(layout.panel.map(Math.round), [0, 0, width, height], `${name}: the dialog is full screen on a phone`);
    ok(layout.close[0] >= 0 && layout.close[1] <= layout.vh && layout.close[2] >= 44 && layout.close[3] >= 44, `${name}: close control visible and 44px (${layout.close})`);
    ok(layout.dl >= 44, `${name}: Download is 44px tall (${layout.dl})`);
    ok(layout.bodyOverflow <= 0 && layout.page <= 0 && layout.imgRight <= layout.vw, `${name}: no horizontal scroll in the PNG preview (${JSON.stringify(layout)})`);
    if (phone) await shot(`preview-png-${width}`);
    await page.keyboard.press("Escape");
    await waitClosed();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-preview-for") === "ef-png", { timeout: 3000 });
    ok(true, `${name}: Escape returns focus to the PNG row's Preview button`);
    const revoked = await page.evaluate(async (src) => {
      let readable = true;
      try { await fetch(src); } catch { readable = false; }
      return { listed: window.__blobs.revoked.includes(src), readable };
    }, img.src);
    eq(revoked, { listed: true, readable: false }, `${name}: the PNG blob URL is revoked on close`);
    log.failedBlobs.length = 0; // ignore our intentional probe fetch(revokedSrc) above

    // Reopen the same PNG (with an error-then-retry cycle) and confirm no stale revoked blob URL is ever requested.
    state.failContent = 1;
    await openPreviewByKeyboard("ef-png");
    await page.waitForSelector(`${dialogSel} [data-testid="state-error"]`, { timeout: 5000 });
    const perr = await page.$eval(`${dialogSel} [data-testid="state-error"]`, (e) => e.innerText);
    ok(/The preview could not be loaded\. Try again, or download the file instead\./.test(perr), `${name}: preview error wording (${perr})`);
    await page.evaluate(() => document.querySelector('[role="dialog"] [data-testid="state-error"] button').click());
    await page.waitForFunction(() => document.querySelector('[data-testid="preview-image"]')?.complete && document.querySelector('[data-testid="preview-image"]').naturalWidth > 0, { timeout: 5000 });
    const reopenedSrc = await page.$eval('[data-testid="preview-image"]', (i) => i.getAttribute("src"));
    ok(reopenedSrc.startsWith("blob:") && reopenedSrc !== img.src, `${name}: reopening the same PNG creates a fresh blob URL`);
    eq(log.failedBlobs, [], `${name}: reopening the same PNG never loads a stale revoked blob URL`);
    ok(true, `${name}: Try again loads the preview`);
    await page.click(`${dialogSel} .dialog-close`);
    await waitClosed();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-preview-for") === "ef-png", { timeout: 3000 });
    ok(true, `${name}: the close button returns focus to the Preview button`);

    // Lazy-loading gate: pdf.js must not have been loaded yet (not on /comply, uploads, PNG, or DOCX).
    if (name === "desktop") {
      eq(pdfPaths(log.serverPaths), [], "desktop: pdf.js is lazy-loaded and never fetched before a PDF preview opens");
    }

    // PDF: rendered to a single <canvas> via lazy-loaded pdf.js with page navigation and zoom fit-to-width.
    log.content.length = 0;
    const blobsBeforePdf = await page.evaluate(() => window.__blobs.made.length);
    const fontsBeforePdf = await page.evaluate(() => document.fonts.size);
    await openPreviewByKeyboard("ef-pdf");
    await waitPdfRendered(1, 100);
    eq(log.content.map((c) => c.id), ["ef-pdf"], `${name}: PDF bytes fetched through the API`);
    eq(await page.evaluate(() => window.__blobs.made.length), blobsBeforePdf, `${name}: PDF preview creates no blob URL`);
    if (name === "desktop") {
      ok(pdfPaths(log.serverPaths).length > 0, `${name}: pdf.js and its worker load on demand when a PDF opens`);
    }
    const p1 = await sampleCanvas();
    eq(p1.canvases, 1, `${name}: only one PDF page canvas is rendered at once`);
    ok(p1.nonWhite > 20 && p1.accent > 5, `${name}: PDF page 1 paints real ink and accent pixels (${JSON.stringify(p1)})`);
    const controls1 = await page.evaluate(() => ({
      pageText: document.querySelector('[data-testid="pdf-page"]')?.textContent?.trim(),
      zoomText: document.querySelector('[data-testid="pdf-zoom-value"]')?.textContent?.trim(),
      prevDisabled: document.querySelector('[data-testid="pdf-prev"]')?.disabled,
      nextDisabled: document.querySelector('[data-testid="pdf-next"]')?.disabled,
      fitDisabled: document.querySelector('[data-testid="pdf-zoom-fit"]')?.disabled,
      bodyOverflow: document.querySelector('[role="dialog"] .dialog-body').scrollWidth - document.querySelector('[role="dialog"] .dialog-body').clientWidth,
      vpOverflow: document.querySelector('[data-testid="preview-pdf-viewport"]').scrollWidth - document.querySelector('[data-testid="preview-pdf-viewport"]').clientWidth,
      btns: [...document.querySelectorAll('.evf-pdf-toolbar button')].map((b) => [b.getAttribute("data-testid"), Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]),
    }));
    eq([controls1.pageText, controls1.zoomText, controls1.prevDisabled, controls1.nextDisabled, controls1.fitDisabled],
      ["Page 1 of 3", "100%", true, false, true], `${name}: PDF page 1 toolbar state`);
    ok(controls1.bodyOverflow <= 0 && controls1.vpOverflow <= 2 && await overflow() <= 0,
      `${name}: PDF fit-to-width has no horizontal overflow (${JSON.stringify(controls1)})`);
    if (phone) {
      ok(controls1.btns.every(([, w, h]) => w >= 44 && h >= 44), `${name}: PDF toolbar buttons are 44px targets (${JSON.stringify(controls1.btns)})`);
      await shot(`preview-pdf-${width}`, 400);
    }
    ok(await page.$('[data-testid="preview-download"]') !== null, `${name}: PDF preview keeps Download`);
    await noStorageUrlInPage(`${name} PDF preview`);
    await noClaims(`${name} PDF preview`);

    // Page navigation: Page 1 -> Page 2 (embedded TrueType font) -> Page 3 (vector shapes) -> Page 2.
    await page.click('[data-testid="pdf-next"]');
    await waitPdfRendered(2, 100);
    const p2 = await sampleCanvas();
    ok(p2.nonWhite > 10 && p2.hash !== p1.hash, `${name}: PDF page 2 (embedded font) renders distinct pixels`);
    eq(await page.$eval('[data-testid="pdf-page"]', (e) => e.textContent.trim()), "Page 2 of 3", `${name}: page indicator updates to 2 of 3`);
    await page.click('[data-testid="pdf-next"]');
    await waitPdfRendered(3, 100);
    const p3 = await sampleCanvas();
    ok(p3.nonWhite > 20 && p3.accent > 5 && p3.hash !== p2.hash, `${name}: PDF page 3 (vector shapes) renders distinct pixels`);
    eq(await page.$eval('[data-testid="pdf-next"]', (b) => b.disabled), true, `${name}: Next is disabled on the last page`);
    await page.click('[data-testid="pdf-prev"]');
    await waitPdfRendered(2, 100);
    eq(await page.$eval('[data-testid="pdf-page"]', (e) => e.textContent.trim()), "Page 2 of 3", `${name}: Previous returns to page 2`);

    // Zoom controls: Zoom in -> Fit -> Zoom out.
    const widthAt100 = p2.cssW;
    await page.click('[data-testid="pdf-zoom-in"]');
    await waitPdfRendered(2, 125);
    const zoomedIn = await sampleCanvas();
    ok(zoomedIn.cssW > widthAt100, `${name}: Zoom in widens the rendered canvas (${widthAt100} -> ${zoomedIn.cssW})`);
    eq(await page.$eval('[data-testid="pdf-zoom-fit"]', (b) => b.disabled), false, `${name}: Fit enables once zoomed`);
    ok(await overflow() <= 0, `${name}: Zooming stays inside the PDF viewport with no page horizontal scroll`);
    await page.click('[data-testid="pdf-zoom-fit"]');
    await waitPdfRendered(2, 100);
    const backFit = await sampleCanvas();
    ok(Math.abs(backFit.cssW - widthAt100) <= 4, `${name}: Fit returns to fit-to-width (${backFit.cssW} vs ${widthAt100})`);
    await page.click('[data-testid="pdf-zoom-out"]');
    await waitPdfRendered(2, 75);
    const zoomedOut = await sampleCanvas();
    ok(zoomedOut.cssW < widthAt100, `${name}: Zoom out narrows the rendered canvas (${widthAt100} -> ${zoomedOut.cssW})`);

    await page.keyboard.press("Escape");
    await waitClosed();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-preview-for") === "ef-pdf", { timeout: 3000 });
    ok(true, `${name}: Escape closes the PDF preview and returns focus to the PDF row`);
    // Wait for loadingTask.destroy() to complete its worker round-trip and clear embedded FontFaces from document.fonts.
    await page.waitForFunction((baseline) => document.fonts.size <= baseline, { timeout: 3000 }, fontsBeforePdf);
    ok(true, `${name}: closing the PDF releases embedded FontFaces from document.fonts (no leak)`);

    if (name === "desktop") {
      // Reopening the same PDF starts cleanly (fetches once, renders page 1, and cleans up again on close).
      log.content.length = 0;
      await openPreviewByKeyboard("ef-pdf");
      await waitPdfRendered(1, 100);
      eq(log.content.map((c) => c.id), ["ef-pdf"], "desktop: reopening the same PDF fetches cleanly once");
      await page.keyboard.press("Escape");
      await waitClosed();
      await page.waitForFunction((baseline) => document.fonts.size <= baseline, { timeout: 3000 }, fontsBeforePdf);
      ok(true, "desktop: reopening and closing the same PDF succeeds with clean teardown");
    }
    results[name] = { pdfPages: 3, p1NonWhite: p1.nonWhite, p2NonWhite: p2.nonWhite, p3Accent: p3.accent };

    // DOCX: details and Download only; no bytes are fetched; Download uses the attachment-only link.
    log.content.length = 0;
    await openPreviewByKeyboard("ef-docx");
    await page.waitForSelector('[data-testid="preview-docx"]', { timeout: 5000 });
    const docx = await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"]');
      return { text: d.innerText.replace(/\s+/g, " "), media: d.querySelectorAll("img, object, iframe, embed, video, canvas").length,
        footer: [...d.querySelectorAll(".dialog-footer button")].map((b) => b.textContent.trim()), skeleton: !!d.querySelector('[data-testid="state-loading"]') };
    });
    ok(/board-minutes-october\.docx/.test(docx.text) && /Word document \(DOCX\) · 47 KB · 12 Oct 2026/.test(docx.text), `${name}: DOCX shows name, size and date (${docx.text})`);
    ok(/Word documents are not shown here/.test(docx.text) && /cannot be opened safely inside the page/.test(docx.text), `${name}: DOCX says why there is no preview`);
    eq([docx.media, docx.footer, docx.skeleton], [0, ["Download"], false], `${name}: DOCX shows no content and only Download`);
    eq(log.content, [], `${name}: no bytes fetched for a Word file`);
    if (phone) await shot(`preview-docx-${width}`);
    await noClaims(`${name} DOCX preview`);
    await page.click('[data-testid="preview-download"]');
    await page.waitForFunction(() => window.__followed.length > 0, { timeout: 5000 });
    const followed = await page.evaluate(() => window.__followed.at(-1));
    eq(log.download, ["ef-docx"], `${name}: Download asks the API for the attachment link`);
    ok(followed[0].startsWith(`https://${STORAGE_HOST}/object/sign/ef-docx`) && followed[1] === "board-minutes-october.docx", `${name}: the link is followed as a download`);
    await noStorageUrlInPage(`${name} after a download`);
    await page.keyboard.press("Escape");
    await waitClosed();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-preview-for") === "ef-docx", { timeout: 3000 });
    ok(true, `${name}: focus returns to the DOCX row`);

    // Focus is trapped inside the dialog.
    await openPreviewByKeyboard("ef-docx");
    const inside = [];
    for (let i = 0; i < 4; i++) { await page.keyboard.press("Tab"); inside.push((await active()).inDialog); }
    ok(inside.every(Boolean), `${name}: Tab stays inside the dialog`);
    await page.keyboard.press("Escape");
    await waitClosed();

    // No previews kept: nothing in storage, every image blob made was revoked, no external requests.
    const leftovers = await page.evaluate(() => ({
      unrevoked: window.__blobs.made.filter((u) => !window.__blobs.revoked.includes(u)),
      storage: JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
    }));
    eq(leftovers.unrevoked, [], `${name}: every image preview blob URL was revoked`);
    ok(!/blob:|ef-png|ef-pdf/.test(leftovers.storage), `${name}: no preview kept in browser storage`);
    eq(log.external, [], `${name}: zero external network requests`);
    ok(await overflow() <= 0, `${name}: no horizontal scroll after the previews`);
    eq(errors, [], `${name}: no page errors`);
  }

  // ── 3. The production security policy (vercel.json) on every same-origin response ──
  reset(true);
  state.csp = true;
  await page.setViewport({ width: 1440, height: 900 });
  await openComply();
  ok(PROD_CSP.includes("object-src 'none'"), "csp: vercel.json still enforces object-src 'none'");
  await openPreviewByKeyboard("ef-png");
  await page.waitForFunction(() => document.querySelector('[data-testid="preview-image"]')?.naturalWidth > 0, { timeout: 5000 });
  ok(true, "csp: PNG preview renders under the production policy (img-src blob:)");
  await page.keyboard.press("Escape");
  await waitClosed();

  // Multi-page PDF (standard font, embedded TrueType font, vector shapes) under strict vercel.json CSP.
  await openPreviewByKeyboard("ef-pdf");
  await waitPdfRendered(1, 100);
  const cspP1 = await sampleCanvas();
  ok(cspP1.nonWhite > 20 && cspP1.accent > 5, "csp: PDF page 1 renders under production vercel.json CSP");
  await page.click('[data-testid="pdf-next"]');
  await waitPdfRendered(2, 100);
  const cspP2 = await sampleCanvas();
  ok(cspP2.nonWhite > 10 && cspP2.hash !== cspP1.hash, "csp: PDF page 2 (embedded TrueType font) renders under production vercel.json CSP");
  await page.click('[data-testid="pdf-next"]');
  await waitPdfRendered(3, 100);
  const cspP3 = await sampleCanvas();
  ok(cspP3.nonWhite > 20 && cspP3.accent > 5, "csp: PDF page 3 (vector shapes) renders under production vercel.json CSP");
  await page.keyboard.press("Escape");
  await waitClosed();

  // JPEG 2000 PDF: decodes via our same-origin plain-JS fallback (/pdfjs/<version>/openjpeg_nowasm_fallback.js), no WebAssembly.
  await openPreviewByKeyboard("ef-pdf-jpx");
  await waitPdfRendered(1, 100);
  const jpxCanvas = await sampleCanvas();
  ok(jpxCanvas.nonWhite > 20 && jpxCanvas.accent > 5, `csp: JPX PDF paints image pixels via non-WASM JS decoder (${JSON.stringify(jpxCanvas)})`);
  const jpxDecoderPath = `/pdfjs/${PDFJS_VERSION}/openjpeg_nowasm_fallback.js`;
  ok(log.serverPaths.includes(jpxDecoderPath), `csp: served same-origin fallback decoder ${jpxDecoderPath}`);
  await page.keyboard.press("Escape");
  await waitClosed();

  // Corrupt PDF: shows reviewed fallback text + Download, zero page errors.
  await openPreviewByKeyboard("ef-pdf-bad");
  await page.waitForSelector('[data-testid="preview-pdf-fallback"]', { timeout: 10000 });
  const badText = await page.$eval('[data-testid="preview-pdf-fallback"]', (e) => e.innerText.replace(/\s+/g, " ").trim());
  ok(/This PDF cannot be shown here/.test(badText) && /Download it to open it on your device/.test(badText), `csp: corrupt PDF shows reviewed fallback (${badText})`);
  ok(await page.$('[data-testid="preview-download"]') !== null, "csp: corrupt PDF keeps Download button");
  await page.keyboard.press("Escape");
  await waitClosed();

  const violations = await page.evaluate(() => window.__violations);
  eq(violations, [], `csp: zero CSP violations across PNG, multi-page PDF, JPX PDF and corrupt PDF (${JSON.stringify(violations)})`);
  eq(log.external, [], "csp: zero external requests (no CDN, no remote fonts)");
  results.csp = { pdf: "canvas", jpx: true, violations: violations.length };
  state.csp = false;

  // ── 4. Production dist/ bundle check under the exact vercel.json CSP ──────
  const distDir = path.join(frontend, "dist");
  if (fs.existsSync(path.join(distDir, "app.html"))) {
    const dist = await startDistServer(distDir);
    const distPage = await browser.newPage();
    try {
      reset(true);
      activeOrigin = dist.origin;
      distPage.on("pageerror", (e) => errors.push(`dist: ${e.message}`));
      distPage.on("request", (request) => {
        let url;
        try { url = new URL(request.url()); } catch { return; }
        if (url.hostname === STORAGE_HOST) log.storage.push(url.href);
        else if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== dist.origin) log.external.push(url.href);
      });
      await distPage.emulateTimezone(BROWSER_ZONE);
      await distPage.evaluateOnNewDocument((u) => {
        localStorage.setItem(`cyphward-tour-v1:${u.id}`, "done");
        localStorage.setItem("cyphward-session", JSON.stringify({ access_token: "t", refresh_token: "r", user: u, _expires_at: Date.now() + 864000000 }));
        localStorage.setItem("cyphward-welcome-sent", u.id);
        localStorage.setItem("cyphward-theme", "light");
        localStorage.setItem("cyphward-cookie-consent", "accepted");
        window.__violations = [];
        document.addEventListener("securitypolicyviolation", (e) => window.__violations.push([e.effectiveDirective, String(e.blockedURI).slice(0, 60)]));
      }, user);
      await distPage.setViewport({ width: 1440, height: 900 });
      await distPage.goto(`${dist.origin}/comply`, { waitUntil: "networkidle0" });
      await distPage.waitForSelector('[data-testid="compliance-disclaimer"]', { timeout: 10000 });
      await distPage.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((b) => b.getAttribute("aria-label") === "Answer questions")?.click());
      await distPage.waitForFunction(() => [...document.querySelectorAll('nav[aria-label="Question groups"] button')].some((b) => b.textContent.trim() === "2. Data protection officer"), { timeout: 10000 });
      await distPage.evaluate(() => [...document.querySelectorAll('nav[aria-label="Question groups"] button')].find((b) => b.textContent.trim() === "2. Data protection officer").click());
      await distPage.waitForSelector(`${fq} [data-testid="file-ef-png"]`, { timeout: 10000 });
      log.external.length = 0;

      eq(pdfPaths(dist.paths), [], "dist: built pdf.js chunks are never loaded before a PDF preview opens");

      const distWaitPdf = (p) => distPage.waitForFunction(
        (exp) => {
          const c = document.querySelector('[data-testid="preview-pdf-canvas"]');
          return !!c && c.getAttribute("data-rendered") === "true" && Number(c.getAttribute("data-page")) === exp && c.width > 0 && c.height > 0;
        },
        { timeout: 15000 },
        p,
      );
      const distSample = () => distPage.evaluate(() => {
        const c = document.querySelector('[data-testid="preview-pdf-canvas"]');
        const { data } = c.getContext("2d").getImageData(0, 0, c.width, c.height);
        let nonWhite = 0, accent = 0, hash = 2166136261;
        for (let i = 0; i < data.length; i += 64) {
          const r = data[i], g = data[i + 1], b = data[i + 2];
          if (r < 240 || g < 240 || b < 240) nonWhite++;
          if (r > 150 && g < 100 && b < 60) accent++;
          hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619) >>> 0;
        }
        return { nonWhite, accent, hash };
      });
      const distOpen = async (id) => {
        await distPage.$eval(`[data-preview-for="${id}"]`, (b) => { b.scrollIntoView({ block: "center" }); b.focus(); });
        await distPage.keyboard.press("Enter");
        await distPage.waitForSelector(`${dialogSel} [data-testid="evidence-preview"]`, { timeout: 5000 });
      };
      const distClose = async () => {
        await distPage.keyboard.press("Escape");
        await distPage.waitForFunction(() => !document.querySelector('[role="dialog"]'), { timeout: 5000 });
      };

      await distOpen("ef-pdf");
      await distWaitPdf(1);
      const distP1 = await distSample();
      ok(distP1.nonWhite > 20 && distP1.accent > 5, "dist: built bundle renders PDF page 1 under vercel.json CSP");
      await distPage.click('[data-testid="pdf-next"]');
      await distWaitPdf(2);
      const distP2 = await distSample();
      ok(distP2.nonWhite > 10 && distP2.hash !== distP1.hash, "dist: built bundle renders PDF page 2 (embedded font) under vercel.json CSP");
      await distClose();

      await distOpen("ef-pdf-jpx");
      await distWaitPdf(1);
      const distJpx = await distSample();
      ok(distJpx.nonWhite > 20 && distJpx.accent > 5, "dist: built bundle renders JPX PDF under vercel.json CSP");
      ok(dist.paths.some((p) => /^\/assets\/pdf\.worker\.min-.*\.js$/.test(p)), "dist: built worker served from same-origin /assets/");
      ok(dist.paths.includes(jpxDecoderPath), `dist: built fallback decoder served from ${jpxDecoderPath}`);
      const distViolations = await distPage.evaluate(() => window.__violations);
      eq(distViolations, [], `dist: zero CSP violations on built bundle (${JSON.stringify(distViolations)})`);
      eq(log.external, [], "dist: zero external requests on built bundle");
      await distClose();
      results.dist = { verified: true, violations: distViolations.length };
    } finally {
      activeOrigin = origin;
      await distPage.close();
      dist.srv.closeAllConnections?.();
      await new Promise((r) => dist.srv.close(r));
    }
  }

  // ── 5. Reduced motion ─────────────────────────────────────────────────────
  reset();
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await openComply();
  const instant = (s) => s.animationName === "none" || parseFloat(s.animationDuration) <= 0.0001;
  const still = (s) => s.transitionProperty === "none" || s.transitionDuration.split(",").every((d) => parseFloat(d) <= 0.0001);
  const zoneMotion = await page.$eval(zone, (z) => { const s = getComputedStyle(z); return { transitionProperty: s.transitionProperty, transitionDuration: s.transitionDuration }; });
  ok(still(zoneMotion), `reduced motion: the drop zone changes state instantly (${JSON.stringify(zoneMotion)})`);
  state.uploadMode = "hold";
  await dropFile(zone, "calm.pdf", "%PDF-1.4 calm", "application/pdf");
  await page.waitForSelector(`${fq} [data-testid="upload-bar"] > span`, { timeout: 5000 });
  const barMotion = await page.$eval(`${fq} [data-testid="upload-bar"] > span`, (b) => { const s = getComputedStyle(b); return { transitionProperty: s.transitionProperty, transitionDuration: s.transitionDuration }; });
  ok(still(barMotion), `reduced motion: the progress bar jumps (${JSON.stringify(barMotion)})`);
  state.uploadMode = "ok";
  for (let i = 0; i < 50 && !state.pending; i++) await sleep(20);
  const pendingCalm = state.pending;
  state.pending = null;
  saveUpload(pendingCalm.res, pendingCalm.key, pendingCalm.name);
  await page.waitForSelector(`${fq} .evf-row-new`, { timeout: 5000 });
  const calm = await page.evaluate(() => {
    const pick = (el) => { const s = getComputedStyle(el); return { animationName: s.animationName, animationDuration: s.animationDuration }; };
    return { row: pick(document.querySelector(".evf-row-new")), check: pick(document.querySelector(".evf-check path")) };
  });
  ok(instant(calm.row) && instant(calm.check), `reduced motion: no row slide and no check draw (${JSON.stringify(calm)})`);
  await openPreviewByKeyboard("ef-png");
  const dlg = await page.evaluate(() => {
    const pick = (el) => { const s = getComputedStyle(el); return { animationName: s.animationName, animationDuration: s.animationDuration }; };
    return { panel: pick(document.querySelector(".dialog-panel")), backdrop: pick(document.querySelector(".dialog-backdrop")) };
  });
  ok(instant(dlg.panel) && instant(dlg.backdrop), `reduced motion: the dialog opens instantly (${JSON.stringify(dlg)})`);
  await page.keyboard.press("Escape");
  await waitClosed();
  eq(errors, [], "no page errors overall");
  console.log(JSON.stringify(results));
  console.log(`evidence upload and preview: drop zone, progress and cancel, previews (PNG, lazy pdf.js PDF with pages/zoom/JPX/fallback, DOCX), blob revoke, focus, storage URLs, production CSP, 1440/390/320 and reduced motion: ${checks} checks passed`);
} finally {
  if (state.pending && !state.pending.res.writableEnded) state.pending.res.destroy();
  fs.rmSync(tmp, { recursive: true, force: true });
  if (browser) await browser.close();
  await server.close();
}

// The home page's intro video, in a real browser: pressing play never shows a blank card (docs: the owner saw a
// white page between the click and the first frame). Nothing reaches YouTube: a stand-in player answers at the
// real player's address and speaks the real player's messages (probed on the live player, 2026-12-15:
// initialDelivery {playerState: 3}, onReady, then infoDelivery {playerState: 1} once the video plays).
//   plays    the player loads slowly, buffers, then plays: until it plays, every frame shows our poster; once it
//            plays, the poster is gone within a moment
//   blocked  the browser blocks autoplay (the player is ready but cued): the poster lifts so YouTube's own play
//            button can be pressed
//   silent   the player never reports anything: the poster still lifts (the visitor is never stuck behind it)
// Run: npm run test:intro-video-ui   (CHROME_BIN overrides /usr/bin/chromium)
import assert from "node:assert/strict";
import { createServer } from "vite";
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";

const frontend = fileURLToPath(new URL("..", import.meta.url));
const PLAYER = "https://www.youtube-nocookie.com";
const LOAD_MS = 1500; // the stand-in player's page arrives this late, like a real one on a slow line
const PLAY_AFTER_MS = 1800; // and starts playing this long after it was asked to report
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stand-in player: black while it loads (like YouTube's), then a striped "picture" once it plays.
const playerPage = (mode) => `<!doctype html><html><body style="margin:0;background:#000;height:100vh">
<div id="pic" style="display:none;height:100%;background:repeating-linear-gradient(90deg,#c63a14 0 40px,#f5f2ea 40px 80px)"></div>
<script>
// Like the real player: it plays (unless autoplay is blocked) whether or not anyone listens, and reports its
// state only to a page that asked ({"event":"listening"}).
const mode = ${JSON.stringify(mode)};
let told = false, playing = false;
const send = (event, info) => told && mode !== "silent" && parent.postMessage(JSON.stringify({ event, info, id: "intro", channel: "widget" }), "*");
addEventListener("message", (e) => {
  let d; try { d = JSON.parse(e.data); } catch { return; }
  if (d.event !== "listening" || told) return;
  told = true;
  send("initialDelivery", { playerState: playing ? 1 : mode === "blocked" ? 5 : 3, currentTime: 0 });
  send("onReady", null);
});
if (mode !== "blocked") setTimeout(() => { playing = true; document.getElementById("pic").style.display = "block"; send("infoDelivery", { playerState: 1, currentTime: 0.02 }); }, ${PLAY_AFTER_MS});
</script></body></html>`;

const server = await createServer({ root: frontend, server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
await server.listen();
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
let failures = 0;
const check = (cond, msg) => { if (!cond) { failures++; console.error(`FAIL ${msg}`); } else console.log(`  ok  ${msg}`); };

async function run(mode, { width = 1440, height = 900 } = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width, height });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setRequestInterception(true);
  page.on("request", async (req) => {
    const url = new URL(req.url());
    if (url.origin === PLAYER && url.pathname.startsWith("/embed/")) {
      await sleep(LOAD_MS);
      return req.respond({ status: 200, contentType: "text/html", body: playerPage(mode) }).catch(() => {});
    }
    if (url.origin !== origin) return req.abort();
    if (url.pathname.startsWith("/api/")) return req.respond({ status: 401, contentType: "application/json", body: '{"detail":"Not signed in"}' });
    return req.continue();
  });
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#intro .intro-facade", { timeout: 20000 });
  await page.$eval("#intro", (el) => el.scrollIntoView({ block: "center" }));
  await sleep(1200); // the section's reveal animation
  const card = await page.$("#intro .intro-frame");
  // Measures the card the way a visitor sees it: the spread of grey levels (a blank card has almost none) and
  // whether the stand-in's "picture" (its stripes) is showing.
  const look = async () => {
    const png = await card.screenshot({ encoding: "base64" });
    return page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = 160; c.height = 90;
      const g = c.getContext("2d");
      const m = 8; // inside the card's border
      g.drawImage(img, m, m, img.width - 2 * m, img.height - 2 * m, 0, 0, 160, 90);
      const d = g.getImageData(0, 0, 160, 90).data;
      let sum = 0, sq = 0, stripes = 0;
      const n = d.length / 4;
      for (let i = 0; i < d.length; i += 4) {
        const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        sum += y; sq += y * y;
        if (d[i] > 170 && d[i + 1] < 90 && d[i + 2] < 60) stripes++;
      }
      const mean = sum / n;
      return { spread: Math.sqrt(Math.max(0, sq / n - mean * mean)), stripes: stripes / n };
    }, png);
  };
  const before = await look();
  const t0 = Date.now();
  await page.click("#intro .intro-facade");
  await page.mouse.move(2, 2); // the site's cursor ring follows the mouse; keep it off the card
  const frames = [];
  for (;;) {
    const ms = Date.now() - t0;
    if (ms > (mode === "silent" ? 12500 : 7000)) break;
    frames.push({ ms, ...(await look()) });
    await sleep(80);
  }
  await ctx.close();
  if (process.env.TRACE) console.log(`    ${mode} ${width}: ` + frames.map((f) => `${f.ms}:${f.spread.toFixed(0)}${f.stripes > 0.3 ? "S" : ""}`).join(" "));
  return { before, frames, errors };
}

try {
  for (const [label, size] of [["1440", { width: 1440, height: 900 }], ["390", { width: 390, height: 844 }]]) {
    {
      const { before, frames, errors } = await run("plays", size);
      const playAt = LOAD_MS + PLAY_AFTER_MS;
      const blank = frames.filter((f) => f.spread < 6);
      check(before.spread >= 6, `[${label}] the poster shows before play (grey spread ${before.spread.toFixed(1)})`);
      check(blank.length === 0, `[${label}] plays: no blank frame after the click${blank.length ? ` (blank at ${blank.map((f) => f.ms).join(", ")} ms)` : ""}`);
      const early = frames.filter((f) => f.ms < playAt - 200 && f.stripes > 0.05);
      check(early.length === 0, `[${label}] plays: the player stays hidden until it plays`);
      const shown = frames.find((f) => f.stripes > 0.3);
      check(shown && shown.ms < playAt + 1200, `[${label}] plays: the video shows within a moment of playing (${shown ? shown.ms : "never"} ms; plays at ~${playAt} ms)`);
      check(errors.length === 0, `[${label}] plays: no page errors ${errors.join(" | ")}`);
    }
    if (label !== "1440") continue;
    {
      const { frames } = await run("blocked", size);
      const firstBlack = frames.find((f) => f.spread < 6);
      check(firstBlack && firstBlack.ms < LOAD_MS + 3500, `[${label}] blocked: the poster lifts so YouTube's play button can be pressed (${firstBlack ? firstBlack.ms : "never"} ms)`);
    }
    {
      const { frames } = await run("silent", size);
      // the stand-in plays without reporting it, so once the poster lifts its "picture" shows
      const lifted = frames.find((f) => f.stripes > 0.3 || f.spread < 6);
      check(lifted && lifted.ms >= 9000 && lifted.ms <= 11500, `[${label}] silent: the poster lifts even if the player never reports (${lifted ? lifted.ms : "never"} ms; limit 10000)`);
    }
  }
} finally {
  await browser.close();
  await server.close();
}
assert.equal(failures, 0, `${failures} check(s) failed`);
console.log("\nintro video: all checks passed");

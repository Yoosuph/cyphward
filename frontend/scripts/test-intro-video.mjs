// Unit tests for src/lib/introVideo.ts (the landing page's intro video). Run: npm run test:intro-video
import assert from "node:assert/strict";
import { transform } from "esbuild";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const source = await readFile(fileURLToPath(new URL("../src/lib/introVideo.ts", import.meta.url)), "utf8");
const { code } = await transform(source, { loader: "ts", format: "esm" });
const m = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

let passed = 0;
const test = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

test("reads the video id from every link shape YouTube hands out", () => {
  for (const link of [
    "https://youtu.be/dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?si=abc123",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/embed/dQw4w9WgXcQ",
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/live/dQw4w9WgXcQ",
    "dQw4w9WgXcQ",
    "  https://youtu.be/dQw4w9WgXcQ  ",
  ]) {
    assert.equal(m.youtubeId(link), "dQw4w9WgXcQ", link);
  }
});

test("rejects anything that is not a YouTube video link", () => {
  for (const bad of [
    "",
    "https://vimeo.com/123456",
    "https://evil.example/watch?v=dQw4w9WgXcQ",
    "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/@Cyphward",
    "https://www.youtube.com/watch?v=short",
    "https://youtu.be/dQw4w9WgXcQ\"><script>",
    "javascript:alert(1)",
    "http://youtu.be/dQw4w9WgXcQ",
    "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com@evil.example/watch?v=dQw4w9WgXcQ",
    "ab.cd/ef-gh",
    "https://youtu.be/ab.cd/ef-gh",
    null,
    undefined,
  ]) {
    assert.equal(m.youtubeId(bad), null, String(bad));
  }
});

test("builds the embed URL on the privacy-enhanced host", () => {
  const url = new URL(m.introEmbedUrl("dQw4w9WgXcQ"));
  assert.equal(url.origin, "https://www.youtube-nocookie.com");
  assert.equal(url.pathname, "/embed/dQw4w9WgXcQ");
  assert.equal(url.searchParams.get("autoplay"), "1");
  assert.equal(url.searchParams.get("rel"), "0");
  assert.equal(url.searchParams.get("playsinline"), "1");
});

test("the section stays hidden until a valid link is set", () => {
  assert.equal(m.introVideoId({ url: null }), null);
  assert.equal(m.introVideoId({ url: "https://www.youtube.com/@Cyphward" }), null);
  assert.equal(m.introVideoId({ url: "https://youtu.be/dQw4w9WgXcQ" }), "dQw4w9WgXcQ");
  assert.ok(m.INTRO_VIDEO && "url" in m.INTRO_VIDEO, "INTRO_VIDEO config is exported");
});

test("the published intro film is the one the landing page shows", () => {
  assert.equal(m.introVideoId(), "ZAIV0UOrlDI");
  assert.equal(m.INTRO_VIDEO.length, "0:50");
});

test("the site's content security policy lets the privacy-enhanced player load", () => {
  const vercel = JSON.parse(readFileSync(fileURLToPath(new URL("../../vercel.json", import.meta.url)), "utf8"));
  const csp = vercel.headers.flatMap((h) => h.headers).find((x) => x.key === "Content-Security-Policy").value;
  const frameSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("frame-src"));
  assert.ok(frameSrc.split(/\s+/).includes("https://www.youtube-nocookie.com"), frameSrc);
  assert.ok(!frameSrc.includes("https://www.youtube.com"), "only the privacy-enhanced host");
});

test("the privacy policy explains the YouTube embed, and the section links to it", () => {
  const privacy = readFileSync(fileURLToPath(new URL("../src/pages/Privacy.tsx", import.meta.url)), "utf8");
  const start = privacy.indexOf('heading="Cookies and local storage"');
  const cookies = privacy.slice(start, privacy.indexOf("</Section>", start));
  assert.ok(start > 0, "the policy has a cookies section");
  assert.match(cookies, /youtube-nocookie\.com/, "names the privacy-enhanced host");
  assert.match(cookies, /press play/i, "says nothing loads before play");
  assert.match(cookies, /no personal data about you/i, "claims only what is true: the channel still sees view counts");
  assert.ok(!/receive nothing back/i.test(cookies), "no claim that nothing at all comes back from YouTube");
  const processors = privacy.slice(privacy.indexOf('heading="Who else touches your data"'));
  assert.match(processors.slice(0, processors.indexOf("</Section>")), /Google<\/span>[^<]*home-page video/i, "the Google line points to the video");
  const section = readFileSync(fileURLToPath(new URL("../src/components/IntroVideo.tsx", import.meta.url)), "utf8");
  assert.match(section, /to="\/privacy"/, "the video note links to the privacy policy");
});

test("the play button's focus ring is drawn inside the clipped card", () => {
  const css = readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8");
  const rule = css.match(/\.intro-facade:focus-visible\s*\{([^}]*)\}/);
  assert.ok(rule, "an .intro-facade:focus-visible rule exists");
  const offset = rule[1].match(/outline-offset\s*:\s*(-?[\d.]+)px/);
  assert.ok(offset && Number(offset[1]) < 0, `outline-offset must be negative (the card has overflow:hidden): ${rule[1]}`);
});

test("pressing play moves keyboard focus into the player", () => {
  const section = readFileSync(fileURLToPath(new URL("../src/components/IntroVideo.tsx", import.meta.url)), "utf8");
  assert.match(section, /<iframe[\s\S]*?ref=\{playerRef\}/, "the iframe carries a ref");
  assert.match(section, /playerRef\.current\?\.focus\(\)/, "focus moves to it once it mounts");
});

// No blank frame after play: our poster stays up until the player says the video is playing.
test("the embed asks the player to report its state to this page", () => {
  const url = new URL(m.introEmbedUrl("dQw4w9WgXcQ", "https://cyphward.com"));
  assert.equal(url.searchParams.get("enablejsapi"), "1");
  assert.equal(url.searchParams.get("origin"), "https://cyphward.com");
  for (const bad of ["", "javascript:alert(1)", "https://cyphward.com/path", "cyphward.com", null, undefined]) {
    const u = new URL(m.introEmbedUrl("dQw4w9WgXcQ", bad));
    assert.equal(u.searchParams.get("origin"), null, `no origin param for ${String(bad)}`);
  }
});

test("reads the player's own messages and nothing else", () => {
  const P = "https://www.youtube-nocookie.com";
  const msg = (event, info) => JSON.stringify({ event, info, id: "intro", channel: "widget" });
  // the real player's messages (probed on the live player): ready, buffering, playing
  assert.deepEqual(m.playerMessage(P, msg("onReady", null)), { ready: true });
  assert.deepEqual(m.playerMessage(P, msg("initialDelivery", { playerState: 3, currentTime: 0 })), { ready: true, playerState: 3 });
  assert.deepEqual(m.playerMessage(P, msg("infoDelivery", { playerState: 1, currentTime: 0.02 })), { playerState: 1 });
  assert.deepEqual(m.playerMessage(P, msg("infoDelivery", { currentTime: 0.5 })), {});
  // anything else is ignored
  for (const [origin, data] of [
    ["https://www.youtube.com", msg("infoDelivery", { playerState: 1 })],
    ["https://evil.example", msg("infoDelivery", { playerState: 1 })],
    [P, "not json"],
    [P, { event: "infoDelivery", info: { playerState: 1 } }],
    [P, JSON.stringify(null)],
    [P, msg("infoDelivery", { playerState: "1" })],
  ]) {
    const r = m.playerMessage(origin, data);
    assert.ok(r === null || r.playerState === undefined, `${origin} ${String(data)} -> ${JSON.stringify(r)}`);
  }
  assert.equal(m.playerMessage("https://evil.example", msg("onReady", null)), null);
});

test("keeps our picture up until the video plays, but never traps the visitor", () => {
  const d = (s) => m.coverDecision({ ready: false, playerState: null, sinceReadyMs: 0, sinceClickMs: 0, ...s });
  assert.equal(d({ sinceClickMs: 3000 }), "keep", "player still loading");
  assert.equal(d({ playerState: 1, sinceClickMs: 400 }), "reveal", "playing");
  assert.equal(d({ ready: true, playerState: 3, sinceReadyMs: 5000, sinceClickMs: 6000 }), "keep", "still buffering");
  assert.equal(d({ ready: true, playerState: 5, sinceReadyMs: 1000, sinceClickMs: 4000 }), "keep", "just ready");
  assert.equal(d({ ready: true, playerState: 5, sinceReadyMs: 2000, sinceClickMs: 5000 }), "reveal", "autoplay blocked: show YouTube's play button");
  assert.equal(d({ ready: true, playerState: -1, sinceReadyMs: 2500, sinceClickMs: 5000 }), "reveal", "unstarted");
  assert.equal(d({ sinceClickMs: 10000 }), "reveal", "the player never reported: give up waiting");
});

// The privacy promise, checked on what actually ships: the prerendered home page (CI runs this after the build).
test("the built home page ships our poster and button, never the YouTube player", () => {
  const file = fileURLToPath(new URL("../dist/index.html", import.meta.url));
  let html;
  try { html = readFileSync(file, "utf8"); } catch {
    if (process.env.CI) throw new Error("dist/index.html missing: run npm run build before this test");
    console.log("  --  (skipped locally: no dist/; run npm run build)");
    return;
  }
  const intro = html.slice(html.indexOf('id="intro"'));
  assert.ok(html.includes('id="intro"'), "the intro section is prerendered");
  assert.match(intro, /class="intro-facade"/, "the poster button is in the page");
  assert.match(intro, /src="\/intro\/poster\.jpg"/, "the poster is our own file");
  assert.ok(!/<iframe/i.test(html), "no iframe before play");
  assert.ok(!/youtube-nocookie\.com|ytimg\.com|googlevideo\.com/i.test(html), "no player, thumbnail or video host in the page");
  assert.ok(!/<link[^>]+(preconnect|dns-prefetch|prefetch|preload)[^>]+youtu/i.test(html), "no early connection to YouTube");
});

console.log(`\n${passed} passed`);

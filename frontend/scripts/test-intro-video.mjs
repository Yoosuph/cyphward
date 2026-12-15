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
    null,
    undefined,
  ]) {
    assert.equal(m.youtubeId(bad), null, String(bad));
  }
});

test("embeds from the privacy-enhanced host, and only once played", () => {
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
  assert.equal(m.introVideoId(), "G_V6bS7M0Cs");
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
  const section = readFileSync(fileURLToPath(new URL("../src/components/IntroVideo.tsx", import.meta.url)), "utf8");
  assert.match(section, /to="\/privacy"/, "the video note links to the privacy policy");
});

console.log(`\n${passed} passed`);

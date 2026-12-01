// pdf.js (the evidence file PDF preview) decodes JPEG 2000 and JBIG2 images with WebAssembly by default. The site's
// security policy does not allow WebAssembly, so the preview turns it off and pdf.js imports its plain-JavaScript
// decoders instead, from `/pdfjs/<version>/`. This plugin serves those two files from our own origin (dev server) and
// emits them into the build, so `script-src 'self'` covers them. They load only when a PDF holds such an image.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const DIR = path.dirname(require.resolve("pdfjs-dist/package.json"));
export const PDFJS_VERSION = JSON.parse(readFileSync(path.join(DIR, "package.json"), "utf8")).version;
const DECODERS = ["openjpeg_nowasm_fallback.js", "jbig2_nowasm_fallback.js"];

export default function pdfjsDecoders() {
  const prefix = `/pdfjs/${PDFJS_VERSION}/`;
  const read = (name) => readFileSync(path.join(DIR, "wasm", name));
  return {
    name: "cyphward-pdfjs-decoders",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url || "").split("?")[0];
        const name = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "";
        if (!DECODERS.includes(name)) return next();
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.end(read(name));
      });
    },
    generateBundle() {
      for (const name of DECODERS) {
        this.emitFile({ type: "asset", fileName: `${prefix.slice(1)}${name}`, source: read(name) });
      }
    },
  };
}

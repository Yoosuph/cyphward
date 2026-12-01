import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react';
import {
  AnnotationMode,
  getDocument,
  PasswordException,
  PDFWorker,
  RenderingCancelledException,
  VerbosityLevel,
  version as PDFJS_VERSION,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import PdfWorkerCtor from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker';
import { SkBlock, SkLine, SkeletonRegion } from '../../components/ui/Skeleton';

/**
 * Lazy-loaded PDF canvas viewer for attached evidence files.
 *
 * Security and CSP:
 *  - Bundled locally from pinned `pdfjs-dist` (legacy build for broad browser support) with a Vite ES module worker
 *    served from our own origin (no CDN).
 *  - Receives the file bytes in memory (`Uint8Array`) fetched through the authenticated API; never touches a storage URL
 *    or creates a blob URL.
 *  - Disables XFA, WebAssembly (`useWasm: false`), worker network fetches, range/stream/auto-fetch, and any external font
 *    or CMap URLs. Fallback JS decoders for JPEG 2000 and JBIG2 are served from `/pdfjs/<version>/` on our own origin.
 *  - Renders one page at a time to a bounded canvas; cancels in-flight renders and lets `loadingTask.destroy()` finish
 *    releasing embedded fonts and transport state before terminating the worker (with a hard-kill fallback timer).
 */

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5] as const;
const DEFAULT_ZOOM_INDEX = 2; // 100% (fit to stage width)
const MAX_CANVAS_PIXELS = 4_000_000; // ~16 MB RGBA backing store cap
const STAGE_HORIZONTAL_PAD = 24;
const WORKER_TEARDOWN_MS = 1000;

type PdfFailure = { title: string; body: string };

function mapPdfError(err: unknown): PdfFailure {
  const name = (err as { name?: string } | null)?.name;
  if (err instanceof PasswordException || name === 'PasswordException') {
    return {
      title: 'This PDF is protected by a password',
      body: 'Password-protected PDF files cannot be shown here. Download the file to open it on your device.',
    };
  }
  return {
    title: 'This PDF cannot be shown here',
    body: 'The file could not be rendered inside the page. Download it to open it on your device.',
  };
}

export default function EvidencePdfPreview({ fileName, data }: { fileName: string; data: Uint8Array }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNum, setPageNum] = useState(1);
  const [zoomIdx, setZoomIdx] = useState(DEFAULT_ZOOM_INDEX);
  const [stageWidth, setStageWidth] = useState(0);
  const [renderedKey, setRenderedKey] = useState('');
  const [failure, setFailure] = useState<PdfFailure | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const zoom = ZOOM_STEPS[zoomIdx];

  // Parse the PDF in a dedicated same-origin module worker and tear down completely when unmounted or replaced.
  useEffect(() => {
    let live = true;
    setDoc(null);
    setNumPages(0);
    setPageNum(1);
    setZoomIdx(DEFAULT_ZOOM_INDEX);
    setRenderedKey('');
    setFailure(null);

    let rawWorker: Worker;
    let pdfWorker: PDFWorker;
    try {
      rawWorker = new PdfWorkerCtor();
      pdfWorker = PDFWorker.create({ port: rawWorker, verbosity: VerbosityLevel.ERRORS });
    } catch (err) {
      setFailure(mapPdfError(err));
      return;
    }

    const wasmUrl = new URL(`/pdfjs/${PDFJS_VERSION}/`, window.location.origin).href;
    // Slice before handing to pdf.js because transferring the buffer to the worker detaches it.
    const loadingTask = getDocument({
      data: data.slice(),
      worker: pdfWorker,
      enableXfa: false,
      useWasm: false,
      wasmUrl,
      useSystemFonts: true,
      useWorkerFetch: false,
      disableAutoFetch: true,
      disableStream: true,
      disableRange: true,
      maxImageSize: 4096 * 4096,
      canvasMaxAreaInBytes: MAX_CANVAS_PIXELS * 4,
      verbosity: VerbosityLevel.ERRORS,
    });

    loadingTask.promise
      .then(pdf => {
        if (!live) return;
        if (pdf.numPages < 1) {
          setFailure(mapPdfError(new Error('empty')));
          return;
        }
        setNumPages(pdf.numPages);
        setDoc(pdf);
      })
      .catch(err => {
        if (!live) return;
        setFailure(mapPdfError(err));
      });

    return () => {
      live = false;
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      // Wait for loadingTask.destroy() so pdf.js completes its worker round-trip and clears FontFaces from
      // document.fonts before rawWorker is terminated; hard-kill after a short timeout if the worker is wedged.
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        window.clearTimeout(killTimer);
        pdfWorker.destroy();
        rawWorker.terminate();
      };
      const killTimer = window.setTimeout(finish, WORKER_TEARDOWN_MS);
      void loadingTask.destroy().catch(() => {}).finally(finish);
    };
  }, [data]);

  // Track the PDF viewport's inner width so fit-to-width stays crisp without horizontal overflow.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.max(120, Math.floor(el.clientWidth - STAGE_HORIZONTAL_PAD));
      setStageWidth(prev => (Math.abs(prev - next) >= 4 ? next : prev));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [doc]);

  // Render strictly one page at a time; cancel any earlier render when page, zoom or width changes.
  useEffect(() => {
    if (!doc || stageWidth <= 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let live = true;
    let renderTask: RenderTask | null = null;
    const targetKey = `${pageNum}@${zoom}@${stageWidth}`;

    doc.getPage(pageNum)
      .then(async page => {
        if (!live) {
          page.cleanup();
          return;
        }
        const base = page.getViewport({ scale: 1 });
        const fitScale = Math.min(3, Math.max(0.25, stageWidth / Math.max(1, base.width)));
        const cssScale = fitScale * zoom;
        const viewport = page.getViewport({ scale: cssScale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const rawPixels = viewport.width * dpr * viewport.height * dpr;
        const capFactor = rawPixels > MAX_CANVAS_PIXELS ? Math.sqrt(MAX_CANVAS_PIXELS / rawPixels) : 1;
        const outputScale = dpr * capFactor;

        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;
        renderTask = page.render({
          canvas,
          viewport,
          transform,
          annotationMode: AnnotationMode.ENABLE,
        });
        await renderTask.promise;
        page.cleanup();
        if (live) setRenderedKey(targetKey);
      })
      .catch(err => {
        if (!live) return;
        const name = (err as { name?: string } | null)?.name;
        if (err instanceof RenderingCancelledException || name === 'RenderingCancelledException') return;
        setFailure(mapPdfError(err));
      });

    return () => {
      live = false;
      if (renderTask) renderTask.cancel();
    };
  }, [doc, pageNum, zoom, stageWidth]);

  if (failure) {
    return (
      <div className="rounded-lg border border-line bg-inset p-4 space-y-1.5" data-testid="preview-pdf-fallback">
        <p className="text-sm text-ink font-medium">{failure.title}</p>
        <p className="text-xs text-soft leading-relaxed">{failure.body}</p>
      </div>
    );
  }

  if (!doc) {
    return (
      <SkeletonRegion label="the preview" className="evf-preview-stage space-y-3">
        <SkBlock height={360} rounded="md" />
        <SkLine width="40%" size={11} />
      </SkeletonRegion>
    );
  }

  const expectedKey = `${pageNum}@${zoom}@${stageWidth}`;
  const isRendered = stageWidth > 0 && renderedKey === expectedKey;
  const goToPage = (next: number) => {
    setPageNum(next);
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  };

  return (
    <div className="evf-preview-stage evf-preview-pdf" data-testid="preview-pdf" data-page={pageNum} data-pages={numPages}
         data-zoom={Math.round(zoom * 100)} aria-busy={!isRendered}>
      <div className="evf-pdf-toolbar" role="toolbar" aria-label="PDF preview controls">
        <div className="evf-pdf-group">
          <button type="button" className="btn-mini evf-pdf-btn" data-testid="pdf-prev"
                  disabled={pageNum <= 1} onClick={() => goToPage(pageNum - 1)} aria-label="Previous page">
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
          <span className="evf-pdf-status mono" data-testid="pdf-page" aria-live="polite">
            Page {pageNum} of {numPages}
          </span>
          <button type="button" className="btn-mini evf-pdf-btn" data-testid="pdf-next"
                  disabled={pageNum >= numPages} onClick={() => goToPage(pageNum + 1)} aria-label="Next page">
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="evf-pdf-group">
          <button type="button" className="btn-mini evf-pdf-btn" data-testid="pdf-zoom-out"
                  disabled={zoomIdx <= 0} onClick={() => setZoomIdx(i => Math.max(0, i - 1))} aria-label="Zoom out">
            <ZoomOut size={14} aria-hidden="true" />
          </button>
          <span className="evf-pdf-status mono" data-testid="pdf-zoom-value">{Math.round(zoom * 100)}%</span>
          <button type="button" className="btn-mini evf-pdf-btn" data-testid="pdf-zoom-in"
                  disabled={zoomIdx >= ZOOM_STEPS.length - 1} onClick={() => setZoomIdx(i => Math.min(ZOOM_STEPS.length - 1, i + 1))}
                  aria-label="Zoom in">
            <ZoomIn size={14} aria-hidden="true" />
          </button>
          <button type="button" className="btn-mini evf-pdf-fit" data-testid="pdf-zoom-fit"
                  disabled={zoomIdx === DEFAULT_ZOOM_INDEX} onClick={() => setZoomIdx(DEFAULT_ZOOM_INDEX)}
                  aria-label="Fit page to width">
            FIT
          </button>
        </div>
      </div>

      <div ref={viewportRef} className="evf-pdf-viewport" data-testid="preview-pdf-viewport">
        <canvas
          ref={canvasRef}
          className="evf-pdf-canvas"
          data-testid="preview-pdf-canvas"
          data-page={pageNum}
          data-pages={numPages}
          data-rendered={isRendered ? 'true' : 'false'}
          role="img"
          aria-label={`PDF preview of ${fileName}, page ${pageNum} of ${numPages}`}
        />
      </div>
    </div>
  );
}

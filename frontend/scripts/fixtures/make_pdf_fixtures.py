"""Regenerates the PDF fixtures used by scripts/check-evidence-preview.mjs.

    python3 frontend/scripts/fixtures/make_pdf_fixtures.py

Needs reportlab and Pillow (with JPEG 2000 support). The output is committed, so the browser check itself needs only
Node. Cases pdf.js must handle under the production security policy:
  evidence-sample.pdf  three pages: a standard (not embedded) font, an embedded TrueType font, and vector shapes
  evidence-jpx.pdf     one page holding a JPEG 2000 image (decoded by pdf.js's JavaScript fallback, served same-origin)
"""
import io
import pathlib

from PIL import Image, ImageDraw
from reportlab.lib.colors import HexColor
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

HERE = pathlib.Path(__file__).resolve().parent
FONT = "/usr/share/fonts/liberation/LiberationSans-Regular.ttf"
ACCENT, INK, SOFT = HexColor("#C63A14"), HexColor("#12110D"), HexColor("#575244")


def sample() -> bytes:
    buf = io.BytesIO()
    pdfmetrics.registerFont(TTFont("Embedded", FONT))
    c = canvas.Canvas(buf, pagesize=(612, 792), invariant=1)
    c.setTitle("Evidence sample")
    # Page 1: a standard font (Helvetica is not embedded; the browser's system font stands in).
    c.setFillColor(ACCENT); c.rect(60, 690, 300, 24, fill=1, stroke=0)
    c.setFillColor(INK); c.setFont("Helvetica-Bold", 22); c.drawString(60, 650, "DPO appointment letter")
    c.setFont("Helvetica", 13)
    for i, line in enumerate(["Sample document for the preview check.", "Page one uses a standard font.",
                              "Nothing here is a real appointment."]):
        c.drawString(60, 610 - i * 22, line)
    c.showPage()
    # Page 2: an embedded TrueType font (loaded from the PDF's own bytes, never from the network).
    c.setFillColor(INK); c.setFont("Embedded", 22); c.drawString(60, 650, "Page two: embedded font")
    c.setFont("Embedded", 13); c.drawString(60, 610, "This text is drawn with a font stored inside the file.")
    c.showPage()
    # Page 3: vector shapes only.
    c.setStrokeColor(SOFT); c.setLineWidth(3)
    for i in range(8):
        c.line(60, 700 - i * 30, 552 - i * 20, 700 - i * 30)
    c.setFillColor(ACCENT); c.circle(306, 300, 90, fill=1, stroke=0)
    c.showPage()
    c.save()
    return buf.getvalue()


def jpx() -> bytes:
    img = Image.new("RGB", (360, 240), (248, 246, 240))
    d = ImageDraw.Draw(img)
    d.rectangle([30, 30, 250, 60], fill=(198, 58, 20))
    for i in range(6):
        d.rectangle([30, 90 + i * 22, 330 - i * 25, 98 + i * 22], fill=(87, 82, 68))
    j = io.BytesIO()
    img.save(j, "JPEG2000", irreversible=True, quality_mode="rates", quality_layers=[20])
    data = j.getvalue()
    w, h = img.size
    content = f"q 432 0 0 288 90 400 cm /Im0 Do Q".encode()
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream",
        b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /Filter /JPXDecode /Length %d >>\nstream\n" % (w, h, len(data))
        + data + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.5\n")
    offsets = []
    for i, o in enumerate(objs):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % (i + 1) + o + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    out += b"".join(b"%010d 00000 n \n" % o for o in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    return bytes(out)


if __name__ == "__main__":
    (HERE / "evidence-sample.pdf").write_bytes(sample())
    (HERE / "evidence-jpx.pdf").write_bytes(jpx())
    for name in ("evidence-sample.pdf", "evidence-jpx.pdf"):
        print(name, (HERE / name).stat().st_size)

"""Generate deterministic, copyright-free test data, one scanned page at a time."""
from pathlib import Path
import argparse
import hashlib
import io
import json
import shutil
import subprocess
import tempfile

import numpy as np
from PIL import Image
import pypdfium2 as pdfium
from reportlab import rl_config
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.utils import ImageReader

rl_config.useA85 = False
ROOT = Path("tmp/pdfs/m0")
DPI = 240
LETTER = (612, 792)
PHRASE = "Please review the delivery record before signing"
ROWS = ["Archive boxes", "Paper rolls", "Desk lamps", "Blue folders", "Storage trays"]


def draw(c, n):
    c.setFillColorRGB(.08, .24, .33)
    c.rect(42, 700, 528, 46, fill=1, stroke=0)
    c.setFillColorRGB(1, 1, 1)
    c.setFont("Helvetica-Bold", 18)
    c.drawString(57, 716, "FolioKite   /   Receiving log")
    c.setFont("Helvetica", 12)
    c.drawRightString(552, 718, f"Record {n:04}")
    c.setFillColorRGB(.07, .13, .17)
    c.setFont("Helvetica-Bold", 23)
    c.drawString(42, 650, "Warehouse inventory")
    c.setFont("Helvetica", 13)
    c.drawString(42, 615, PHRASE + ".")
    for i, row in enumerate(["Item description"] + ROWS):
        y = 560 - 42*i
        c.setFont("Helvetica-Bold" if i == 0 else "Helvetica", 12)
        c.drawString(48, y, row)
        c.drawRightString(400, y, str(20 + n + i) if i else "Expected")
        c.drawRightString(560, y, str(20 + n + i) if i else "Received")
        c.setStrokeColorRGB(.6, .65, .68)
        c.setLineWidth(.6)
        c.line(42, y-13, 570, y-13)
    for i, size in enumerate([11, 9, 7]):
        c.setFont("Helvetica", size)
        c.drawString(42, 275 - 24*i, f"Verification code {n:04}   /   Keep a copy of this record for your files.")
    c.setFont("Helvetica", 11)
    c.drawString(42, 122, "Received by")
    c.line(128, 120, 346, 120)
    c.drawString(375, 122, "Date")
    c.line(412, 120, 570, 120)
    c.setFont("Helvetica", 9)
    c.drawString(42, 48, "FolioKite   /   Synthetic test document")
    c.drawRightString(570, 48, f"Page {n}")
    c.showPage()


def digital(out, pages):
    c = Canvas(out, pagesize=LETTER, invariant=1, pageCompression=0)
    for n in range(1, pages + 1):
        draw(c, n)
    c.save()


def scan(n):
    buf = io.BytesIO()
    digital_page = Canvas(buf, pagesize=LETTER, invariant=1)
    draw(digital_page, n)
    digital_page.save()
    with pdfium.PdfDocument(buf.getvalue()) as pdf:
        bitmap = pdf[0].render(scale=DPI/72, grayscale=True)
        gray = np.asarray(bitmap.to_pil()).astype(np.int16)
    # Independent paper texture prevents artificial savings through page deduplication.
    noise = np.random.default_rng(n).integers(-14, 8, size=gray.shape, dtype=np.int16)
    return Image.fromarray((gray + noise).clip(0, 255).astype(np.uint8))


def scans(out, count, jpeg):
    with tempfile.TemporaryDirectory(dir=ROOT) as folder:
        paths = []
        for n in range(1, count+1):
            page = Path(folder) / f"{n}.pdf"
            c = Canvas(str(page), pagesize=LETTER, invariant=1)
            img = scan(n)
            if jpeg:
                buf = io.BytesIO()
                img.save(buf, "JPEG", quality=99)
                img = buf
            c.drawImage(ImageReader(img), 0, 0, *LETTER)
            c.save()
            paths.append(str(page))
        subprocess.run(["qpdf", "--deterministic-id", "--empty", "--pages",
                        *paths, "--", str(out)], check=True)


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def generate(large):
    ROOT.mkdir(parents=True, exist_ok=True)
    spec = {"text": (100, "vector"), "scan": (3, "flate"), "jpeg": (16, "jpeg")}
    if large:
        spec["large"] = (320, "jpeg")
    if shutil.disk_usage(ROOT).free < (6 if large else 1) * 1024**3:
        raise RuntimeError("Insufficient scratch space for fixtures and candidates")
    for name, (pages, kind) in spec.items():
        path = ROOT / f"{name}.pdf"
        if kind == "vector":
            digital(str(path), pages)
        else:
            scans(path, pages, kind == "jpeg")
        info = dict(pages=pages, points=LETTER, encoding=kind, bytes=path.stat().st_size,
                    sha256=sha(path), first_record=1, last_record=pages, phrase=PHRASE)
        path.with_suffix(".json").write_text(json.dumps(info, indent=2) + "\n")
        print(name, info, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--large", action="store_true")
    generate(parser.parse_args().large)

"""Measure OCR independently with Poppler and PDFium. Run from the repository root."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import xml.etree.ElementTree as ET

import pypdfium2 as pdfium

sys.path.insert(0, "tests/m0")
from fixtures import ROOT, digital, sha

OUT = Path("tmp/m4")
REF = OUT / "reference.pdf"


def image_digest(page):
    images = list(page.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE]))
    assert len(images) == 1
    return hashlib.sha256(images[0].get_data(decode_simple=False)).digest()


def text(path):
    raw = subprocess.check_output(["pdftotext", "-raw", str(path), "-"])
    return [s.split() for s in raw.decode().split("\f") if s.strip()]


def positions(path):
    data = subprocess.check_output(["pdftotext", "-bbox", str(path), "-"])
    return [{w.text: (float(w.attrib["xMin"]), float(w.attrib["yMin"]))
             for w in p.findall("./{*}word")} for p in ET.fromstring(data).findall(".//{*}page")]


def distance(a, b):
    # Levenshtein edits on whitespace-delimited tokens, retaining case and punctuation.
    row = list(range(len(b)+1))
    for i, x in enumerate(a, 1):
        next_row = [i]
        for j, y in enumerate(b, 1):
            next_row.append(min(row[j]+1, next_row[-1]+1, row[j-1]+(x != y)))
        row = next_row
    return row[-1]


def verify(name):
    src, dest = ROOT / (name+".pdf"), OUT / (name+".pdf")
    assert sha(src) == json.loads(src.with_suffix(".json").read_text())["sha256"]
    with pdfium.PdfDocument(src) as original, pdfium.PdfDocument(dest) as result:
        count = len(original)
        assert count == len(result)
        for i in range(count):
            a, b = original[i], result[i]
            assert a.get_size() == b.get_size() and a.get_rotation() == b.get_rotation()
            assert image_digest(a) == image_digest(b), i
            if i in (0, count//2, count-1):
                assert a.render(scale=240/72).to_pil().tobytes() == b.render(scale=240/72).to_pil().tobytes()
            a.close()
            b.close()
    digital(str(REF), count)
    expected, actual = text(REF), text(dest)
    assert len(expected) == len(actual) == count
    errors = sum(distance(a, b) for a, b in zip(expected, actual))
    total = sum(map(len, expected))
    anchors = ["Warehouse", "Please", "Archive", "Page"]
    offsets = []
    for a, b in zip(positions(REF), positions(dest), strict=True):
        for word in anchors:
            offsets.extend(abs(x-y) for x, y in zip(a[word], b[word]))
    print(name, count, "images identical, sampled pixels identical,",
          errors, "edits /", total, "words, WER", round(100*errors/total, 2),
          "%, max anchor offset", round(max(offsets), 2), "pt")
    assert errors / total < .02 and max(offsets) < 3


if __name__ == "__main__":
    for name in sys.argv[1:] or ["scan", "jpeg"]:
        verify(name)

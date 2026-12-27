"""Reopen the probes, compare text, measure sampled readability, then rank outputs."""
import argparse
from difflib import SequenceMatcher
import io
import json
import re
import os
import time
import xml.etree.ElementTree as ET
import subprocess

import numpy as np
import pypdfium2 as pdfium

from bench import BIN
from fixtures import ROOT, PHRASE, sha


def require(condition, why):
    if not condition:
        raise ValueError(why)


def extract(path):
    data = subprocess.check_output(["pdftotext", "-layout", path, "-"]).decode()
    return [" ".join(s.split()) for s in data.split("\f") if s.strip()]


def render(pdf, index):
    page = pdf[index]
    bitmap = page.render(scale=240/72, grayscale=True)
    pixels = bitmap.to_pil().copy()
    bitmap.close()
    page.close()
    return pixels


def read_print(image):
    buf = io.BytesIO()
    image.save(buf, format="PPM")
    return subprocess.check_output(
        ["tesseract", "stdin", "stdout", "-l", "eng", "--dpi", "240"],
        input=buf.getvalue()).decode()


def similarity(reference, actual):
    def normalized(s):
        return re.sub(r"\s+", "", s.lower())
    return SequenceMatcher(None, normalized(reference), normalized(actual),
                           autojunk=False).ratio()


def anchor_positions(path):
    data = subprocess.check_output(["pdftotext", "-f", "1", "-l", "3", "-bbox", path, "-"])
    for page in ET.fromstring(data).findall(".//{*}page"):
        for word in page.findall(".//{*}word"):
            if word.text in {"Warehouse", "Please", "Archive", "Page"}:
                yield [float(word.get(key)) for key in ("xMin", "yMin")]


def verify(name, meta, reference, trial):
    profile = trial["profile"]
    path = ROOT / f"{name}-{profile}.pdf"
    require(path.stat().st_size == trial["bytes"], "measurement mismatch")
    subprocess.run(["qpdf", "--check", path], stdout=subprocess.DEVNULL, check=True)
    pages = meta["pages"]
    text = extract(path)
    if name == "text":
        require(text == reference, f"selectable text changed in {path}")
    if profile in ("ocr", "searchable"):
        require(len(text) == pages, "missing searchable pages")
        expected = list(anchor_positions(ROOT / "text.pdf"))
        positions = list(anchor_positions(path))
        require(len(expected) == len(positions) == 12, "OCR anchors missing")
        offset = np.max(np.abs(np.subtract(expected, positions)))
        require(offset <= 6, "misaligned text layer")
        trial["max_anchor_offset_points"] = round(float(offset), 3)
        scores = []
        for n, actual in enumerate(text, 1):
            require(PHRASE in actual and f"Record {n:04}" in actual, "OCR search failed")
            scores.append(similarity(reference[n-1], actual))
        trial["overlay_min_similarity"] = round(min(scores), 4)
    samples = sorted({0, pages // 2, pages - 1})
    scores = []
    base = "scan-balanced" if profile == "searchable" else name
    with pdfium.PdfDocument(ROOT / f"{base}.pdf") as src, pdfium.PdfDocument(path) as result:
        require(len(result) == len(src) == pages, f"wrong page count in {path}")
        for i in range(pages):
            require(np.allclose(result.get_page_size(i), meta["points"], atol=.01),
                    f"dimensions changed on page {i+1}")
        for i in samples:
            image = render(result, i)
            if profile in ("lossless", "ocr", "searchable"):
                require(np.array_equal(render(src, i), image), f"pixel mismatch in {path}")
            if name != "text":
                actual = read_print(image)
                scores.append(similarity(reference[i], actual))
    trial["sample_pages"] = [i+1 for i in samples]
    if scores:
        trial["min_similarity"] = round(min(scores), 4)
    # A fixture-specific sanity check. Not a general quality or OCR guarantee.
    trial["validated"] = not scores or min(scores) >= .95
    print(name, profile, trial.get("min_similarity"), trial["validated"], flush=True)


def validate(name, reference):
    meta = json.loads((ROOT / f"{name}.json").read_text())
    require(sha(ROOT / f"{name}.pdf") == meta["sha256"], "source hash mismatch")
    trials = json.loads((ROOT / f"{name}-runs.json").read_text())
    for trial in trials:
        verify(name, meta, reference, trial)
    compression = [t for t in trials if t["profile"] not in ("ocr", "searchable")]
    result = json.loads(subprocess.check_output(
        [BIN, "suggest", str(meta["bytes"])], input=json.dumps(compression).encode()))
    record = dict(source=meta, runs=trials, recommended=result["recommended"])
    if name in ("jpeg", "large"):
        start = time.perf_counter()
        sizes = dict(json.loads(subprocess.check_output([BIN, "forecast", name])))
        record["forecast_seconds"] = round(time.perf_counter() - start, 3)
        for t in trials:
            if t["profile"] in sizes:
                t["estimated_bytes"] = sizes[t["profile"]]
    return record


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--large", action="store_true")
    args = parser.parse_args()
    os.environ["XDG_CACHE_HOME"] = str((ROOT / "cache").resolve())
    names = ["text", "scan", "jpeg"] + (["large"] if args.large else [])
    references = extract(ROOT / "text.pdf")
    require(len(references) == 100 and all(
        PHRASE in page and f"Record {n:04}" in page
        for n, page in enumerate(references, 1)), "unexpected reference text")
    if args.large:
        from fixtures import digital
        extra = ROOT / "reference.pdf"
        digital(str(extra), 320)
        references = extract(extra)
    report = {name: validate(name, references[:100] if name == "text" else references)
              for name in names}
    (ROOT / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    require(all(t["validated"] for doc in report.values() for t in doc["runs"]),
            "one or more outputs failed readability checks")

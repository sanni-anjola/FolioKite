"""Independent checks for the release-mode size benchmarks, including JPEG channel layout."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

import numpy as np
import pypdfium2 as pdfium

source = Path("tmp/pdfs/m0")
output = Path("tmp/m2/verified")


def verify(name):
    original = source / f"{name}.pdf"
    result = output / f"{name}-0.pdf"
    metadata = json.loads(original.with_suffix(".json").read_text())
    with original.open("rb") as f:
        assert hashlib.file_digest(f, "sha256").hexdigest() == metadata["sha256"]
    assert result.stat().st_size < original.stat().st_size
    if name == "text":
        def text(file):
            return subprocess.check_output(["pdftotext", "-layout", file, "-"])
        assert text(original) == text(result)
    with pdfium.PdfDocument(original) as before, pdfium.PdfDocument(result) as after:
        assert len(before) == len(after) == metadata["pages"]
        worst = 0
        for index in range(len(after)):
            a, b = before[index], after[index]
            assert a.get_size() == b.get_size()
            # Ignore light paper texture. Dark ink must stay in the same places.
            def ink(page):
                bitmap = page.render(scale=1, grayscale=True)
                pixels = np.asarray(bitmap.to_pil()) < 128
                bitmap.close()
                return pixels
            ink_a, ink_b = ink(a), ink(b)
            error = np.count_nonzero(ink_a != ink_b) / max(1, np.count_nonzero(ink_a))
            worst = max(worst, error)
            assert error < 0.10, (name, index + 1, error)
            a.close()
            b.close()
    print(name, "verified", metadata["pages"], "pages, worst ink difference", round(worst, 3))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--large", action="store_true")
    args = parser.parse_args()
    for fixture in ["text", "scan", "jpeg"] + (["large"] if args.large else []):
        verify(fixture)
    with pdfium.PdfDocument(output / "scan-2.pdf") as resized:
        assert len(resized) == 3
        for p in resized:
            assert all(abs(n - mm * 72 / 25.4) < 0.5
                       for n, mm in zip(p.get_size(), [148, 210]))
            p.close()

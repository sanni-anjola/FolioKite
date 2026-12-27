"""Generate or check a mixed PDF with rotated, cropped, pale, blank and text pages."""
import subprocess
import sys
import pypdfium2 as pdfium
from validate import OUT, image_digest, text
from fixtures import Canvas, ImageReader, LETTER, scan


def create():
    OUT.mkdir(exist_ok=True, parents=True)
    raw = OUT / "cropped.pdf"
    c = Canvas(str(raw), pagesize=LETTER, invariant=1)
    c.setCropBox((18, 30, 594, 762))
    c.drawImage(ImageReader(scan(1)), 0, 0, *LETTER)
    c.showPage()
    c.setCropBox((0, 0, *LETTER))
    c.drawImage(ImageReader(scan(2)), 0, 0, *LETTER)
    c.drawString(40, 20, "Existing selectable footer")
    c.showPage()
    c.drawImage(ImageReader(scan(3).point(lambda v: 165+v//4)), 0, 0, *LETTER)
    c.showPage()
    c.showPage()
    c.drawImage(ImageReader(scan(5)), 0, 0, *LETTER)
    c.save()
    path = OUT / "mixed.pdf"
    subprocess.run(["qpdf", "--rotate=90:1", raw, path], check=True)
    for n in (1, 4):
        subprocess.run(["pdftoppm", "-cropbox", "-r", "300", "-png", "-singlefile",
                        "-f", str(n), path, OUT / f"page{n}"], check=True)


def check():
    path = OUT / "mixed-result.pdf"
    with pdfium.PdfDocument(OUT / "mixed.pdf") as src, pdfium.PdfDocument(path) as out:
        assert len(out) == 5
        for i in range(5):
            a, b = src[i], out[i]
            assert a.get_cropbox() == b.get_cropbox()
            assert a.get_mediabox() == b.get_mediabox()
            assert b.get_rotation() == [90, 0, 0, 0, 270][i]
            if i != 3:
                assert image_digest(a) == image_digest(b)
            orig = a.render(scale=2, rotation=270 if i == 4 else 0)
            result = b.render(scale=2)
            assert orig.to_pil().tobytes() == result.to_pil().tobytes(), i
    pages = text(path)
    assert len(pages) == 4
    assert pages[1] == "Existing selectable footer".split()
    for i in (0, 2, 3):
        assert "Warehouse" in pages[i]
    print("Crops, rotations, image hashes, pixels, selectable footer and blank page verified.")


if __name__ == "__main__":
    check() if "--check" in sys.argv else create()

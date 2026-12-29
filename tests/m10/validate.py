"""Check annotation rendering and optional flattening in an independent reader."""
import ctypes
import sys
import pypdfium2 as pdf
import pypdfium2.raw as lib
from PIL import ImageChops


def annotations(page):
    result = []
    for i in range(lib.FPDFPage_GetAnnotCount(page)):
        item = lib.FPDFPage_GetAnnot(page, i)
        try:
            n = lib.FPDFAnnot_GetStringValue(item, b"Contents", None, 0)
            data = (ctypes.c_ushort * (n // 2))()
            lib.FPDFAnnot_GetStringValue(item, b"Contents", data, n)
            text = bytes(data).decode("utf-16-le").rstrip("\0")
            result.append((lib.FPDFAnnot_GetSubtype(item), text))
        finally:
            lib.FPDFPage_CloseAnnot(item)
    return result



original, saved, flat = (pdf.PdfDocument(file) for file in sys.argv[1:])
assert annotations(saved[0]) == [
    (lib.FPDF_ANNOT_HIGHLIGHT, "Please check"),
    (lib.FPDF_ANNOT_TEXT, "Zoë ✓"),
]
assert annotations(saved[1]) == [
    (lib.FPDF_ANNOT_UNDERLINE, ""),
    (lib.FPDF_ANNOT_STRIKEOUT, ""),
    (lib.FPDF_ANNOT_INK, ""),
]
boxes = [
    [(42, 233, 95, 18), (42, 259, 70, 18), (250, 230, 18, 18)],
    [(40, 390, 95, 18), (40, 420, 95, 18), (39, 459, 103, 44)],
]
for i in range(2):
    a, b, c = original[i], saved[i], flat[i]
    if i == 1:
        for page in [a, b, c]:
            assert "Existing searchable OCR layer" in page.get_textpage().get_text_range()
    for scale in [1, 2.5]:
        def render(page, show):
            return page.render(scale=scale, draw_annots=show).to_pil()
        before = render(a, False)
        assert not ImageChops.difference(before, render(b, False)).getbbox()
        for page in [b, c]:
            diff = ImageChops.difference(before, render(page, page is b))
            for j, (x, y, w, h) in enumerate(boxes[i]):
                rect = tuple(round(s*scale) for s in (x-2, y-2, x+w+2, y+h+2))
                expected = not (page is c and i == 0 and j == 2)
                assert bool(diff.crop(rect).getbbox()) == expected, (i, rect, diff.getbbox())
                diff.paste(0, rect)
            assert not diff.getbbox(), (i, diff.getbbox())
print("Verified review artwork, hidden annotations, flat copy, untouched pixels and OCR in PDFium")

"""Verify actual mark positions and preservation of scanned and OCR content."""
from pathlib import Path
import sys
import pypdfium2 as pdf
from PIL import ImageChops

original, saved = (pdf.PdfDocument(Path(file)) for file in sys.argv[1:])
boxes = [
    [(40, 233, 79, 18), (38, 386, 17, 17), (40, 466, 112, 44)],
    [(42, 470, 120, 45), (38, 386, 17, 17)],
]
for i in range(2):
    a, b = original[i], saved[i]
    text = b.get_textpage().get_text_range()
    assert ("Zoë River" if i == 0 else "Existing searchable OCR layer") in text, text
    assert a.get_size() == b.get_size() == (540, 680)
    for scale in [1, 2.5]:
        before, after = [p.render(scale=scale).to_pil() for p in (a, b)]
        diff = ImageChops.difference(before, after)
        for x, y, w, h in boxes[i]:
            rect = tuple(round(s*scale) for s in (x-1, y-1, x+w+1, y+h+1))
            assert diff.crop(rect).getbbox(), (i, rect, diff.getbbox())
            diff.paste(0, rect)
        assert not diff.getbbox(), (i, diff.getbbox())
print("Verified visual positions, source pixels and text in PDFium")

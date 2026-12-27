"""Verify every placed scan against its original stream with a separate PDF reader."""
import hashlib
from pathlib import Path
import pypdfium2 as pdfium
import json

root = Path("tmp/pdfs/m0")
with (root/"large.pdf").open("rb") as file:
    assert hashlib.file_digest(file,"sha256").hexdigest()==json.loads((root/"large.json").read_text())["sha256"]

def image_digest(page):
    images = list(page.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE]))
    assert len(images)==1
    return hashlib.sha256(images[0].get_data(decode_simple=False)).digest()

with pdfium.PdfDocument(root/"large.pdf") as src, pdfium.PdfDocument("tmp/m3/ordered.pdf") as out:
    assert len(out)==322
    order = list(reversed(range(320)))
    order.insert(160,None)
    order.append(319)
    for position, source in enumerate(order):
        page = out[position]
        if source is None:
            assert page.get_rotation()==90
            assert 'Alpine' in page.get_textpage().get_text_range()
        else:
            assert page.get_rotation()==(180 if position==321 else 0)
            original=src[source]
            assert image_digest(page)==image_digest(original), position
            original.close()
        page.close()
print("Verified 322 placements, all rotations, unchanged JPEG streams and source hash.")

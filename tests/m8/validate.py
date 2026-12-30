"""Independently render both interactive forms and check the changed areas."""
import json
import sys
from pathlib import Path

import pypdfium2 as pdf
from PIL import ImageChops

source, result = map(Path, sys.argv[1:])
widgets = json.loads(source.with_suffix(".json").read_text(encoding="utf-8"))
original = pdf.PdfDocument(source)
saved = pdf.PdfDocument(result)
assert len(original) == len(saved) == 2
original.init_forms()
saved.init_forms()
for index in range(len(original)):
    before = original[index].render(scale=2).to_pil()
    after = saved[index].render(scale=2).to_pil()
    assert before.size == after.size
    diff = ImageChops.difference(before, after)
    for field in widgets:
        if field["page"] != index + 1 or field["readOnly"]:
            continue
        x, y, right, top = field["rect"]
        h = before.height
        box = (int(2*x), int(h-2*top), int(2*right), int(h-2*y))
        # The unselected Annual button should stay unchanged.
        if field["kind"] == "radio" and field["export"] == "/0":
            continue
        assert diff.crop(box).getbbox(), (field["name"], "missing appearance")
        diff.paste(0, box)
    assert diff.getbbox() is None, ("changed outside the fields", index + 1)
print("PDFium verified both pages and all edited appearances")

use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::fmt::Write as _;

/// All pages share a single invisible, Unicode-mapped font. Tesseract's
/// glyphless TrueType font has one blank glyph with an advance of 500.
pub(super) fn font(patch: &mut Value, id: u64, path: &Path) -> Result<String> {
    let reference = |offset: u64| format!("{} 0 R", id + offset);
    let insert = |patch: &mut Value, n, v| patch[format!("obj:{}", reference(n))] = v;
    insert(
        patch,
        0,
        json!({"value":{"/Type":"/Font","/Subtype":"/Type0","/BaseFont":"/GlyphLessFont",
        "/Encoding":"/Identity-H","/DescendantFonts":[reference(1)],"/ToUnicode":reference(2)}}),
    );
    insert(
        patch,
        1,
        json!({"value":{"/Type":"/Font","/Subtype":"/CIDFontType2","/BaseFont":"/GlyphLessFont",
        "/CIDSystemInfo":{"/Registry":"u:Adobe","/Ordering":"u:Identity","/Supplement":0},
        "/DW":500,"/FontDescriptor":reference(3),"/CIDToGIDMap":reference(4)}}),
    );
    let mut cmap = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /FolioKite-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    for start in (0..256).step_by(64) {
        cmap.push_str("64 beginbfrange\n");
        for i in start..start + 64 {
            writeln!(cmap, "<{i:02X}00> <{i:02X}FF> <{i:02X}00>").unwrap();
        }
        cmap.push_str("endbfrange\n");
    }
    cmap.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    insert(
        patch,
        2,
        json!({"stream":{"dict":{},"data":STANDARD.encode(cmap)}}),
    );
    insert(
        patch,
        3,
        json!({"value":{"/Type":"/FontDescriptor","/FontName":"/GlyphLessFont",
        "/Ascent":1000,"/Descent":-1,"/CapHeight":1000,"/Flags":5,"/FontBBox":[0,0,500,1000],
        "/StemV":80,"/ItalicAngle":0,"/FontFile2":reference(5)}}),
    );
    insert(
        patch,
        4,
        json!({"stream":{"dict":{},"data":STANDARD.encode([0,1u8].repeat(65536))}}),
    );
    let bytes = fs::read(path).map_err(|_| MISSING)?;
    insert(
        patch,
        5,
        json!({"stream":{"dict":{"/Length1":bytes.len()},"data":STANDARD.encode(bytes)}}),
    );
    Ok(reference(0))
}

impl Geometry {
    // OCR boxes are normalized, top-left origin. PDF user space starts
    // bottom-left, before the page rotation and at the visible crop origin.
    fn point(&self, mut u: f64, mut v: f64, extra: u8) -> (f64, f64) {
        for _ in 0..(self.turns + extra) % 4 {
            (u, v) = (1. - v, u);
        }
        (self.x + u * self.w, self.y + v * self.h)
    }
    fn stream(&self, reading: &Reading, name: &str) -> String {
        let mut content = format!("q\nBT\n{name} 1 Tf\n3 Tr\n");
        for line in reading.words.chunk_by(|a, b| a.line == b.line) {
            let mut bottoms: Vec<_> = line.iter().map(|w| w.y + w.height).collect();
            bottoms.sort_by(f64::total_cmp);
            let median = bottoms[bottoms.len() / 2];
            for (i, w) in line.iter().enumerate() {
                let bottom = if (w.y + w.height - median).abs() < w.height * 0.32 {
                    median
                } else {
                    w.y + w.height
                };
                let (x, y) = self.point(w.x, 1. - bottom, reading.extra);
                let advance = w.width * 2. / w.text.encode_utf16().count() as f64;
                let (a, b) = self.point(w.x + advance, 1. - bottom, reading.extra);
                let (c, d) = self.point(w.x, 1. - w.y, reading.extra);
                write!(
                    content,
                    "{:.8} {:.8} {:.8} {:.8} {x:.8} {y:.8} Tm\n<",
                    a - x,
                    b - y,
                    c - x,
                    d - y
                )
                .unwrap();
                for code in w.text.encode_utf16() {
                    write!(content, "{code:04X}").unwrap();
                }
                if i + 1 < line.len() {
                    content.push_str("0020")
                }
                content.push_str("> Tj\n");
            }
        }
        content.push_str("ET\nQ\n");
        content
    }
}

impl Job {
    pub(super) fn overlay(&mut self, n: u32, g: &Geometry, reading: &Reading) -> Result<()> {
        let meta = &self.recognizer.meta;
        let page = &meta["pages"][n as usize - 1];
        let key = format!("obj:{}", page["object"].as_str().ok_or(INVALID)?);
        let mut dict = meta["qpdf"][1][&key]["value"].clone();
        let mut resources = inherited(meta, &dict, "/Resources")?.clone();
        if resources.is_null() {
            resources = json!({})
        }
        if !resources.is_object() {
            return Err(INVALID.into());
        }
        let mut fonts = resolve(meta, &resources["/Font"]).clone();
        if fonts.is_null() {
            fonts = json!({})
        }
        if !fonts.is_object() {
            return Err(INVALID.into());
        }
        let mut name = String::from("/FKText");
        while fonts.get(&name).is_some() {
            name.push('X')
        }
        fonts[&name] = json!(self.font);
        resources["/Font"] = fonts;
        dict["/Resources"] = resources;
        let file = self.scratch.path().join(format!("{n}.txt"));
        fs::write(&file, g.stream(reading, &name)).map_err(|_| WRITE_ERROR)?;
        self.next += 1;
        let reference = format!("{} 0 R", self.next);
        self.patch[format!("obj:{reference}")] =
            json!({"stream":{"dict":{},"datafile":file.to_str().ok_or(WRITE_ERROR)?}});
        // Prefix with an isolated text stream, before any source transforms.
        let mut contents = vec![Value::String(reference)];
        contents.extend(page["contents"].as_array().ok_or(INVALID)?.iter().cloned());
        dict["/Contents"] = Value::Array(contents);
        self.patch[key] = json!({"value":dict});
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inherited_crop_with_rotation_and_page_units() {
        let meta = json!({"qpdf":[{},{"obj:1 0 R":{"value":{"/Parent":"2 0 R","/UserUnit":2}},"obj:2 0 R":{"value":{"/MediaBox":[-10,0,500,700],"/CropBox":[40,-5,440,600],"/Rotate":-90}}}]});
        let p = json!({"object":"1 0 R"});
        let g = Geometry::new(&meta, &p, 0).unwrap();
        assert_eq!(g.unit, 2.);
        assert_eq!(g.point(0., 0., 0), (40., 600.));
        assert_eq!(g.point(0., 0., 1), (40., 0.));
        assert_eq!(g.point(0., 0., 2), (440., 0.));
        assert_eq!(g.point(0., 0., 3), (440., 600.));
        assert_eq!(Geometry::new(&meta, &p, 1).unwrap().turns, 0);
    }
}

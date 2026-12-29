//! Vector widget appearances with one shared embedded font. Never paint a page bitmap.
use super::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use ttf_parser::Face;

const FONT: &[u8] = include_bytes!("forms/LiberationSans-Regular.ttf");
const FONT_ERROR: &str = "The form font can’t display this text. Try different characters.";

pub(super) struct Writer {
    pub objects: Value,
    next: u64,
    face: Face<'static>,
    glyphs: BTreeMap<u16, char>,
    common: BTreeMap<Vec<u8>, String>,
    pub font: String,
    pub remaining: usize,
}

impl Writer {
    pub fn new(last: u64) -> Result<Self> {
        Ok(Self {
            objects: json!({}),
            next: last + 1,
            face: Face::parse(FONT, 0).map_err(|_| FONT_ERROR)?,
            glyphs: BTreeMap::new(),
            common: BTreeMap::new(),
            font: format!("{} 0 R", last + 1),
            remaining: 16 << 20,
        })
    }
    pub fn add(&mut self, entry: Value) -> String {
        self.next += 1;
        let r = format!("{} 0 R", self.next);
        self.objects[format!("obj:{r}")] = entry;
        r
    }
    pub fn stream(&mut self, dict: Value, data: &[u8]) -> String {
        self.add(json!({"stream":{"dict":dict,"data":STANDARD.encode(data)}}))
    }
    /// Page content that many pages need in the same words.
    pub fn shared(&mut self, data: &str) -> String {
        if let Some(r) = self.common.get(data.as_bytes()) {
            return r.clone();
        }
        let r = self.stream(json!({}), data.as_bytes());
        self.common.insert(data.into(), r.clone());
        r
    }
    fn advance(&self, id: u16) -> u32 {
        u32::from(
            self.face
                .glyph_hor_advance(ttf_parser::GlyphId(id))
                .unwrap_or(0),
        ) * 1000
            / u32::from(self.face.units_per_em())
    }
    pub fn finish(mut self) -> Value {
        if !self.glyphs.is_empty() {
            let file = self.stream(json!({"/Length1":FONT.len()}), FONT);
            let descriptor=self.add(json!({"value":{"/Type":"/FontDescriptor","/FontName":"/LiberationSans",
                "/Flags":32,"/FontBBox":[-544,-303,1301,980],"/ItalicAngle":0,"/Ascent":905,"/Descent":-212,
                "/CapHeight":688,"/StemV":80,"/FontFile2":file}}));
            let mut widths = Vec::new();
            let mut cmap = String::from(
                "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /FolioUnicode def /CMapType 2 def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n",
            );
            let glyphs: Vec<_> = self.glyphs.iter().collect();
            for batch in glyphs.chunks(100) {
                writeln!(cmap, "{} beginbfchar", batch.len()).unwrap();
                for &(id, ch) in batch {
                    widths.push(json!(id));
                    widths.push(json!([self.advance(*id)]));
                    write!(cmap, "<{id:04X}> <").unwrap();
                    for c in ch.encode_utf16(&mut [0; 2]) {
                        write!(cmap, "{c:04X}").unwrap();
                    }
                    cmap.push_str(">\n");
                }
                cmap.push_str("endbfchar\n");
            }
            cmap.push_str("endcmap CMapName currentdict /CMap defineresource pop end end\n");
            let unicode = self.stream(json!({}), cmap.as_bytes());
            let cid=self.add(json!({"value":{"/Type":"/Font","/Subtype":"/CIDFontType2","/BaseFont":"/LiberationSans",
                "/CIDSystemInfo":{"/Registry":"u:Adobe","/Ordering":"u:Identity","/Supplement":0},
                "/CIDToGIDMap":"/Identity","/W":widths,"/FontDescriptor":descriptor}}));
            self.objects[format!("obj:{}", self.font)] = json!({"value":{"/Type":"/Font","/Subtype":"/Type0",
                "/BaseFont":"/LiberationSans","/Encoding":"/Identity-H","/ToUnicode":unicode,"/DescendantFonts":[cid]}});
        }
        json!({"qpdf":[{"jsonversion":2},self.objects]})
    }

    /// Break after spaces and hyphens like the on-screen field. Only a word
    /// wider than the whole field is split between characters.
    pub fn lines(&mut self, text: &str, wrap: f64) -> Result<Vec<(String, f64)>> {
        let mut lines = vec![];
        for line in text.split('\n') {
            let mut hex = String::new();
            let mut width = 0.;
            // The last place to break: the text kept, its width without
            // trailing spaces, and where the next line starts.
            let mut stop: Option<(usize, f64, usize, f64)> = None;
            let mut chars = line.chars().peekable();
            let mut previous = ' ';
            while let Some(ch) = chars.next() {
                let id = self
                    .face
                    .glyph_index(ch)
                    .filter(|id| id.0 != 0)
                    .ok_or(FONT_ERROR)?
                    .0;
                self.glyphs.insert(id, ch);
                let advance = self.advance(id) as f64 / 1000.;
                // Spaces at the end of a line hang past the edge.
                while ch != ' ' && width > 0. && width + advance > wrap {
                    if let Some((end, w, next, used)) = stop.take() {
                        lines.push((hex[..end].to_owned(), w));
                        hex.drain(..next);
                        width -= used;
                    } else {
                        lines.push((std::mem::take(&mut hex), width));
                        width = 0.;
                    }
                }
                let before = (hex.len(), width);
                width += advance;
                write!(hex, "{id:04X}").unwrap();
                if ch == ' ' {
                    let (end, w) = match stop {
                        Some((end, w, ..)) if previous == ' ' => (end, w),
                        _ => before,
                    };
                    stop = Some((end, w, hex.len(), width));
                } else if ch == '-'
                    && previous.is_alphanumeric()
                    && chars.peek().is_some_and(|c| c.is_alphabetic())
                {
                    stop = Some((hex.len(), width, hex.len(), width));
                }
                previous = ch;
            }
            if width > wrap
                && let Some((end, w, ..)) = stop
            {
                hex.truncate(end);
                width = w;
            }
            lines.push((hex, width));
        }
        Ok(lines)
    }
}

#[test]
fn wraps_between_words() {
    let mut writer = Writer::new(1).unwrap();
    let mut wrap = |text: &str, width: f64| -> Vec<String> {
        let lines = writer.lines(text, width).unwrap();
        assert!(lines.iter().all(|(_, n)| *n <= width), "{text}");
        lines
            .iter()
            .map(|(hex, _)| {
                (0..hex.len())
                    .step_by(4)
                    .map(|i| writer.glyphs[&u16::from_str_radix(&hex[i..i + 4], 16).unwrap()])
                    .collect()
            })
            .collect()
    };
    assert_eq!(
        wrap("previous employer before", 6.),
        ["previous", "employer", "before"]
    );
    assert_eq!(wrap("one  two   ", 2.), ["one", "two"]);
    assert_eq!(wrap("a well-known fact", 4.), ["a well-", "known", "fact"]);
    assert_eq!(wrap("a\n\nb", 4.), ["a", "", "b"]);
    assert_eq!(wrap("mmmm", 2.), ["mm", "mm"]);
    assert_eq!(wrap("to mmmmm", 3.), ["to", "mmm", "mm"]);
}

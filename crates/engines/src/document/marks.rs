//! Visible marks only. Never sign a certificate field or rewrite protected files.
use super::{
    appearance::Writer,
    optimize::{resize::inherited, resolve},
    *,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::{Compression, write::ZlibEncoder};
use image::{ImageDecoder, codecs::png::PngDecoder};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, fmt::Write as _, io::Cursor};

const BAD: &str = "A mark is invalid or outside the visible page. Reposition it and try again.";
const IMAGE: &str = "Choose a smaller PNG or JPEG signature.";
const LIMIT: &str = "Too many marks for one copy. Save a smaller batch and reopen it.";

#[derive(Deserialize)]
pub struct Mark {
    pub page: u32,
    // Points measured from the displayed crop's top left at placement.
    turns: u8,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(flatten)]
    art: Art,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Art {
    Text {
        text: String,
    },
    Tick,
    Cross,
    Ink {
        strokes: Vec<Vec<[f64; 2]>>,
    },
    Image {
        png: String,
    },
    Stamp {
        text: String,
        /// A smaller second line, such as a date.
        note: String,
        color: [u8; 3],
    },
}

impl Mark {
    // Local drawing coordinates have their origin at the bottom left of the
    // mark. Undo PDF.js crop, UserUnit and display rotation exactly once.
    fn matrix(&self, g: Geometry) -> Result<[f64; 6]> {
        let (w, h) = if g.turns % 2 == 0 {
            (g.w, g.h)
        } else {
            (g.h, g.w)
        };
        if ![self.x, self.y, self.width, self.height]
            .iter()
            .all(|n| n.is_finite())
            || self.turns > 3
            || self.x < 0.
            || self.y < 0.
            || self.width < 1.
            || self.height < 1.
            || self.x + self.width > w * g.unit + 0.001
            || self.y + self.height > h * g.unit + 0.001
            || !(0.01..=75000.).contains(&g.unit)
        {
            return Err(BAD.into());
        }
        let s = 1. / g.unit;
        let x = self.x * s;
        let y = (self.y + self.height) * s;
        Ok(match g.turns {
            0 => [s, 0., 0., s, g.x + x, g.y + g.h - y],
            1 => [0., s, -s, 0., g.x + y, g.y + x],
            2 => [-s, 0., 0., -s, g.x + g.w - x, g.y + y],
            _ => [0., -s, s, 0., g.x + g.w - y, g.y + g.h - x],
        })
    }
}

fn compress(data: &[u8]) -> Result<Vec<u8>> {
    let mut stream = ZlibEncoder::new(Vec::new(), Compression::fast());
    stream.write_all(data).map_err(|_| WRITE_ERROR)?;
    stream.finish().map_err(|_| WRITE_ERROR.into())
}

fn picture(writer: &mut Writer, png: &str) -> Result<String> {
    if png.len() > 4 << 20 {
        return Err(IMAGE.into());
    }
    let bytes = STANDARD.decode(png).map_err(|_| IMAGE)?;
    let decoder = PngDecoder::new(Cursor::new(bytes)).map_err(|_| IMAGE)?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || w > 2048 || h > 2048 || w * h > 1_600_000 {
        return Err(IMAGE.into());
    }
    let image = image::DynamicImage::from_decoder(decoder)
        .map_err(|_| IMAGE)?
        .into_rgba8();
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    let mut alpha = Vec::with_capacity((w * h) as usize);
    for p in image.pixels() {
        rgb.extend_from_slice(&p.0[..3]);
        alpha.push(p[3]);
    }
    if alpha.iter().all(|a| *a == 0) {
        return Err("The signature is blank.".into());
    }
    let mut dict = json!({"/Type":"/XObject","/Subtype":"/Image","/Width":w,"/Height":h,
        "/ColorSpace":"/DeviceGray","/BitsPerComponent":8,"/Filter":"/FlateDecode"});
    let mask = writer.stream(dict.clone(), &compress(&alpha)?);
    dict["/ColorSpace"] = json!("/DeviceRGB");
    dict["/SMask"] = json!(mask);
    Ok(writer.stream(dict, &compress(&rgb)?))
}

struct Layer {
    writer: Writer,
    images: BTreeMap<String, String>,
    points: usize,
    bytes: usize,
}
impl Layer {
    fn draw(
        &mut self,
        mark: &Mark,
        geo: Geometry,
        content: &mut String,
        resources: &mut Value,
    ) -> Result<()> {
        let [a, b, c, d, x, y] = mark.matrix(geo)?;
        writeln!(
            content,
            "q {a:.10} {b:.10} {c:.10} {d:.10} {x:.7} {y:.7} cm"
        )
        .unwrap();
        let (w, h) = (mark.width, mark.height);
        match &mark.art {
            Art::Text { text } => {
                if text.trim().is_empty() || text.len() > 4096 || text.chars().any(char::is_control)
                {
                    return Err("Enter a single line of text.".into());
                }
                let (hex, advance) = self.writer.lines(text, f64::INFINITY)?.pop().ok_or(BAD)?;
                if advance <= 0. {
                    return Err(BAD.into());
                }
                resources["/Font"]["/Folio"] = json!(self.writer.font);
                writeln!(
                    content,
                    "BT /Folio 1 Tf {:.7} 0 0 {:.7} 0 {:.7} Tm <{hex}> Tj ET",
                    w / advance,
                    h / 1.2,
                    h * 0.2
                )
                .unwrap();
            }
            Art::Stamp { text, note, color } => {
                let single = |s: &str| s.len() <= 200 && !s.chars().any(char::is_control);
                if text.trim().is_empty() || !single(text) || !single(note) {
                    return Err("Enter a short, single line for the stamp.".into());
                }
                let [r, g, b] = color.map(|c| f64::from(c) / 255.);
                resources["/Font"]["/Folio"] = json!(self.writer.font);
                let line = h * 0.06;
                writeln!(
                    content,
                    "{r:.4} {g:.4} {b:.4} rg {r:.4} {g:.4} {b:.4} RG {line:.5} w {}",
                    rounded(line / 2., line / 2., w - line, h - line, h * 0.16)
                )
                .unwrap();
                let room = w - h * 0.5;
                let lines: &[(&str, f64, f64)] = if note.trim().is_empty() {
                    &[(text, 0.5, 0.325)]
                } else {
                    &[(text, 0.4, 0.475), (note, 0.2, 0.18)]
                };
                for &(words, size, base) in lines {
                    let (hex, advance) =
                        self.writer.lines(words, f64::INFINITY)?.pop().ok_or(BAD)?;
                    if advance <= 0. || room <= 0. {
                        return Err(BAD.into());
                    }
                    // Outlined letters look bold without a second font.
                    let size = (size * h).min(room / advance);
                    writeln!(
                        content,
                        "BT 2 Tr {:.5} w /Folio {size:.5} Tf {:.5} {:.5} Td <{hex}> Tj ET",
                        if base > 0.2 {
                            size * 0.045
                        } else {
                            size * 0.012
                        },
                        (w - advance * size) / 2.,
                        base * h
                    )
                    .unwrap();
                }
            }
            Art::Tick | Art::Cross => {
                writeln!(content, "{w:.7} 0 0 {h:.7} 0 0 cm 0.115 w").unwrap();
                content.push_str(if matches!(mark.art, Art::Tick) {
                    "0.1 0.48 m 0.38 0.18 l 0.91 0.87 l S\n"
                } else {
                    "0.14 0.14 m 0.86 0.86 l 0.14 0.86 m 0.86 0.14 l S\n"
                });
            }
            Art::Ink { strokes } => {
                if strokes.is_empty() || strokes.len() > 256 {
                    return Err(BAD.into());
                }
                writeln!(content, "{:.6} w", h * 0.022).unwrap();
                for line in strokes {
                    self.points = self.points.checked_sub(line.len()).ok_or(LIMIT)?;
                    if line.len() < 2 {
                        return Err(BAD.into());
                    }
                    for (i, &[x, y]) in line.iter().enumerate() {
                        if !(0. ..=1.).contains(&x) || !(0. ..=1.).contains(&y) {
                            return Err(BAD.into());
                        }
                        writeln!(
                            content,
                            "{:.5} {:.5} {}",
                            x * w,
                            (1. - y) * h,
                            if i == 0 { "m" } else { "l" }
                        )
                        .unwrap();
                    }
                    content.push_str("S\n");
                }
            }
            Art::Image { png } => {
                let image = if let Some(r) = self.images.get(png.as_str()) {
                    r.clone()
                } else {
                    if self.images.len() >= 12 {
                        return Err(LIMIT.into());
                    }
                    let r = picture(&mut self.writer, png)?;
                    self.images.insert(png.clone(), r.clone());
                    r
                };
                let name = format!("/Pic{}", image.split_whitespace().next().ok_or(BAD)?);
                resources["/XObject"][&name] = json!(image);
                writeln!(content, "{w:.7} 0 0 {h:.7} 0 0 cm {name} Do").unwrap();
            }
        }
        content.push_str("Q\n");
        Ok(())
    }

    fn page(&mut self, meta: &Value, n: u32, marks: Vec<&Mark>, cancel: &AtomicBool) -> Result<()> {
        let page = &meta["pages"][n as usize - 1];
        let key = format!("obj:{}", page["object"].as_str().ok_or(INVALID)?);
        let mut dict = meta["qpdf"][1][&key]["value"].clone();
        if dict["/Type"] != "/Page" {
            return Err(INVALID.into());
        }
        let mut content = String::from("0.04 0.11 0.19 rg 0.04 0.11 0.19 RG 1 J 1 j\n");
        let mut local = json!({});
        let g = Geometry::new(meta, page, 0)?;
        for mark in marks {
            if cancel.load(Ordering::Relaxed) {
                return Err("Cancelled".into());
            }
            let mut geo = g;
            geo.turns = (g.turns + mark.turns % 4) % 4;
            self.draw(mark, geo, &mut content, &mut local)?;
            if content.len() > self.bytes {
                return Err(LIMIT.into());
            }
        }
        self.bytes -= content.len();
        let overlay = self.writer.stream(
            json!({"/Type":"/XObject","/Subtype":"/Form",
            "/Resources":local,"/BBox":[g.x,g.y,g.x+g.w,g.y+g.h]}),
            content.as_bytes(),
        );
        attach_overlay(&mut self.writer, meta, page, &mut dict, overlay)?;
        self.writer.objects[key] = json!({"value":dict});
        Ok(())
    }
}

/// A box with round corners, ready to be stroked.
fn rounded(x: f64, y: f64, w: f64, h: f64, r: f64) -> String {
    let r = r.min(w / 2.).min(h / 2.).max(0.);
    let k = r * 0.4477;
    let (a, b) = (x + w, y + h);
    format!(
        "{:.4} {y:.4} m {:.4} {y:.4} l {:.4} {y:.4} {a:.4} {:.4} {a:.4} {:.4} c {a:.4} {:.4} l {a:.4} {:.4} {:.4} {b:.4} {:.4} {b:.4} c {:.4} {b:.4} l {:.4} {b:.4} {x:.4} {:.4} {x:.4} {:.4} c {x:.4} {:.4} l {x:.4} {:.4} {:.4} {y:.4} {:.4} {y:.4} c h S",
        x + r,
        a - r,
        a - k,
        y + k,
        y + r,
        b - r,
        b - k,
        a - k,
        a - r,
        x + r,
        x + k,
        b - k,
        b - r,
        y + r,
        y + k,
        x + k,
        x + r,
    )
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Left,
    Center,
    Right,
}
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NumberStyle {
    /// 3
    Plain,
    /// 3 / 12
    Total,
    /// Page 3 of 12
    Words,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Numbers {
    /// The first and last page that get a number.
    from: u32,
    to: u32,
    /// The number on the first of them.
    start: u32,
    style: NumberStyle,
    side: Side,
    top: bool,
    /// Points.
    size: f64,
    margin: f64,
}
impl Numbers {
    /// New objects and changed pages for a patch.
    pub(super) fn draw(
        &self,
        doc: &Document,
        meta: &Value,
        plan: &Rotation,
        cancel: &AtomicBool,
    ) -> Result<Value> {
        if self.from == 0
            || self.from > self.to
            || self.to > doc.pages
            || self.start > 1_000_000
            || !(5. ..=72.).contains(&self.size)
            || !(0. ..=200.).contains(&self.margin)
        {
            return Err("Check the pages, size and margin of the numbers.".into());
        }
        let last = meta["qpdf"][0]["maxobjectid"]
            .as_u64()
            .filter(|n| *n < 2_000_000_000)
            .ok_or(INVALID)?;
        let mut layer = Layer {
            writer: Writer::new(last)?,
            images: BTreeMap::new(),
            points: 0,
            bytes: 32 << 20,
        };
        let total = self.start + (self.to - self.from);
        for page in self.from..=self.to {
            let n = self.start + (page - self.from);
            let text = match self.style {
                NumberStyle::Plain => n.to_string(),
                NumberStyle::Total => format!("{n} / {total}"),
                NumberStyle::Words => format!("Page {n} of {total}"),
            };
            let turns = *plan.overrides.get(&page).unwrap_or(&plan.all);
            let g = Geometry::new(meta, &meta["pages"][page as usize - 1], turns)?;
            let (w, h) = if g.turns % 2 == 0 {
                (g.w, g.h)
            } else {
                (g.h, g.w)
            };
            let (w, h) = (w * g.unit, h * g.unit);
            let advance = layer.writer.lines(&text, f64::INFINITY)?[0].1;
            // Small pages get a smaller number instead of one that sticks out.
            let size = self.size.min(w * 0.8 / advance).min(h * 0.2);
            let (width, height) = (advance * size, size * 1.2);
            let x = match self.side {
                Side::Left => self.margin,
                Side::Center => (w - width) / 2.,
                Side::Right => w - width - self.margin,
            };
            let y = if self.top {
                self.margin
            } else {
                h - height - self.margin
            };
            let mark = Mark {
                page,
                turns,
                x: x.clamp(0., w - width),
                y: y.clamp(0., h - height),
                width,
                height,
                art: Art::Text { text },
            };
            layer.page(meta, page, vec![&mark], cancel)?;
        }
        Ok(layer.writer.finish()["qpdf"][1].take())
    }
}

pub(super) fn attach_overlay(
    writer: &mut Writer,
    meta: &Value,
    page: &Value,
    dict: &mut Value,
    overlay: String,
) -> Result<()> {
    let mut resources = inherited(meta, dict, "/Resources")?.clone();
    if resources.is_null() {
        resources = json!({})
    }
    let mut objects = resolve(meta, &resources["/XObject"]).clone();
    if objects.is_null() {
        objects = json!({})
    }
    if !objects.is_object() || !resources.is_object() {
        return Err(INVALID.into());
    }
    let mut name = String::from("/FolioMarks");
    while objects.get(&name).is_some() {
        name.push('X')
    }
    objects[&name] = json!(overlay);
    resources["/XObject"] = objects;
    dict["/Resources"] = resources;
    // The source may leave a transform, color or clipping path active.
    let mut contents = vec![json!(writer.shared("q\n"))];
    contents.extend(page["contents"].as_array().ok_or(INVALID)?.iter().cloned());
    contents.push(json!(writer.shared(&format!("\nQ q {name} Do Q\n"))));
    dict["/Contents"] = Value::Array(contents);
    Ok(())
}

impl Document {
    pub fn mark_copy(
        &self,
        marks: &[Mark],
        plan: &Rotation,
        dest: &Path,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<u64> {
        self.editable()?;
        if self.repaired || self.is_image() {
            return Err("Open an undamaged PDF to fill and sign.".into());
        }
        if marks.is_empty() || marks.len() > 2000 {
            return Err("Place between 1 and 2,000 marks.".into());
        }
        let mut pages = BTreeMap::<u32, Vec<&Mark>>::new();
        let mut total = 0;
        for m in marks {
            if m.page == 0 || m.page > self.pages || m.turns > 3 {
                return Err(BAD.into());
            }
            if let Art::Image { png } = &m.art {
                total += png.len();
                if total > 16 << 20 {
                    return Err(LIMIT.into());
                }
            }
            pages.entry(m.page).or_default().push(m);
        }
        self.export(dest, cancel, |path| {
            check_destination_space(path, self.bytes)?;
            stage("Reading page positions");
            let meta = self.metadata(cancel)?;
            let last = meta["qpdf"][0]["maxobjectid"]
                .as_u64()
                .filter(|n| *n < 2_000_000_000)
                .ok_or(INVALID)?;
            let mut layer = Layer {
                writer: Writer::new(last)?,
                images: BTreeMap::new(),
                points: 200_000,
                bytes: 16 << 20,
            };
            for (n, items) in pages {
                layer.page(&meta, n, items, cancel)?;
            }
            drop(meta);
            stage("Saving filled pages");
            self.write_patch(&layer.writer.finish(), plan, path, cancel)?;
            stage("Checking filled copy");
            self.validate(path, cancel)
        })
    }
}

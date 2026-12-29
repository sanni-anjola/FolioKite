//! Append standard annotations. Existing annotations stay in place, including
//! when the new artwork is baked into page content.
use super::{appearance::Writer, forms::string, marks::attach_overlay, optimize::resolve, *};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fmt::Write as _};

const BAD: &str = "An annotation is invalid or outside the visible page.";
const LIMIT: &str = "This review is too large. Save a smaller batch and reopen the copy.";
const LOCKED: &str = "This comment can’t be edited safely.";

#[derive(Deserialize)]
pub struct Review {
    pub flatten: bool,
    pub edits: Vec<Edit>,
}
#[derive(Deserialize)]
pub struct Edit {
    pub page: u32,
    text: String,
    #[serde(flatten)]
    action: Action,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Action {
    Update {
        index: usize,
    },
    Ink {
        color: [u8; 3],
        points: Vec<[f64; 2]>,
    },
    Note {
        color: [u8; 3],
        at: [f64; 2],
    },
    Markup {
        color: [u8; 3],
        style: Style,
        lines: Vec<(f64, f64, f64, f64, u8)>,
    },
}
#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Style {
    Highlight,
    Underline,
    Strike,
}

#[derive(Serialize)]
pub struct Comment {
    pub page: u32,
    pub index: usize,
    pub label: String,
    pub rect: Option<[f64; 4]>,
    pub text: String,
    pub author: String,
    pub editable: bool,
}

fn editable_note(reference: &Value, a: &Value) -> bool {
    reference.as_str().is_some_and(|s| s.ends_with(" R"))
        && a["/Subtype"] == "/Text"
        && a["/RC"].is_null()
        && a["/State"].is_null()
        && (a["/F"].is_null()
            || a["/F"]
                .as_u64()
                .is_some_and(|f| f & (1 | 2 | 32 | 64 | 128 | 512) == 0))
}
fn annotations<'a>(meta: &'a Value, dict: &'a Value) -> Result<&'a [Value]> {
    if dict["/Annots"].is_null() {
        return Ok(&[]);
    }
    resolve(meta, &dict["/Annots"])
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| INVALID.into())
}

impl Document {
    fn reviewable(&self) -> Result<()> {
        self.editable()?;
        if self.repaired || self.is_image() {
            return Err("Open an undamaged PDF to review.".into());
        }
        Ok(())
    }

    pub fn comments(&self, cancel: &AtomicBool) -> Result<Vec<Comment>> {
        self.reviewable()?;
        let meta = self.metadata(cancel)?;
        let mut list = Vec::new();
        let mut remaining = 4usize << 20;
        let mut visits = 100_000usize;
        for (i, page) in meta["pages"].as_array().ok_or(INVALID)?.iter().enumerate() {
            if cancel.load(Ordering::Relaxed) {
                return Err("Cancelled".into());
            }
            let dict = resolve(&meta, &page["object"]);
            for (index, r) in annotations(&meta, dict)?.iter().enumerate() {
                visits = visits.checked_sub(1).ok_or(LIMIT)?;
                let a = resolve(&meta, r);
                let label = match a["/Subtype"].as_str() {
                    Some("/Text") => "Note",
                    Some("/Highlight") => "Highlight",
                    Some("/Underline") => "Underline",
                    Some("/StrikeOut") => "Strike-through",
                    Some("/Ink") => "Ink",
                    Some("/FreeText") => "Text",
                    Some(
                        "/Square" | "/Circle" | "/Line" | "/Polygon" | "/PolyLine" | "/Squiggly"
                        | "/Stamp" | "/Caret",
                    ) => "Comment",
                    _ => continue,
                };
                if resolve(&meta, &a["/F"])
                    .as_u64()
                    .is_some_and(|f| f & 3 != 0)
                {
                    continue;
                }
                let contents = string(resolve(&meta, &a["/Contents"]));
                let readable = contents.is_ok() || a["/Contents"].is_null();
                let text = contents.unwrap_or_default();
                let author = string(resolve(&meta, &a["/T"])).unwrap_or_default();
                remaining = remaining
                    .checked_sub(text.len() + author.len())
                    .ok_or(LIMIT)?;
                if list.len() >= 10000 {
                    return Err(LIMIT.into());
                }
                list.push(Comment {
                    page: i as u32 + 1,
                    index,
                    label: label.into(),
                    rect: optimize::resize::rect(&meta, resolve(&meta, &a["/Rect"])).ok(),
                    editable: readable
                        && editable_note(r, a)
                        && text.encode_utf16().count() <= 2000,
                    text,
                    author,
                });
            }
        }
        self.unchanged()?;
        Ok(list)
    }

    pub fn review_copy(
        &self,
        review: &Review,
        plan: &Rotation,
        dest: &Path,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<u64> {
        self.reviewable()?;
        if review.edits.is_empty() || review.edits.len() > 2000 {
            return Err(LIMIT.into());
        }
        let mut pages = BTreeMap::<u32, Vec<&Edit>>::new();
        let mut points = 200_000usize;
        let mut bytes = 4usize << 20;
        for e in &review.edits {
            if e.page == 0
                || e.page > self.pages
                || e.text.chars().count() > 2000
                || e.text.contains('\0')
            {
                return Err(BAD.into());
            }
            bytes = bytes.checked_sub(e.text.len()).ok_or(LIMIT)?;
            points = points
                .checked_sub(match &e.action {
                    Action::Ink { points, .. } => points.len(),
                    Action::Markup { lines, .. } => lines.len() * 4,
                    _ => 1,
                })
                .ok_or(LIMIT)?;
            if review.flatten && !e.text.is_empty() {
                return Err("Save a review copy to keep your comments.".into());
            }
            pages.entry(e.page).or_default().push(e);
        }
        self.export(dest, cancel, |path| {
            check_destination_space(path, self.bytes)?;
            stage("Reading page positions");
            let meta = self.metadata(cancel)?;
            let last = meta["qpdf"][0]["maxobjectid"]
                .as_u64()
                .filter(|n| *n < 2_000_000_000)
                .ok_or(INVALID)?;
            let mut writer = Writer::new(last)?;
            let mut budget = 32usize << 20;
            for (n, items) in pages {
                let page = &meta["pages"][n as usize - 1];
                let key = format!("obj:{}", page["object"].as_str().ok_or(INVALID)?);
                let mut dict = meta["qpdf"][1][&key]["value"].clone();
                if dict["/Type"] != "/Page" {
                    return Err(INVALID.into());
                }
                let g = Geometry::new(&meta, page, 0)?;
                let existing = annotations(&meta, &dict)?;
                let mut additions = vec![];
                let mut objects = json!({});
                let mut commands = String::new();
                for (i, e) in items.into_iter().enumerate() {
                    if cancel.load(Ordering::Relaxed) {
                        return Err("Cancelled".into());
                    }
                    if let Action::Update { index } = e.action {
                        let r = existing.get(index).ok_or(LOCKED)?;
                        let original = resolve(&meta, r);
                        if !editable_note(r, original) || e.text.trim().is_empty() {
                            return Err(LOCKED.into());
                        }
                        let k = format!("obj:{}", r.as_str().ok_or(LOCKED)?);
                        if writer.objects.get(&k).is_some() {
                            return Err(LOCKED.into());
                        }
                        let mut note = original.clone();
                        note["/Contents"] = json!(format!("u:{}", e.text));
                        note.as_object_mut().ok_or(LOCKED)?.remove("/M");
                        writer.objects[k] = json!({"value":note});
                        continue;
                    }
                    let mut a = e.appearance(g, &mut writer)?;
                    if review.flatten {
                        objects[format!("/A{i}")] = a["/AP"]["/N"].clone();
                        writeln!(commands, "/A{i} Do").unwrap();
                    } else {
                        a["/P"] = page["object"].clone();
                        additions.push(json!(writer.add(json!({"value":a}))));
                    }
                }
                if !additions.is_empty() {
                    let mut refs = existing.to_vec();
                    refs.extend(additions);
                    dict["/Annots"] = Value::Array(refs);
                } else if !commands.is_empty() {
                    let resources = json!({"/XObject":objects});
                    let form = json!({
                        "/Type":"/XObject",
                        "/Subtype":"/Form",
                        "/BBox":[g.x,g.y,g.x+g.w,g.y+g.h],
                        "/Resources": resources
                    });
                    let overlay = writer.stream(form, commands.as_bytes());
                    attach_overlay(&mut writer, &meta, page, &mut dict, overlay)?;
                } else {
                    continue;
                }
                // Bound expansion of shared resource dictionaries and annotation arrays.
                budget = budget.checked_sub(dict.to_string().len()).ok_or(LIMIT)?;
                writer.objects[key] = json!({"value":dict});
            }
            drop(meta);
            stage("Saving review");
            self.write_patch(&writer.finish(), plan, path, cancel)?;
            stage("Checking reviewed copy");
            self.validate(path, cancel)
        })
    }
}

impl Edit {
    fn appearance(&self, g: Geometry, writer: &mut Writer) -> Result<Value> {
        if !(0.01..=75000.).contains(&g.unit) {
            return Err(BAD.into());
        }
        let (w, h) = if g.turns % 2 == 0 {
            (g.w * g.unit, g.h * g.unit)
        } else {
            (g.h * g.unit, g.w * g.unit)
        };
        let mut bounds = [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ];
        // From the top-left of the rotated crop to default PDF user space.
        let mut point = |u: f64, v: f64| -> Result<[f64; 2]> {
            if !(0. ..=w + 0.001).contains(&u) || !(0. ..=h + 0.001).contains(&v) {
                return Err(BAD.into());
            }
            let (u, v) = (u / g.unit, v / g.unit);
            let [x, y] = match g.turns {
                0 => [g.x + u, g.y + g.h - v],
                1 => [g.x + v, g.y + u],
                2 => [g.x + g.w - u, g.y + v],
                _ => [g.x + g.w - v, g.y + g.h - u],
            };
            bounds = [
                bounds[0].min(x),
                bounds[1].min(y),
                bounds[2].max(x),
                bounds[3].max(y),
            ];
            Ok([x, y])
        };
        let mut a = json!({"/Type":"/Annot","/F":4,"/Contents":format!("u:{}",self.text)});
        let mut path = String::new();
        let mut resources = json!({});
        let mut pad = 0.;
        let (kind, color) = match &self.action {
            Action::Note { at: [x, y], color } => {
                if self.text.trim().is_empty() {
                    return Err(BAD.into());
                }
                let [l, b] = point(*x, *y + 18.)?;
                let [r, t] = point(*x + 18., *y)?;
                let s = 1. / g.unit;
                writeln!(path,"{s:.9} 0 0 {s:.9} {:.7} {:.7} cm 0.14 0.18 0.2 RG 1 w 1 1 16 16 re B 4 12 m 14 12 l 4 9 m 14 9 l 4 6 m 10 6 l S",l.min(r),b.min(t)).unwrap();
                a["/Name"] = json!("/Comment");
                ("/Text", color)
            }
            Action::Ink { points, color } => {
                if points.len() < 2 {
                    return Err(BAD.into());
                }
                let width = 2. / g.unit;
                pad = width / 2.;
                writeln!(path, "{width:.9} w").unwrap();
                let mut line = Vec::new();
                for (i, &[u, v]) in points.iter().enumerate() {
                    let [x, y] = point(u, v)?;
                    line.extend([x, y]);
                    writeln!(path, "{x:.7} {y:.7} {}", if i == 0 { "m" } else { "l" }).unwrap();
                }
                path.push_str("S\n");
                a["/InkList"] = json!([line]);
                a["/BS"] = json!({"/W":width,"/S":"/S"});
                ("/Ink", color)
            }
            Action::Markup {
                style,
                lines,
                color,
            } => {
                if lines.is_empty() {
                    return Err(BAD.into());
                }
                let mut quad = vec![];
                for &(x, y, w, h, turn) in lines {
                    if turn > 3 || w <= 0. || h <= 0. {
                        return Err(BAD.into());
                    }
                    let mut corners = [
                        point(x, y)?,
                        point(x + w, y)?,
                        point(x + w, y + h)?,
                        point(x, y + h)?,
                    ];
                    corners.rotate_left(turn as usize);
                    let [tl, tr, br, bl] = corners;
                    quad.extend([tl, tr, bl, br].into_iter().flatten());
                    if *style == Style::Highlight {
                        for (i, [u, v]) in corners.into_iter().enumerate() {
                            writeln!(path, "{u:.7} {v:.7} {}", if i == 0 { "m" } else { "l" })
                                .unwrap();
                        }
                        path.push_str("h\n");
                    } else {
                        let f = if *style == Style::Strike { 0.52 } else { 0.93 };
                        let width = 1.35 / g.unit;
                        pad = width / 2.;
                        writeln!(
                            path,
                            "{width:.9} w {:.7} {:.7} m {:.7} {:.7} l S",
                            tl[0] + (bl[0] - tl[0]) * f,
                            tl[1] + (bl[1] - tl[1]) * f,
                            tr[0] + (br[0] - tr[0]) * f,
                            tr[1] + (br[1] - tr[1]) * f
                        )
                        .unwrap();
                    }
                }
                a["/QuadPoints"] = json!(quad);
                let name = match style {
                    Style::Highlight => {
                        resources = json!({"/ExtGState":{"/H":{"/BM":"/Multiply","/ca":0.48}}});
                        a["/CA"] = json!(0.48);
                        path.push_str("/H gs f\n");
                        "/Highlight"
                    }
                    Style::Underline => "/Underline",
                    Style::Strike => "/StrikeOut",
                };
                (name, color)
            }
            Action::Update { .. } => return Err(BAD.into()),
        };
        let [r, g, b] = color.map(|c| c as f64 / 255.);
        let stream =
            format!("q 1 J 1 j {r:.5} {g:.5} {b:.5} rg {r:.5} {g:.5} {b:.5} RG\n{path}Q\n");
        let [x, y, rgt, t] = bounds;
        let rect = [x - pad, y - pad, rgt + pad, t + pad];
        let ap = writer.stream(
            json!({"/Type":"/XObject","/Subtype":"/Form","/BBox":rect,"/Resources":resources}),
            stream.as_bytes(),
        );
        a["/Subtype"] = json!(kind);
        a["/C"] = json!([r, g, b]);
        a["/Rect"] = json!(rect);
        a["/AP"] = json!({"/N":ap});
        Ok(a)
    }
}

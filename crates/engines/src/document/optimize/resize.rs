use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashMap;

const GEOMETRY: &str = "These page dimensions can’t be safely resized.";
const LINKS: &str = "This PDF contains links, bookmarks or annotations. Resizing could move their targets, so FolioKite has left it unchanged.";

pub(in crate::document) fn inherited<'a>(
    meta: &'a Value,
    mut page: &'a Value,
    key: &str,
) -> Result<&'a Value> {
    for _ in 0..64 {
        if !page[key].is_null() {
            return Ok(resolve(meta, &page[key]));
        }
        if page["/Parent"].is_null() {
            return Ok(&Value::Null);
        }
        page = resolve(meta, &page["/Parent"]);
    }
    Err(GEOMETRY.into())
}

pub(in crate::document) fn rect(meta: &Value, v: &Value) -> Result<[f64; 4]> {
    let mut a = [0.; 4];
    let vals = v.as_array().filter(|v| v.len() == 4).ok_or(GEOMETRY)?;
    for (n, item) in a.iter_mut().zip(vals) {
        *n = resolve(meta, item)
            .as_f64()
            .filter(|v| v.abs() < 1e8)
            .ok_or(GEOMETRY)?
    }
    Ok(a)
}

fn page_size(width: f64, height: f64, landscape: bool) -> (f64, f64) {
    let short = width.min(height) * 72. / 25.4;
    let long = width.max(height) * 72. / 25.4;
    if landscape {
        (long, short)
    } else {
        (short, long)
    }
}

/// Gradients and tiles used directly by a page are anchored to its default
/// coordinate system, so the page's `cm` operator doesn't move them. Give each
/// page scale its own copy with the same transform applied to /Matrix. Patterns
/// inside form XObjects follow the form and need no change.
struct Patterns<'a> {
    doc: &'a Document,
    meta: &'a Value,
    dir: &'a Path,
    copies: HashMap<(String, [u64; 3]), String>,
}

impl Patterns<'_> {
    fn scaled(
        &mut self,
        source: &Value,
        [s, tx, ty]: [f64; 3],
        patch: &mut Value,
        id: &mut u64,
        cancel: &AtomicBool,
    ) -> Result<Value> {
        let place = |dict: &Value| -> Result<Value> {
            let mut m = [1., 0., 0., 1., 0., 0.];
            let old = resolve(self.meta, &dict["/Matrix"]);
            if !old.is_null() {
                let old = old.as_array().filter(|v| v.len() == 6).ok_or(GEOMETRY)?;
                for (n, v) in m.iter_mut().zip(old) {
                    *n = resolve(self.meta, v).as_f64().ok_or(GEOMETRY)?;
                }
            }
            let [a, b, c, d, e, f] = m.map(|v| v * s);
            let mut dict = dict.clone();
            dict["/Matrix"] = json!([a, b, c, d, e + tx, f + ty]);
            Ok(dict)
        };
        let Some(reference) = source.as_str() else {
            // Shading patterns can be written directly in the resources.
            return if source.is_object() {
                place(source)
            } else {
                Err(GEOMETRY.into())
            };
        };
        let key = (reference.to_string(), [s, tx, ty].map(f64::to_bits));
        if let Some(copy) = self.copies.get(&key) {
            return Ok(json!(copy));
        }
        let object = &self.meta["qpdf"][1][format!("obj:{reference}")];
        *id += 1;
        let copy = format!("{id} 0 R");
        patch[format!("obj:{copy}")] = if object["value"].is_object() {
            json!({"value": place(&object["value"])?})
        } else if object["stream"]["dict"].is_object() {
            let mut dict = place(&object["stream"]["dict"])?;
            dict.as_object_mut().unwrap().remove("/Length");
            let number = reference.strip_suffix(" R").ok_or(GEOMETRY)?;
            let data = run(
                self.doc
                    .qpdf()
                    .arg(format!("--show-object={}", number.replace(' ', ",")))
                    .arg("--raw-stream-data")
                    .arg(&self.doc.path),
                PREVIEW_LIMIT,
                cancel,
                90,
                COMPLEX,
            )?;
            let file = self.dir.join(format!("pattern-{id}"));
            fs::write(&file, data).map_err(|_| SPACE)?;
            json!({"stream":{"dict":dict,"datafile":file.to_str().ok_or(WRITE_ERROR)?}})
        } else {
            return Err(GEOMETRY.into());
        };
        self.copies.insert(key, copy.clone());
        Ok(json!(copy))
    }
}

pub(super) fn fit(
    doc: &Document,
    meta: &Value,
    patch: &mut Value,
    dir: &Path,
    (width, height): (f64, f64),
    cancel: &AtomicBool,
) -> Result<()> {
    if ![width, height].iter().all(|x| (10.0..=5000.0).contains(x)) {
        return Err("Specify 10 to 5,000 mm per side.".into());
    }
    let mut id = meta["qpdf"][0]["maxobjectid"]
        .as_u64()
        .filter(|v| *v < 2_000_000_000)
        .ok_or(GEOMETRY)?;
    let catalog = resolve(meta, &meta["qpdf"][1]["trailer"]["value"]["/Root"]);
    if ["/Outlines", "/Dests", "/OpenAction"]
        .iter()
        .any(|k| !catalog[*k].is_null())
        || !resolve(meta, &catalog["/Names"])["/Dests"].is_null()
    {
        return Err(LINKS.into());
    }
    let mut patterns = Patterns {
        doc,
        meta,
        dir,
        copies: HashMap::new(),
    };
    for page in meta["pages"].as_array().ok_or(INVALID)? {
        check(cancel)?;
        let key = format!("obj:{}", page["object"].as_str().ok_or(INVALID)?);
        let original = &meta["qpdf"][1][&key]["value"];
        let annots = resolve(meta, &original["/Annots"]);
        if !annots.is_null() && !annots.as_array().is_some_and(|a| a.is_empty()) {
            return Err(LINKS.into());
        }
        let mut crop = rect(meta, inherited(meta, original, "/MediaBox")?)?;
        let c = inherited(meta, original, "/CropBox")?;
        if !c.is_null() {
            let other = rect(meta, c)?;
            for i in 0..4 {
                crop[i] = if i < 2 {
                    crop[i].max(other[i])
                } else {
                    crop[i].min(other[i])
                }
            }
        }
        let [x, y, r, t] = crop;
        let (w, h) = (r - x, t - y);
        if w < 0.01 || h < 0.01 {
            return Err(GEOMETRY.into());
        }
        // Retain /Rotate. Work in unrotated user space. Fitting by ratio
        // cancels the original UserUnit, and the output uses standard points.
        let (a, b) = page_size(width, height, w > h);
        let s = (a / w).min(b / h);
        let tx = (a - s * w) / 2. - s * x;
        let ty = (b - s * h) / 2. - s * y;
        let mut dict = original.clone();
        let fields = dict.as_object_mut().ok_or(GEOMETRY)?;
        for k in ["/UserUnit", "/BleedBox", "/ArtBox", "/TrimBox"] {
            fields.remove(k);
        }
        dict["/MediaBox"] = json!([0, 0, a, b]);
        dict["/CropBox"] = dict["/MediaBox"].clone();
        let resources = inherited(meta, original, "/Resources")?;
        if let Some(used) = resolve(meta, &resources["/Pattern"]).as_object() {
            let mut moved = json!({});
            for (name, source) in used {
                check(cancel)?;
                moved[name] = patterns.scaled(source, [s, tx, ty], patch, &mut id, cancel)?;
            }
            let mut resources = resources.clone();
            resources["/Pattern"] = moved;
            dict["/Resources"] = resources;
        }
        let contents = page["contents"].as_array().ok_or(GEOMETRY)?;
        if !contents.is_empty() {
            let pre = format!(
                "q\n{s:.12} 0 0 {s:.12} {tx:.9} {ty:.9} cm\n{x:.9} {y:.9} {w:.9} {h:.9} re W n\n"
            );
            let mut stream = |s: &str| {
                id += 1;
                let reference = format!("{id} 0 R");
                patch[format!("obj:{reference}")] =
                    json!({"stream":{"dict":{},"data":STANDARD.encode(s)}});
                Value::String(reference)
            };
            let mut sequence = vec![stream(&pre)];
            sequence.extend(contents.iter().cloned());
            sequence.push(stream("\nQ\n"));
            dict["/Contents"] = Value::Array(sequence);
        }
        patch[key] = json!({"value":dict});
    }
    Ok(())
}

pub(super) fn verify(meta: &Value, width: f64, height: f64) -> Result<()> {
    for p in meta["pages"].as_array().ok_or(INVALID)? {
        let page = resolve(meta, &p["object"]);
        for key in ["/MediaBox", "/CropBox"] {
            let [x, y, w, h] = rect(meta, &page[key])?;
            let (a, b) = page_size(width, height, w > h);
            if x != 0. || y != 0. || (a - w).abs() > 0.5 || (b - h).abs() > 0.5 {
                return Err(GEOMETRY.into());
            }
        }
    }
    Ok(())
}

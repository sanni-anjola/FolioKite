//! Show less of a page. The content outside stays in the file, unseen, so this
//! is no way to remove anything.
use super::*;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Crop {
    /// What to take off, as fractions of the page as people see it.
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    from: u32,
    to: u32,
}

pub(super) fn apply(
    doc: &Document,
    meta: &Value,
    patch: &mut Value,
    crop: &Crop,
    cancel: &AtomicBool,
) -> Result<()> {
    let edges = [crop.left, crop.top, crop.right, crop.bottom];
    if !edges.iter().all(|e| (0.0..1.).contains(e))
        || crop.left + crop.right > 0.98
        || crop.top + crop.bottom > 0.98
        || edges.iter().all(|e| *e == 0.)
        || crop.from == 0
        || crop.from > crop.to
        || crop.to > doc.pages
    {
        return Err("Choose what to keep of the page.".into());
    }
    for page in &meta["pages"].as_array().ok_or(INVALID)?[crop.from as usize - 1..crop.to as usize]
    {
        check(cancel)?;
        let g = Geometry::new(meta, page, 0)?;
        // Edges run clockwise from the left as people see the page. A turned
        // page puts the paper's own left edge somewhere else.
        let edge = |side: usize| edges[(side + g.turns as usize) % 4];
        let [left, top, right, bottom] = [edge(0), edge(1), edge(2), edge(3)];
        let key = format!("obj:{}", page["object"].as_str().ok_or(INVALID)?);
        let mut dict = meta["qpdf"][1][&key]["value"].clone();
        if !dict.is_object() {
            return Err(INVALID.into());
        }
        dict["/CropBox"] = json!([
            g.x + g.w * left,
            g.y + g.h * bottom,
            g.x + g.w * (1. - right),
            g.y + g.h * (1. - top)
        ]);
        patch[key] = json!({"value": dict});
    }
    Ok(())
}

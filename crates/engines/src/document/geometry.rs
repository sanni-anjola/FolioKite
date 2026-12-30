use super::{
    INVALID, Result,
    optimize::{
        resize::{inherited, rect},
        resolve,
    },
};
use serde_json::Value;

#[derive(Clone, Copy)]
pub(super) struct Geometry {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub turns: u8,
    pub unit: f64,
}
impl Geometry {
    pub(super) fn new(meta: &Value, page: &Value, turns: u8) -> Result<Self> {
        let dict = resolve(meta, &page["object"]);
        let mut crop = rect(meta, inherited(meta, dict, "/MediaBox")?)?;
        let c = inherited(meta, dict, "/CropBox")?;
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
        let rotation = inherited(meta, dict, "/Rotate")?.as_i64().unwrap_or(0);
        let unit = resolve(meta, &dict["/UserUnit"]).as_f64().unwrap_or(1.);
        if r <= x || t <= y || unit <= 0. || rotation % 90 != 0 {
            return Err(INVALID.into());
        }
        Ok(Self {
            x,
            y,
            w: r - x,
            h: t - y,
            unit,
            turns: ((rotation / 90).rem_euclid(4) as u8 + turns) % 4,
        })
    }
}

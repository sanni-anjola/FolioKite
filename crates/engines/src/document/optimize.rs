//! qpdf JSON carries dictionaries and references only. Image data goes through
//! one bounded pipe at a time, then disk-backed stream replacements.
use super::*;
use foliokite_core::{Profile, estimate_scan};
use image::{
    DynamicImage, GrayImage, ImageDecoder, RgbImage,
    codecs::jpeg::{JpegDecoder, JpegEncoder},
    imageops::FilterType,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, io::Cursor, sync::Arc};

pub(super) mod crop;
pub(super) mod resize;
const COMPLEX: &str = "This PDF is too complex for this tool. You can still view and rotate it.";
const SPACE: &str = "There isn’t enough temporary disk space. Free some space and try again.";
const NO_GAIN: &str = "This setting couldn’t make the PDF smaller. Your original is unchanged.";
const OPTIMIZE: [&str; 3] = [
    "--object-streams=generate",
    "--compress-streams=y",
    "--decode-level=none",
];
const PROFILES: [Profile; 3] = [Profile::Detail, Profile::Balanced, Profile::Compact];

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Task {
    Compress { profile: Profile },
    Target { bytes: u64 },
    Resize { width: f64, height: f64 },
    Crop(crop::Crop),
    Number(marks::Numbers),
}

#[derive(Serialize, Debug)]
pub struct Analysis {
    pub images: usize,
    pub eligible: usize,
    pub recommended: Profile,
    pub estimates: Vec<Estimate>,
}
#[derive(Serialize, Debug)]
pub struct Estimate {
    pub profile: Profile,
    pub bytes: u64,
}

pub struct Prepared {
    pub pdf: Arc<Document>,
    pub profile: Option<Profile>,
    pub limit: Option<u64>,
}

fn check(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    Ok(())
}
fn space(dir: &Path, bytes: u64) -> Result<()> {
    if fs2::available_space(dir).is_ok_and(|n| n < bytes.saturating_add(8 << 20)) {
        return Err(SPACE.into());
    }
    Ok(())
}

#[derive(Debug)]
pub(super) struct Picture {
    key: String,
    number: String,
    width: u32,
    height: u32,
    gray: bool,
    jpeg: bool,
    length: u64,
}

/// Accessibility tags can outnumber everything else in a PDF many times over.
/// No tool here reads or rewrites them, so drop each one as it is parsed.
fn tag(object: &Value) -> bool {
    let v = &object["value"];
    v["/Type"] == "/StructElem"
        || (v["/Type"].is_null()
            && v["/Subtype"].is_null()
            && v["/S"].as_str().is_some_and(|s| s.starts_with('/'))
            && v["/P"].as_str().is_some_and(|s| s.ends_with(" R")))
}

const CROWDED: &str = "too many objects";
fn parse(json: &[u8]) -> Result<Value> {
    use serde::de::{Deserialize, Deserializer, Error, MapAccess, Visitor};
    struct Objects(serde_json::Map<String, Value>);
    impl<'de> Deserialize<'de> for Objects {
        fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
            struct Keep;
            impl<'de> Visitor<'de> for Keep {
                type Value = Objects;
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                    f.write_str("PDF objects")
                }
                fn visit_map<A: MapAccess<'de>>(
                    self,
                    mut map: A,
                ) -> std::result::Result<Objects, A::Error> {
                    let mut kept = serde_json::Map::new();
                    let mut size = 0usize;
                    while let Some((key, value)) = map.next_entry::<String, Value>()? {
                        if !tag(&value) {
                            size += 1;
                            if size > 400_000 {
                                return Err(A::Error::custom(CROWDED));
                            }
                            kept.insert(key, value);
                        }
                    }
                    Ok(Objects(kept))
                }
            }
            d.deserialize_map(Keep)
        }
    }
    #[derive(serde::Deserialize)]
    struct Report {
        qpdf: (Value, Objects),
        pages: Value,
    }
    let Report {
        qpdf: (header, Objects(objects)),
        pages,
    } = serde_json::from_slice(json).map_err(|e| {
        if e.to_string().starts_with(CROWDED) {
            COMPLEX
        } else {
            INVALID
        }
    })?;
    let mut meta = json!({"qpdf": [header], "pages": pages});
    meta["qpdf"]
        .as_array_mut()
        .ok_or(INVALID)?
        .push(Value::Object(objects));
    Ok(meta)
}

fn objects(meta: &Value) -> Result<&serde_json::Map<String, Value>> {
    meta["qpdf"][1].as_object().ok_or_else(|| INVALID.into())
}

pub(super) fn resolve<'a>(meta: &'a Value, v: &'a Value) -> &'a Value {
    if let Some(id) = v.as_str().filter(|s| s.ends_with(" R")) {
        &meta["qpdf"][1][format!("obj:{id}")]["value"]
    } else {
        v
    }
}

/// Component count for gray and RGB images. An ICC profile only describes how
/// to interpret samples. Recompression keeps the samples in the same space and
/// leaves the dictionary's /ColorSpace entry alone, so colors stay calibrated.
fn channels(meta: &Value, space: &Value) -> Option<u8> {
    let space = resolve(meta, space);
    match space.as_str() {
        Some("/DeviceGray") => return Some(1),
        Some("/DeviceRGB") => return Some(3),
        _ => {}
    }
    let [kind, profile] = space.as_array()?.as_slice() else {
        return None;
    };
    if kind != "/ICCBased" {
        return None;
    }
    let dict = &meta["qpdf"][1][format!("obj:{}", profile.as_str()?)]["stream"]["dict"];
    let n = resolve(meta, &dict["/N"]).as_u64()?;
    // Three components can also mean Lab. Only accept a matching alternate.
    let alternate = match resolve(meta, &dict["/Alternate"]) {
        Value::Null => None,
        v => Some(v.as_str()?),
    };
    match (n, alternate) {
        (1, None | Some("/DeviceGray")) => Some(1),
        (3, None | Some("/DeviceRGB")) => Some(3),
        _ => None,
    }
}

impl Picture {
    pub(super) fn parse(meta: &Value, key: &str, d: &Value) -> Option<Self> {
        let width = u32::try_from(resolve(meta, &d["/Width"]).as_u64()?).ok()?;
        let height = u32::try_from(resolve(meta, &d["/Height"]).as_u64()?).ok()?;
        let length = resolve(meta, &d["/Length"]).as_u64()?;
        let gray = channels(meta, &d["/ColorSpace"])? == 1;
        let mut filter = &d["/Filter"];
        if filter.as_array().is_some_and(|a| a.len() == 1) {
            filter = &filter[0]
        }
        let jpeg = match filter.as_str()? {
            "/DCTDecode" => true,
            "/FlateDecode" => false,
            _ => return None,
        };
        if d["/BitsPerComponent"] != 8
            || d["/ImageMask"] == true
            || [
                "/Decode",
                "/DecodeParms",
                "/Mask",
                "/SMask",
                "/F",
                "/Alternates",
                "/OPI",
            ]
            .iter()
            .any(|k| !d[*k].is_null())
            || !(65536..=48 << 20).contains(&length)
            || width.min(height) < 256
            || width.max(height) > 16384
            || u64::from(width) * u64::from(height) > 20_000_000
        {
            return None;
        }
        let number = key
            .strip_prefix("obj:")?
            .strip_suffix(" R")?
            .replace(' ', ",");
        Some(Self {
            key: key.into(),
            number,
            width,
            height,
            gray,
            jpeg,
            length,
        })
    }

    pub(super) fn decode(&self, doc: &Document, cancel: &AtomicBool) -> Option<DynamicImage> {
        let pixels = u64::from(self.width) * u64::from(self.height) * if self.gray { 1 } else { 3 };
        let data = run(
            doc.qpdf()
                .arg(format!("--show-object={}", self.number))
                .arg(if self.jpeg {
                    "--raw-stream-data"
                } else {
                    "--filtered-stream-data"
                })
                .arg(&doc.path),
            if self.jpeg { self.length } else { pixels },
            cancel,
            90,
            INVALID,
        )
        .ok()?;
        if self.jpeg {
            let dec = JpegDecoder::new(Cursor::new(data)).ok()?;
            if dec.dimensions() != (self.width, self.height) || dec.total_bytes() != pixels {
                return None;
            }
            DynamicImage::from_decoder(dec).ok()
        } else if self.gray {
            GrayImage::from_raw(self.width, self.height, data).map(DynamicImage::ImageLuma8)
        } else {
            RgbImage::from_raw(self.width, self.height, data).map(DynamicImage::ImageRgb8)
        }
    }

    fn encode(&self, src: &DynamicImage, profile: Profile) -> Option<(Vec<u8>, u32, u32)> {
        let (edge, quality) = match profile {
            Profile::Lossless => return None,
            Profile::Detail => (u32::MAX, 90),
            Profile::Balanced => (2000, 84),
            Profile::Compact => (1320, 72),
        };
        let scaled;
        let img = if self.width.max(self.height) > edge {
            scaled = src.resize(edge, edge, FilterType::Triangle);
            &scaled
        } else {
            src
        };
        // DynamicImage implements GenericImageView with RGBA pixels even
        // for grayscale buffers. Preserve the PDF's exact channel count.
        let expected = if self.gray {
            image::ColorType::L8
        } else {
            image::ColorType::Rgb8
        };
        if img.color() != expected {
            return None;
        }
        let mut bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut bytes, quality)
            .encode(img.as_bytes(), img.width(), img.height(), expected.into())
            .ok()?;
        // Never trade quality for a negligible saving on an individual image.
        ((bytes.len() as u64) * 100 < self.length * 95).then_some((
            bytes,
            img.width(),
            img.height(),
        ))
    }
}

fn pictures(meta: &Value) -> Result<(usize, Vec<Picture>)> {
    let objects = objects(meta)?;
    // A soft mask can itself look like an ordinary grayscale scan.
    let masks: HashSet<_> = objects
        .values()
        .flat_map(|o| {
            let d = &o["stream"]["dict"];
            ["/SMask", "/Mask"]
                .into_iter()
                .filter_map(move |k| d[k].as_str().map(|r| format!("obj:{r}")))
        })
        .collect();
    let mut total = 0;
    let mut items = vec![];
    for (key, obj) in objects {
        let d = &obj["stream"]["dict"];
        if d["/Subtype"] == "/Image" {
            total += 1;
            if !masks.contains(key)
                && let Some(pic) = Picture::parse(meta, key, d)
            {
                items.push(pic)
            }
        }
    }
    Ok((total, items))
}

impl Document {
    pub(super) fn metadata(&self, cancel: &AtomicBool) -> Result<Arc<Value>> {
        self.unchanged()?;
        check(cancel)?;
        if let Some(cached) = self
            .metadata_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            return Ok(Arc::clone(cached));
        }
        let buf = run(
            self.qpdf()
                .args(["--json", "--json-key=qpdf", "--json-key=pages"])
                .arg(&self.path),
            192 << 20,
            cancel,
            120,
            COMPLEX,
        )?;
        let raw_len = buf.len();
        let meta = Arc::new(parse(&buf)?);
        drop(buf);
        if meta["pages"].as_array().ok_or(INVALID)?.len() != self.pages as usize {
            return Err(INVALID.into());
        }
        if raw_len <= 32 << 20 {
            *self
                .metadata_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&meta));
        }
        Ok(meta)
    }

    pub fn analyze(&self, cancel: &AtomicBool) -> Result<Analysis> {
        self.editable()?;
        let meta = self.metadata(cancel)?;
        let (images, mut pics) = pictures(&meta)?;
        let mut result = Analysis {
            images,
            eligible: pics.len(),
            recommended: Profile::Lossless,
            estimates: vec![],
        };
        let Some(first) = pics.first() else {
            // A small structural trial gives text-only documents a useful
            // estimate too. Never perform a full write on large inputs here.
            if self.bytes <= 8 << 20 && self.pages <= 500 {
                let probe = workspace::file().map_err(|_| SPACE)?;
                space(workspace::root().as_path(), self.bytes)?;
                run(
                    self.qpdf().args(OPTIMIZE).arg(&self.path).arg(probe.path()),
                    1024,
                    cancel,
                    60,
                    WRITE_ERROR,
                )?;
                let bytes = probe.as_file().metadata().map_err(|_| WRITE_ERROR)?.len();
                if bytes > 0 && bytes < self.bytes {
                    result.estimates.push(Estimate {
                        profile: Profile::Lossless,
                        bytes,
                    });
                }
                self.unchanged()?;
            }
            return Ok(result);
        };
        let bytes: u64 = pics.iter().map(|p| p.length).sum();
        let same = pics.iter().all(|p| {
            (p.width, p.height, p.gray, p.jpeg)
                == (first.width, first.height, first.gray, first.jpeg)
        });
        // Forecast only if the pages have the same kind of full-size image,
        // with little non-image payload and no unexplained image resources.
        let uniform = same
            && images == pics.len()
            && bytes <= self.bytes
            && bytes > self.bytes * 9 / 10
            && pics.len() == self.pages as usize
            && meta["pages"]
                .as_array()
                .unwrap()
                .iter()
                .all(|p| p["images"].as_array().is_some_and(|a| a.len() == 1));
        pics.sort_by_key(|p| p.length);
        let mut sums = [0u64; 3];
        let mut low = [1f64; 3];
        let mut high = [0f64; 3];
        let mut sampled = 0;
        let n = pics.len().min(3);
        for i in 0..n {
            check(cancel)?;
            let p = &pics[i * (pics.len() - 1) / (n - 1).max(1)];
            let Some(img) = p.decode(self, cancel) else {
                check(cancel)?;
                return Ok(result);
            };
            sampled += p.length;
            for (j, profile) in PROFILES.iter().enumerate() {
                check(cancel)?;
                let len = p
                    .encode(&img, *profile)
                    .map_or(p.length, |(b, _, _)| b.len() as u64);
                sums[j] += len;
                let ratio = len as f64 / p.length as f64;
                low[j] = low[j].min(ratio);
                high[j] = high[j].max(ratio);
            }
        }
        self.unchanged()?;
        check(cancel)?;
        if uniform {
            for (j, profile) in PROFILES.iter().enumerate() {
                if (pics.len() <= 3 || high[j] - low[j] <= 0.12)
                    && sums[j] < sampled
                    && let Some(est) = estimate_scan(bytes, sampled, sums[j])
                {
                    result.estimates.push(Estimate {
                        profile: *profile,
                        bytes: self.bytes - bytes + est,
                    });
                }
            }
        }
        if bytes > self.bytes / 3 && sums[0] * 10 < sampled * 9 {
            result.recommended = Profile::Detail
        }
        if uniform
            && sums[1] * 10 < sampled * 8
            && sums[0] * 10 > sums[1] * 11
            && high[1] - low[1] <= 0.12
        {
            result.recommended = Profile::Balanced
        }
        Ok(result)
    }

    pub fn prepare(
        &self,
        task: Task,
        rotation: &Rotation,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<Prepared> {
        self.editable()?;
        rotation.arguments(self.pages)?;
        let limit = if let Task::Target { bytes } = task {
            if bytes == 0 {
                return Err("Choose a positive size.".into());
            }
            if self.bytes <= bytes {
                return Err("Your original already fits this limit.".into());
            }
            Some(bytes)
        } else {
            None
        };
        let workspace = workspace::directory().map_err(|_| SPACE)?;
        let root = workspace.path();
        space(root, self.bytes)?;
        stage("Reading PDF structure");
        let meta = self.metadata(cancel)?;
        let (_, pics) = pictures(&meta)?;
        let profiles = match task {
            Task::Compress { profile } => vec![profile],
            Task::Target { .. } if !pics.is_empty() => vec![
                Profile::Lossless,
                Profile::Detail,
                Profile::Balanced,
                Profile::Compact,
            ],
            _ => vec![Profile::Lossless],
        };
        // These change how pages look, so a larger file is fine.
        let layout = matches!(task, Task::Resize { .. } | Task::Crop(_) | Task::Number(_));
        let mut best = None;
        let mut smallest = self.bytes;
        for (i, mut profile) in profiles.into_iter().enumerate() {
            check(cancel)?;
            self.unchanged()?;
            space(root, self.bytes)?;
            let dir = tempfile::tempdir_in(root).map_err(|_| SPACE)?;
            let mut updates = json!({});
            if let Task::Resize { width, height } = task {
                stage("Fitting pages");
                resize::fit(
                    self,
                    &meta,
                    &mut updates,
                    dir.path(),
                    (width, height),
                    cancel,
                )?;
            } else if let Task::Crop(crop) = &task {
                stage("Cropping pages");
                crop::apply(self, &meta, &mut updates, crop, cancel)?;
            } else if let Task::Number(numbers) = &task {
                stage("Adding page numbers");
                updates = numbers.draw(self, &meta, rotation, cancel)?;
            } else if profile != Profile::Lossless {
                for (idx, pic) in pics.iter().enumerate() {
                    check(cancel)?;
                    stage(&format!(
                        "{profile:?} · Image {} of {}",
                        idx + 1,
                        pics.len()
                    ));
                    let Some(img) = pic.decode(self, cancel) else {
                        continue;
                    };
                    check(cancel)?;
                    if let Some((bytes, w, h)) = pic.encode(&img, profile) {
                        let file = dir.path().join(format!("{idx}.jpg"));
                        fs::write(&file, bytes).map_err(|_| SPACE)?;
                        let mut dict = meta["qpdf"][1][&pic.key]["stream"]["dict"].clone();
                        dict.as_object_mut().unwrap().remove("/Length");
                        dict["/Filter"] = json!("/DCTDecode");
                        dict["/Width"] = json!(w);
                        dict["/Height"] = json!(h);
                        updates[&pic.key] = json!({"stream":{"dict":dict,"datafile":file.to_str().ok_or(WRITE_ERROR)?}});
                    }
                }
                if updates.as_object().unwrap().is_empty() {
                    check(cancel)?;
                    if i > 0 {
                        continue;
                    }
                    // This pass can only apply structural optimizations.
                    profile = Profile::Lossless;
                }
            }
            stage(if layout {
                "Writing the new pages"
            } else {
                match profile {
                    Profile::Lossless => "Optimizing PDF structure",
                    _ => "Writing compressed PDF",
                }
            });
            let path = root.join(format!("{i}.pdf"));
            let mut cmd = self.qpdf();
            let _args = self.rotations(&mut cmd, rotation)?;
            if !updates.as_object().unwrap().is_empty() {
                let patch = dir.path().join("patch.json");
                let out = File::create(&patch).map_err(|_| SPACE)?;
                serde_json::to_writer(out, &json!({"qpdf":[meta["qpdf"][0],updates]}))
                    .map_err(|_| SPACE)?;
                let mut arg = OsStr::new("--update-from-json=").to_os_string();
                arg.push(patch);
                cmd.arg(arg);
            }
            space(root, self.bytes)?;
            cmd.args(OPTIMIZE);
            run(
                cmd.arg(&self.path).arg(&path),
                1024,
                cancel,
                3600,
                WRITE_ERROR,
            )?;
            drop(dir);
            let size = fs::metadata(&path).map_err(|_| WRITE_ERROR)?.len();
            if !layout && size >= smallest {
                fs::remove_file(path).map_err(|_| WRITE_ERROR)?;
                continue;
            }
            stage("Checking every page");
            self.validate(&path, cancel)?;
            if let Some((old, _)) = best.replace((path, profile)) {
                fs::remove_file(old).map_err(|_| WRITE_ERROR)?;
            }
            smallest = size;
            if limit.is_none_or(|max| size <= max) {
                break;
            }
        }
        let (path, profile) = best.ok_or(if limit.is_some() {
            "The limit is out of reach. None of the settings reduced the original size."
        } else {
            NO_GAIN
        })?;
        let pdf = self.version(path, workspace, cancel)?;
        if let Task::Resize { width, height } = task {
            resize::verify(&*pdf.metadata(cancel)?, width, height)?;
        }
        self.unchanged()?;
        check(cancel)?;
        Ok(Prepared {
            pdf: pdf.into(),
            profile: (!layout).then_some(profile),
            limit,
        })
    }
}

impl Prepared {
    pub fn save(&self, source: &Document, dest: &Path, cancel: &AtomicBool) -> Result<u64> {
        self.pdf.unchanged()?;
        source.export(dest, cancel, |path| {
            check_destination_space(path, self.pdf.bytes)?;
            check(cancel)?;
            if self.pdf.bytes <= 64 << 20 {
                let copied = fs::copy(&self.pdf.path, path).map_err(|_| WRITE_ERROR)?;
                self.pdf.unchanged()?;
                if copied != self.pdf.bytes {
                    return Err(WRITE_ERROR.into());
                }
                return Ok(());
            }
            let mut input = File::open(&self.pdf.path).map_err(|_| WRITE_ERROR)?;
            let mut output = File::create(path).map_err(|_| WRITE_ERROR)?;
            let mut buf = vec![0; 4 << 20];
            loop {
                check(cancel)?;
                let n = input.read(&mut buf).map_err(|_| WRITE_ERROR)?;
                if n == 0 {
                    break;
                }
                output.write_all(&buf[..n]).map_err(|_| WRITE_ERROR)?;
            }
            self.pdf.unchanged()?;
            if output.metadata().map_err(|_| WRITE_ERROR)?.len() != self.pdf.bytes {
                return Err(WRITE_ERROR.into());
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn jpeg_components_match_pdf_color_space_after_resizing() {
        for gray in [true, false] {
            let p = Picture {
                key: String::new(),
                number: String::new(),
                gray,
                width: 1360,
                height: 260,
                jpeg: false,
                length: 400000,
            };
            let img = if gray {
                DynamicImage::new_luma8(p.width, p.height)
            } else {
                DynamicImage::new_rgb8(p.width, p.height)
            };
            let (bytes, w, h) = p.encode(&img, Profile::Compact).unwrap();
            assert_eq!(w, 1320);
            let decoded = JpegDecoder::new(Cursor::new(bytes)).unwrap();
            assert_eq!(decoded.color_type(), img.color());
            assert_eq!(decoded.dimensions(), (w, h));
        }
    }
}

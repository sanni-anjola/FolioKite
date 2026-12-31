//! qpdf JSON carries dictionaries and references only. Image data goes through
//! one bounded pipe at a time, then disk-backed stream replacements.
use super::*;
use fast_image_resize::{self as fir, PixelType};
use foliokite_core::{Profile, estimate_scan};
use image::{
    DynamicImage, GrayImage, ImageDecoder, RgbImage,
    codecs::jpeg::{JpegDecoder, JpegEncoder},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, io::Cursor, sync::Arc};

pub(super) mod crop;
pub(super) mod resize;
const COMPLEX: &str = "This PDF is too complex for this tool. You can still view and rotate it.";
/// JSON that is cheap to keep in memory while a document is open. A thousand
/// pages of text take less than a quarter of this. Parsed, it takes several
/// times as much, so larger ones are read again when a tool needs them.
pub(super) const SMALL: u64 = 4 << 20;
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
        // DynamicImage implements GenericImageView with RGBA pixels even
        // for grayscale buffers. Preserve the PDF's exact channel count.
        let expected = if self.gray {
            image::ColorType::L8
        } else {
            image::ColorType::Rgb8
        };
        if src.color() != expected {
            return None;
        }
        let (w, h) = (src.width(), src.height());
        let resized;
        let (pixels, out_w, out_h) = if w.max(h) > edge {
            let ratio = f64::from(edge) / f64::from(w.max(h));
            let nw = ((f64::from(w) * ratio).round() as u32).max(1);
            let nh = ((f64::from(h) * ratio).round() as u32).max(1);
            let pixel_type = if self.gray {
                PixelType::U8
            } else {
                PixelType::U8x3
            };
            let src_view = fir::images::ImageRef::new(w, h, src.as_bytes(), pixel_type).ok()?;
            let mut dst = fir::images::Image::new(nw, nh, pixel_type);
            let options = fir::ResizeOptions::new()
                .resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::Bilinear));
            fir::Resizer::new()
                .resize(&src_view, &mut dst, &options)
                .ok()?;
            resized = dst.into_vec();
            (resized.as_slice(), nw, nh)
        } else {
            (src.as_bytes(), w, h)
        };
        let mut bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut bytes, quality)
            .encode(pixels, out_w, out_h, expected.into())
            .ok()?;
        // Never trade quality for a negligible saving on an individual image.
        ((bytes.len() as u64) * 100 < self.length * 95).then_some((bytes, out_w, out_h))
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

struct EncodedImage {
    idx: usize,
    file: PathBuf,
    width: u32,
    height: u32,
    saved: u64,
}

fn sample_picture(doc: &Document, pic: &Picture, cancel: &AtomicBool) -> Option<(u64, [u64; 3])> {
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    let img = pic.decode(doc, cancel)?;
    let mut lens = [0u64; 3];
    for (j, profile) in PROFILES.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return None;
        }
        lens[j] = pic
            .encode(&img, *profile)
            .map_or(pic.length, |(b, _, _)| b.len() as u64);
    }
    Some((pic.length, lens))
}

fn encode_one(
    doc: &Document,
    pic: &Picture,
    idx: usize,
    profiles: &[Profile],
    dir: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<(usize, EncodedImage)>> {
    check(cancel)?;
    let Some(img) = pic.decode(doc, cancel) else {
        check(cancel)?;
        return Ok(vec![]);
    };
    let mut entries = Vec::with_capacity(profiles.len());
    for (p_idx, &profile) in profiles.iter().enumerate() {
        check(cancel)?;
        if let Some((bytes, width, height)) = pic.encode(&img, profile) {
            let saved = pic.length.saturating_sub(bytes.len() as u64);
            let file = dir.join(format!("{p_idx}-{idx}.jpg"));
            fs::write(&file, bytes).map_err(|_| SPACE)?;
            entries.push((
                p_idx,
                EncodedImage {
                    idx,
                    file,
                    width,
                    height,
                    saved,
                },
            ));
        }
    }
    Ok(entries)
}

fn encode_images(
    doc: &Document,
    pics: &[Picture],
    profiles: &[Profile],
    dir: &Path,
    label: &str,
    cancel: &AtomicBool,
    stage: &impl Fn(&str),
) -> Result<Vec<Vec<EncodedImage>>> {
    use std::sync::{atomic::AtomicUsize, mpsc};
    let mut out: Vec<Vec<EncodedImage>> = (0..profiles.len()).map(|_| Vec::new()).collect();
    if pics.is_empty() {
        return Ok(out);
    }
    if pics.len() == 1 {
        check(cancel)?;
        stage(&format!("{label} · Image 1 of 1"));
        check(cancel)?;
        for (p_idx, entry) in encode_one(doc, &pics[0], 0, profiles, dir, cancel)? {
            out[p_idx].push(entry);
        }
        return Ok(out);
    }
    check(cancel)?;
    stage(&format!("{label} · Image 1 of {}", pics.len()));
    check(cancel)?;
    let workers = (thread::available_parallelism().map_or(2, usize::from) / 2)
        .clamp(1, 4)
        .min(pics.len());
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let (tx, rx) = mpsc::channel();
    let mut error: Option<String> = None;
    thread::scope(|scope| {
        for _ in 0..workers {
            let tx = tx.clone();
            let next = &next;
            let failed = &failed;
            scope.spawn(move || {
                loop {
                    if cancel.load(Ordering::Relaxed) || failed.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    if idx >= pics.len() {
                        break;
                    }
                    let res = encode_one(doc, &pics[idx], idx, profiles, dir, cancel);
                    if res.is_err() {
                        failed.store(true, Ordering::Relaxed);
                    }
                    if tx.send(res).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        let mut done = 0usize;
        for msg in rx {
            match msg {
                Ok(entries) => {
                    for (p_idx, entry) in entries {
                        out[p_idx].push(entry);
                    }
                    done += 1;
                    stage(&format!(
                        "{label} · Image {} of {}",
                        done.min(pics.len()),
                        pics.len()
                    ));
                    if cancel.load(Ordering::Relaxed) {
                        failed.store(true, Ordering::Relaxed);
                        error = Some("Cancelled".into());
                        break;
                    }
                }
                Err(e) => {
                    failed.store(true, Ordering::Relaxed);
                    error.get_or_insert(e);
                    break;
                }
            }
        }
    });
    if let Some(e) = error {
        return Err(e);
    }
    check(cancel)?;
    for list in &mut out {
        list.sort_by_key(|e| e.idx);
    }
    Ok(out)
}

fn build_image_updates(meta: &Value, pics: &[Picture], encoded: &[EncodedImage]) -> Result<Value> {
    let mut updates = json!({});
    for item in encoded {
        let pic = &pics[item.idx];
        let mut dict = meta["qpdf"][1][&pic.key]["stream"]["dict"].clone();
        dict.as_object_mut().unwrap().remove("/Length");
        dict["/Filter"] = json!("/DCTDecode");
        dict["/Width"] = json!(item.width);
        dict["/Height"] = json!(item.height);
        updates[&pic.key] = json!({
            "stream": {
                "dict": dict,
                "datafile": item.file.to_str().ok_or(WRITE_ERROR)?
            }
        });
    }
    Ok(updates)
}

impl Document {
    pub(super) fn metadata(&self, cancel: &AtomicBool) -> Result<Arc<Value>> {
        self.metadata_within(192 << 20, cancel)
    }

    /// The same, but gives up when the structure takes more than `limit` bytes
    /// of JSON. qpdf stops as soon as its output is no longer read.
    pub(super) fn metadata_within(&self, limit: u64, cancel: &AtomicBool) -> Result<Arc<Value>> {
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
            limit,
            cancel,
            120,
            COMPLEX,
        )?;
        let small = buf.len() as u64 <= SMALL;
        let meta = Arc::new(parse(&buf)?);
        drop(buf);
        if meta["pages"].as_array().ok_or(INVALID)?.len() != self.pages as usize {
            return Err(INVALID.into());
        }
        if small {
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
        let n = pics.len().min(3);
        let sample_indices: Vec<_> = (0..n)
            .map(|i| i * (pics.len() - 1) / (n - 1).max(1))
            .collect();
        let sampled_results: Vec<Option<(u64, [u64; 3])>> = if n <= 1 {
            sample_indices
                .iter()
                .map(|&idx| sample_picture(self, &pics[idx], cancel))
                .collect()
        } else {
            thread::scope(|scope| {
                let jobs: Vec<_> = sample_indices
                    .iter()
                    .map(|&idx| {
                        let p = &pics[idx];
                        scope.spawn(move || sample_picture(self, p, cancel))
                    })
                    .collect();
                jobs.into_iter().map(|j| j.join().ok().flatten()).collect()
            })
        };
        check(cancel)?;
        let mut sums = [0u64; 3];
        let mut low = [1f64; 3];
        let mut high = [0f64; 3];
        let mut sampled = 0;
        for entry in sampled_results {
            let Some((orig, lens)) = entry else {
                check(cancel)?;
                return Ok(result);
            };
            sampled += orig;
            for j in 0..3 {
                sums[j] += lens[j];
                let ratio = lens[j] as f64 / orig as f64;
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
        // These change how pages look, so a larger file is fine.
        let layout = matches!(task, Task::Resize { .. } | Task::Crop(_) | Task::Number(_));
        let mut best = None;
        let mut smallest = self.bytes;
        let mut run_pass =
            |pass: usize, profile: Profile, updates: &Value, dir: &Path| -> Result<Option<u64>> {
                stage(if layout {
                    "Writing the new pages"
                } else {
                    match profile {
                        Profile::Lossless => "Optimizing PDF structure",
                        _ => "Writing compressed PDF",
                    }
                });
                let path = root.join(format!("{pass}.pdf"));
                let mut cmd = self.qpdf();
                let _args = self.rotations(&mut cmd, rotation)?;
                if !updates.as_object().unwrap().is_empty() {
                    let patch = dir.join(format!("patch-{pass}.json"));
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
                let size = fs::metadata(&path).map_err(|_| WRITE_ERROR)?.len();
                if !layout && size >= smallest {
                    fs::remove_file(path).map_err(|_| WRITE_ERROR)?;
                    return Ok(None);
                }
                stage("Checking every page");
                self.validate(&path, cancel)?;
                if let Some((old, _)) = best.replace((path, profile)) {
                    fs::remove_file(old).map_err(|_| WRITE_ERROR)?;
                }
                smallest = size;
                Ok(Some(size))
            };

        if matches!(task, Task::Target { .. }) && !pics.is_empty() {
            let max = limit.unwrap();
            check(cancel)?;
            self.unchanged()?;
            space(root, self.bytes)?;
            let empty = json!({});
            let lossless = run_pass(0, Profile::Lossless, &empty, root)?;
            if !lossless.is_some_and(|s| s <= max) {
                let base_size = lossless.unwrap_or(self.bytes);
                check(cancel)?;
                self.unchanged()?;
                space(root, self.bytes)?;
                let dir = tempfile::tempdir_in(root).map_err(|_| SPACE)?;
                let encoded = encode_images(
                    self,
                    &pics,
                    &PROFILES,
                    dir.path(),
                    "Compressing",
                    cancel,
                    &stage,
                )?;
                let savings: Vec<u64> = encoded
                    .iter()
                    .map(|items| items.iter().map(|e| e.saved).sum())
                    .collect();
                let slack = (base_size / 10).max(128 << 10);
                // Start at the least aggressive profile that could reach the
                // target; if none can, jump straight to the smallest one.
                let start = (0..PROFILES.len())
                    .find(|&j| {
                        !encoded[j].is_empty()
                            && base_size.saturating_sub(savings[j]) <= max.saturating_add(slack)
                    })
                    .or_else(|| {
                        (0..PROFILES.len())
                            .filter(|&j| !encoded[j].is_empty())
                            .max_by_key(|&j| savings[j])
                    });
                if let Some(first) = start {
                    for j in first..PROFILES.len() {
                        if encoded[j].is_empty() {
                            continue;
                        }
                        check(cancel)?;
                        self.unchanged()?;
                        let updates = build_image_updates(&meta, &pics, &encoded[j])?;
                        if run_pass(j + 1, PROFILES[j], &updates, dir.path())?
                            .is_some_and(|s| s <= max)
                        {
                            break;
                        }
                    }
                }
                drop(dir);
            }
        } else {
            let mut profile = match task {
                Task::Compress { profile } => profile,
                _ => Profile::Lossless,
            };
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
                let label = format!("{profile:?}");
                let mut encoded =
                    encode_images(self, &pics, &[profile], dir.path(), &label, cancel, &stage)?;
                updates = build_image_updates(&meta, &pics, &encoded.remove(0))?;
                if updates.as_object().unwrap().is_empty() {
                    check(cancel)?;
                    // This pass can only apply structural optimizations.
                    profile = Profile::Lossless;
                }
            }
            let _ = run_pass(0, profile, &updates, dir.path())?;
            drop(dir);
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
                // macOS also copies the time at which the result was prepared.
                return File::options()
                    .write(true)
                    .open(path)
                    .and_then(|file| file.set_modified(SystemTime::now()))
                    .map_err(|_| WRITE_ERROR.into());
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

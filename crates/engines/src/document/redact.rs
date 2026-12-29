//! Remove content for good. A page with a black box becomes one picture with
//! the boxes painted into its pixels, so no text, drawing or hidden layer from
//! that page is left to find. The copy starts as an empty PDF: only the pages
//! move over, without bookmarks, tags, attachments or document details. The
//! finished file is then read again and refused unless it proves all of that.
use super::optimize::{Prepared, resolve};
use super::*;
use flate2::{Compression, write::ZlibEncoder};
use image::{
    DynamicImage, ImageDecoder,
    codecs::{
        jpeg::{JpegDecoder, JpegEncoder},
        png::PngDecoder,
    },
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Cursor,
};

const BAD: &str = "A black box is outside its page. Remove it and draw it again.";
const PICTURE: &str = "Couldn’t turn a page into a picture. Nothing was saved.";
const UNSAFE: &str = "FolioKite couldn’t prove that the hidden content is gone, so it kept no copy. Try again with “Make every page a picture”.";
const PIXELS: u64 = 24_000_000;

/// A box on the displayed page before any turn made in the app, as fractions
/// of its width and height.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Area {
    pub page: u32,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Redaction {
    pub areas: Vec<Area>,
    /// Turn pages without a box into pictures as well.
    pub all: bool,
    /// Keep the comments on pages without a box. Their words and names can be
    /// what people want gone, so they stay only on request.
    #[serde(default)]
    pub comments: bool,
}

/// Reads a stream of the finished file, up to a number of bytes.
type Show<'a> = dyn Fn(&Value, &str, u64) -> Result<Vec<u8>> + 'a;
/// Pixels under a box, with every edge moved outward.
type Cover = [u32; 4];
impl Area {
    fn cover(&self, w: u32, h: u32) -> Cover {
        let low = |v: f64, max: u32| ((v * f64::from(max)).floor() - 1.).max(0.) as u32;
        let high = |v: f64, max: u32| ((v * f64::from(max)).ceil() + 1.).min(max.into()) as u32;
        [
            low(self.x, w),
            low(self.y, h),
            high(self.x + self.width, w),
            high(self.y + self.height, h),
        ]
    }
    fn valid(&self, pages: u32) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|n| n.is_finite() && *n >= 0.)
            && self.width > 0.
            && self.height > 0.
            && self.x + self.width <= 1.000_001
            && self.y + self.height <= 1.000_001
            && (1..=pages).contains(&self.page)
    }
}

struct Picture {
    file: PathBuf,
    dict: Value,
    /// The page in points, as people see it.
    size: [f64; 2],
    covers: Vec<Cover>,
}

pub struct Job {
    plan: Rotation,
    comments: bool,
    /// Pages whose picture must not show the comments that go.
    silent: BTreeSet<u32>,
    scratch: tempfile::TempDir,
    /// The pages that become pictures, with their size and boxes.
    todo: BTreeMap<u32, ([f64; 2], Vec<Area>)>,
    done: BTreeMap<u32, Picture>,
}

fn check(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    Ok(())
}

/// Annotations that show everything they hold. Others can carry files, scripts
/// or answers that nobody sees on the page.
const PLAIN: [&str; 14] = [
    "/Text",
    "/Highlight",
    "/Underline",
    "/Squiggly",
    "/StrikeOut",
    "/Ink",
    "/FreeText",
    "/Square",
    "/Circle",
    "/Line",
    "/Polygon",
    "/PolyLine",
    "/Caret",
    "/Popup",
];
fn annotations<'a>(meta: &'a Value, page: &'a Value) -> Vec<&'a Value> {
    resolve(meta, &page["/Annots"])
        .as_array()
        .map(|list| list.iter().collect())
        .unwrap_or_default()
}
/// Annotations that are part of the page itself, like the answers in a form.
/// Every other kind counts as a comment, also one that nobody has heard of.
const PAGE: [&str; 9] = [
    "/Widget",
    "/Link",
    "/Watermark",
    "/PrinterMark",
    "/TrapNet",
    "/Screen",
    "/Movie",
    "/3D",
    "/RichMedia",
];
fn is_comment(meta: &Value, annotation: &Value) -> bool {
    let kind = resolve(meta, annotation)["/Subtype"]
        .as_str()
        .unwrap_or_default();
    !PAGE.contains(&kind)
}
/// Whether a page may move over as it is.
fn portable(meta: &Value, page: &Value) -> bool {
    annotations(meta, page).into_iter().all(|a| {
        let a = resolve(meta, a);
        let kind = a["/Subtype"].as_str().unwrap_or_default();
        kind == "/Link" || kind == "/Stamp" || PLAIN.contains(&kind)
    })
}
/// Links inside the document name places by their headings, and lead nowhere in
/// the copy. Links to websites are part of what the page shows.
fn keep(meta: &Value, annotation: &Value, comments: bool) -> bool {
    let a = resolve(meta, annotation);
    // Invisible, hidden or not for the screen: nobody saw it before saving.
    if resolve(meta, &a["/F"])
        .as_u64()
        .is_some_and(|f| f & 0b10_0011 != 0)
    {
        return false;
    }
    if a["/Subtype"] != "/Link" {
        return comments;
    }
    a["/Dest"].is_null() && {
        let action = resolve(meta, &a["/A"]);
        action["/S"] == "/URI" && action["/Next"].is_null()
    }
}

impl Document {
    /// Returns the pages to feed with `picture`, in order.
    pub fn start_redaction(
        &self,
        redaction: Redaction,
        plan: Rotation,
        cancel: &AtomicBool,
    ) -> Result<(Job, Vec<u32>)> {
        self.editable()?;
        if self.repaired || self.is_image() {
            return Err("Open an undamaged PDF to redact it.".into());
        }
        plan.arguments(self.pages)?;
        if redaction.areas.is_empty() || redaction.areas.len() > 20_000 {
            return Err("Mark what to remove first.".into());
        }
        let mut areas = BTreeMap::<u32, Vec<Area>>::new();
        for area in redaction.areas {
            if !area.valid(self.pages) {
                return Err(BAD.into());
            }
            areas.entry(area.page).or_default().push(area);
        }
        let meta = self.metadata(cancel)?;
        let root = resolve(&meta, &meta["qpdf"][1]["trailer"]["value"]["/Root"]);
        // Without its list of layers, a page would show the ones it hides.
        let all = redaction.all || !root["/OCProperties"].is_null();
        let mut todo = BTreeMap::new();
        let mut silent = BTreeSet::new();
        for (i, page) in meta["pages"].as_array().ok_or(INVALID)?.iter().enumerate() {
            let n = i as u32 + 1;
            let boxes = areas.remove(&n);
            let dict = resolve(&meta, &page["object"]);
            if all || boxes.is_some() || !portable(&meta, dict) {
                if (boxes.is_some() || !redaction.comments)
                    && annotations(&meta, dict)
                        .into_iter()
                        .any(|a| is_comment(&meta, a))
                {
                    silent.insert(n);
                }
                let g = Geometry::new(&meta, page, 0)?;
                let (w, h) = (g.w * g.unit, g.h * g.unit);
                let size = if g.turns % 2 == 0 { [w, h] } else { [h, w] };
                todo.insert(n, (size, boxes.unwrap_or_default()));
            }
        }
        let pages = todo.keys().copied().collect();
        let job = Job {
            plan,
            comments: redaction.comments,
            silent,
            scratch: workspace::directory().map_err(|_| WRITE_ERROR)?,
            todo,
            done: BTreeMap::new(),
        };
        Ok((job, pages))
    }

    pub fn is_redacted_copy(&self) -> bool {
        self.redacted
    }
}

fn paint<P: image::Pixel<Subpixel = u8>>(
    image: &mut image::ImageBuffer<P, Vec<u8>>,
    [x, y, r, b]: Cover,
) {
    for row in y..b {
        for column in x..r {
            image.get_pixel_mut(column, row).channels_mut().fill(0);
        }
    }
}

impl Job {
    /// The page to make a picture of. Comments that go leave it here, because
    /// nothing can take their words out of the pixels afterwards.
    pub fn page(&self, doc: &Document, n: u32, cancel: &AtomicBool) -> Result<Vec<u8>> {
        let whole = doc.for_render(n, cancel)?;
        if !self.silent.contains(&n) {
            return Ok(whole);
        }
        let from = self.scratch.path().join("page.pdf");
        fs::write(&from, whole).map_err(|_| WRITE_ERROR)?;
        let read = |path: &Path| -> Result<Value> {
            let raw = run(
                Command::new(&doc.engine)
                    .args(["--json", "--json-key=qpdf", "--json-key=pages"])
                    .arg(path),
                8 << 20,
                cancel,
                90,
                PICTURE,
            )?;
            serde_json::from_slice(&raw).map_err(|_| PICTURE.into())
        };
        let meta = read(&from)?;
        let id = meta["pages"][0]["object"].as_str().ok_or(PICTURE)?;
        let mut dict = resolve(&meta, &meta["pages"][0]["object"]).clone();
        let rest: Vec<_> = annotations(&meta, &dict)
            .into_iter()
            .filter(|a| !is_comment(&meta, a))
            .cloned()
            .collect();
        dict.as_object_mut()
            .ok_or(PICTURE)?
            .insert("/Annots".into(), Value::Array(rest));
        let mut patch = Map::new();
        patch.insert(format!("obj:{id}"), json!({"value": dict}));
        let input = self.scratch.path().join("page.json");
        self.write(&input, &json!({"qpdf": [meta["qpdf"][0], patch]}))?;
        let to = self.scratch.path().join("silent.pdf");
        let mut update = OsStr::new("--update-from-json=").to_os_string();
        update.push(&input);
        run(
            Command::new(&doc.engine).arg(update).args([&from, &to]),
            1024,
            cancel,
            90,
            PICTURE,
        )?;
        let meta = read(&to)?;
        let dict = resolve(&meta, &meta["pages"][0]["object"]);
        if !dict.is_object()
            || annotations(&meta, dict)
                .into_iter()
                .any(|a| is_comment(&meta, a))
        {
            return Err(PICTURE.into());
        }
        fs::read(&to).map_err(|_| PICTURE.into())
    }

    /// The page as people see it, before any turn made in the app. The boxes
    /// are painted here, whatever the picture already shows.
    pub fn picture(
        &mut self,
        doc: &Document,
        n: u32,
        png: &[u8],
        cancel: &AtomicBool,
    ) -> Result<()> {
        check(cancel)?;
        doc.unchanged()?;
        let (size, areas) = self.todo.get(&n).ok_or(PICTURE)?;
        if png.len() > 100 << 20 {
            return Err(PICTURE.into());
        }
        let decoder = PngDecoder::new(Cursor::new(png)).map_err(|_| PICTURE)?;
        let (w, h) = decoder.dimensions();
        let ratio = f64::from(w) / f64::from(h) / (size[0] / size[1]);
        // A pixel either way comes from rounding the page to whole pixels.
        let slack = 1.5 / f64::from(w.min(h).max(1)) + 0.001;
        if w.min(h) == 0
            || u64::from(w) * u64::from(h) > PIXELS
            || decoder.total_bytes() > PIXELS * 4
            || (ratio - 1.).abs() > slack
        {
            return Err(PICTURE.into());
        }
        let mut image = DynamicImage::from_decoder(decoder)
            .map_err(|_| PICTURE)?
            .into_rgb8();
        let covers: Vec<_> = areas.iter().map(|a| a.cover(w, h)).collect();
        for &cover in &covers {
            paint(&mut image, cover);
        }
        check(cancel)?;
        let gray = image.pixels().all(|p| p[0] == p[1] && p[1] == p[2]);
        let image = if gray {
            DynamicImage::ImageLuma8(DynamicImage::ImageRgb8(image).into_luma8())
        } else {
            DynamicImage::ImageRgb8(image)
        };
        let mut flat = ZlibEncoder::new(Vec::new(), Compression::default());
        flat.write_all(image.as_bytes()).map_err(|_| WRITE_ERROR)?;
        let flat = flat.finish().map_err(|_| WRITE_ERROR)?;
        check(cancel)?;
        // Letters stay sharp without loss. Photos and scans need JPEG to keep
        // the copy at a sensible size.
        let mut photo = Vec::new();
        if flat.len() > 600_000 {
            JpegEncoder::new_with_quality(&mut photo, 90)
                .encode(image.as_bytes(), w, h, image.color().into())
                .map_err(|_| PICTURE)?;
        }
        let jpeg = !photo.is_empty() && photo.len() * 2 < flat.len();
        let file = self.scratch.path().join(format!("{n}.pixels"));
        fs::write(&file, if jpeg { &photo } else { &flat }).map_err(|_| WRITE_ERROR)?;
        let dict = json!({
            "/Type": "/XObject", "/Subtype": "/Image", "/Width": w, "/Height": h,
            "/BitsPerComponent": 8,
            "/ColorSpace": if gray { "/DeviceGray" } else { "/DeviceRGB" },
            "/Filter": if jpeg { "/DCTDecode" } else { "/FlateDecode" },
        });
        let size = *size;
        self.done.insert(
            n,
            Picture {
                file,
                dict,
                size,
                covers,
            },
        );
        Ok(())
    }

    pub fn finish(
        self,
        doc: &Document,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<Prepared> {
        check(cancel)?;
        if self.todo.keys().ne(self.done.keys()) || self.done.is_empty() {
            return Err(PICTURE.into());
        }
        doc.unchanged()?;
        stage("Building the redacted copy");
        let root = self.scratch.path();
        let pictures = root.join("pictures.pdf");
        self.bind(doc, &pictures, cancel)?;
        let joined = root.join("joined.pdf");
        self.join(doc, &pictures, &joined, cancel)?;
        doc.unchanged()?;
        let path = root.join("redacted.pdf");
        self.clean(doc, &joined, &path, cancel)?;
        stage("Checking that the content is gone");
        doc.validate(&path, cancel)?;
        let pdf = Document::open(doc.engine.clone(), path, cancel)?;
        self.verify(&pdf, cancel)?;
        drop(pdf);
        doc.unchanged()?;
        check(cancel)?;
        for item in fs::read_dir(root).map_err(|_| WRITE_ERROR)? {
            let file = item.map_err(|_| WRITE_ERROR)?.path();
            if file.file_name() != Some(OsStr::new("redacted.pdf")) {
                fs::remove_file(file).map_err(|_| WRITE_ERROR)?;
            }
        }
        let mut pdf = doc.version(root.join("redacted.pdf"), self.scratch, cancel)?;
        pdf.redacted = true;
        Ok(Prepared {
            pdf: pdf.into(),
            profile: None,
            limit: None,
        })
    }

    /// One PDF with a page for every picture. qpdf reads the pixels from disk.
    fn bind(&self, doc: &Document, path: &Path, cancel: &AtomicBool) -> Result<()> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let mut objects = Map::new();
        let mut kids = vec![];
        for (i, picture) in self.done.values().enumerate() {
            let [page, content, image] = [0, 1, 2].map(|k| format!("{} 0 R", 3 + i * 3 + k));
            let [w, h] = picture.size;
            objects.insert(
                format!("obj:{page}"),
                json!({"value": {"/Type": "/Page", "/Parent": "2 0 R", "/MediaBox": [0, 0, w, h],
                    "/Contents": content, "/Resources": {"/XObject": {"/Page": image}}}}),
            );
            objects.insert(
                format!("obj:{content}"),
                json!({"stream": {"dict": {}, "data": STANDARD.encode(drawing(picture.size))}}),
            );
            objects.insert(
                format!("obj:{image}"),
                json!({"stream": {"dict": picture.dict,
                    "datafile": picture.file.to_str().ok_or(WRITE_ERROR)?}}),
            );
            kids.push(page);
        }
        let last = 2 + kids.len() * 3;
        objects.insert(
            "obj:1 0 R".into(),
            json!({"value": {"/Type": "/Catalog", "/Pages": "2 0 R"}}),
        );
        objects.insert(
            "obj:2 0 R".into(),
            json!({"value": {"/Type": "/Pages", "/Count": kids.len(), "/Kids": kids}}),
        );
        objects.insert(
            "trailer".into(),
            json!({"value": {"/Root": "1 0 R", "/Size": last + 1}}),
        );
        let input = self.scratch.path().join("pictures.json");
        self.write(
            &input,
            &json!({"qpdf": [{"jsonversion": 2, "pdfversion": "1.7", "maxobjectid": last,
                "pushedinheritedpageresources": false, "calledgetallpages": false}, objects]}),
        )?;
        run(
            Command::new(&doc.engine)
                .args(["--json-input", "--decode-level=none"])
                .args([&input, path]),
            1024,
            cancel,
            3600,
            WRITE_ERROR,
        )?;
        Ok(())
    }

    /// Take the other pages from the original, without what they don't use.
    fn join(
        &self,
        doc: &Document,
        pictures: &Path,
        path: &Path,
        cancel: &AtomicBool,
    ) -> Result<()> {
        let mut args = workspace::file().map_err(|_| WRITE_ERROR)?;
        let text = |p: &Path| -> Result<String> {
            Ok(p.to_str()
                .filter(|s| !s.contains(['\n', '\r']))
                .ok_or("Rename this file before redacting it.")?
                .to_owned())
        };
        let (source, pictures) = (text(&doc.path)?, text(pictures)?);
        let mut taken = 0;
        let mut n = 1;
        while n <= doc.pages {
            let drawn = self.done.contains_key(&n);
            let from = n;
            while n < doc.pages && self.done.contains_key(&(n + 1)) == drawn {
                n += 1;
            }
            if drawn {
                let count = n - from + 1;
                writeln!(args, "{pictures}\n{}-{}", taken + 1, taken + count)
                    .map_err(|_| WRITE_ERROR)?;
                taken += count;
            } else {
                writeln!(args, "{source}\n{from}-{n}").map_err(|_| WRITE_ERROR)?;
            }
            n += 1;
        }
        writeln!(args, "--").map_err(|_| WRITE_ERROR)?;
        args.flush().map_err(|_| WRITE_ERROR)?;
        let mut list = OsStr::new("@").to_os_string();
        list.push(args.path());
        // Without tolerance for warnings: a page that qpdf can't read keeps
        // resources that it no longer uses.
        run(
            Command::new(&doc.engine)
                .args([
                    "--remove-unreferenced-resources=yes",
                    "--decode-level=none",
                    "--empty",
                    "--pages",
                ])
                .arg(list)
                .arg(path),
            1024,
            cancel,
            3600,
            UNSAFE,
        )?;
        Ok(())
    }

    /// Drop everything that a page brings along unseen.
    fn clean(&self, doc: &Document, from: &Path, to: &Path, cancel: &AtomicBool) -> Result<()> {
        let joined = Document::open_reader(doc.engine.clone(), from.to_owned(), cancel)?;
        if joined.pages != doc.pages {
            return Err(UNSAFE.into());
        }
        let meta = joined.metadata(cancel)?;
        let objects = meta["qpdf"][1].as_object().ok_or(INVALID)?;
        let trailer = &meta["qpdf"][1]["trailer"]["value"];
        let root = trailer["/Root"].as_str().ok_or(INVALID)?;
        let mut patch = json!({});
        for (key, object) in objects {
            let stream = object["stream"]["dict"].is_object();
            let dict = if stream {
                &object["stream"]["dict"]
            } else {
                &object["value"]
            };
            let mut dict = dict.clone();
            if strip(&mut dict) {
                patch[key] = if stream {
                    dict.as_object_mut().ok_or(INVALID)?.remove("/Length");
                    json!({"stream": {"dict": dict}})
                } else {
                    json!({"value": dict})
                };
            }
        }
        for page in meta["pages"].as_array().ok_or(INVALID)? {
            let key = format!("obj:{}", page["object"].as_str().ok_or(INVALID)?);
            let mut dict = match &patch[&key]["value"] {
                Value::Null => objects[&key]["value"].clone(),
                changed => changed.clone(),
            };
            if dict["/Annots"].is_null() {
                continue;
            }
            let kept: Vec<_> = annotations(&meta, &dict)
                .into_iter()
                .filter(|a| keep(&meta, a, self.comments))
                .cloned()
                .collect();
            let fields = dict.as_object_mut().ok_or(INVALID)?;
            fields.remove("/Annots");
            if !kept.is_empty() {
                fields.insert("/Annots".into(), Value::Array(kept));
            }
            patch[key] = json!({"value": dict});
        }
        patch[format!("obj:{root}")] = json!({"value": {"/Type": "/Catalog", "/Pages": objects[&format!("obj:{root}")]["value"]["/Pages"]}});
        let input = self.scratch.path().join("clean.json");
        self.write(&input, &json!({"qpdf": [meta["qpdf"][0], patch]}))?;
        let mut update = OsStr::new("--update-from-json=").to_os_string();
        update.push(&input);
        let mut cmd = Command::new(&doc.engine);
        let _angles = doc.rotations(&mut cmd, &self.plan)?;
        run(
            cmd.arg(update)
                .args(["--decode-level=none", "--object-streams=disable"])
                .args([from, to]),
            1024,
            cancel,
            3600,
            WRITE_ERROR,
        )?;
        Ok(())
    }

    /// Read the finished file as a stranger would. Any doubt refuses the copy.
    fn verify(&self, pdf: &Document, cancel: &AtomicBool) -> Result<()> {
        let unsafe_copy = || -> String { UNSAFE.into() };
        if pdf.repaired || pdf.is_image() {
            return Err(UNSAFE.into());
        }
        let raw = run(
            pdf.qpdf()
                .args(["--json", "--json-key=qpdf", "--json-key=pages"])
                .arg(&pdf.path),
            192 << 20,
            cancel,
            120,
            UNSAFE,
        )?;
        let meta: Value = serde_json::from_slice(&raw).map_err(|_| UNSAFE)?;
        drop(raw);
        let objects = meta["qpdf"][1].as_object().ok_or(UNSAFE)?;
        let pages = meta["pages"].as_array().ok_or(UNSAFE)?;
        let only = |v: &Value, allowed: &[&str]| {
            v.as_object()
                .is_some_and(|d| d.keys().all(|k| allowed.contains(&k.as_str())))
        };
        let trailer = &objects["trailer"]["value"];
        if !only(trailer, &["/Root", "/Size", "/ID"])
            || !only(resolve(&meta, &trailer["/Root"]), &["/Type", "/Pages"])
            || pages.len() != pdf.pages as usize
        {
            return Err(UNSAFE.into());
        }
        // No page may hide outside the page tree, and nothing may carry notes
        // about the original.
        let listed: BTreeSet<_> = pages.iter().filter_map(|p| p["object"].as_str()).collect();
        for (key, object) in objects {
            let dict = if object["stream"].is_object() {
                &object["stream"]["dict"]
            } else {
                &object["value"]
            };
            let id = key.strip_prefix("obj:").unwrap_or(key);
            let page = dict["/Type"] == "/Page"
                || dict["/Contents"].is_array()
                || dict["/Contents"].as_str().is_some_and(|s| {
                    s.strip_suffix(" 0 R")
                        .is_some_and(|n| n.parse::<u32>().is_ok())
                        && dict["/Subtype"].is_null()
                });
            if (page && !listed.contains(id))
                || strip(&mut dict.clone())
                || [
                    "/EmbeddedFile",
                    "/Filespec",
                    "/StructElem",
                    "/StructTreeRoot",
                ]
                .iter()
                .any(|t| dict["/Type"] == *t)
            {
                return Err(UNSAFE.into());
            }
        }
        for page in pages {
            let dict = resolve(&meta, &page["object"]);
            if !annotations(&meta, dict)
                .into_iter()
                .all(|a| keep(&meta, a, self.comments))
            {
                return Err(UNSAFE.into());
            }
        }
        for (&n, picture) in &self.done {
            check(cancel)?;
            let page = &pages[n as usize - 1];
            let dict = resolve(&meta, &page["object"]);
            let resources = resolve(&meta, &dict["/Resources"]);
            let pictures = resolve(&meta, &resources["/XObject"]);
            let contents = page["contents"].as_array().ok_or_else(unsafe_copy)?;
            if !only(
                dict,
                &[
                    "/Type",
                    "/Parent",
                    "/MediaBox",
                    "/Contents",
                    "/Resources",
                    "/Rotate",
                ],
            ) || !only(resources, &["/XObject"])
                || !only(pictures, &["/Page"])
                || contents.len() != 1
            {
                return Err(UNSAFE.into());
            }
            let show = |reference: &Value, how: &str, limit: u64| -> Result<Vec<u8>> {
                let id = reference
                    .as_str()
                    .and_then(|s| s.strip_suffix(" R"))
                    .ok_or(UNSAFE)?
                    .replace(' ', ",");
                run(
                    pdf.qpdf()
                        .arg(format!("--show-object={id}"))
                        .arg(how)
                        .arg(&pdf.path),
                    limit,
                    cancel,
                    90,
                    UNSAFE,
                )
            };
            if show(&contents[0], "--filtered-stream-data", 4096)? != drawing(picture.size) {
                return Err(UNSAFE.into());
            }
            let reference = &pictures["/Page"];
            let image = &objects
                .get(&format!("obj:{}", reference.as_str().ok_or(UNSAFE)?))
                .ok_or(UNSAFE)?["stream"]["dict"];
            let mut expected = picture.dict.clone();
            expected["/Length"] = image["/Length"].clone();
            if *image != expected {
                return Err(UNSAFE.into());
            }
            self.black(picture, &show, reference)?;
        }
        Ok(())
    }

    /// Look at the stored pixels themselves.
    fn black(&self, picture: &Picture, show: &Show, reference: &Value) -> Result<()> {
        if picture.covers.is_empty() {
            return Ok(());
        }
        let d = &picture.dict;
        let side = |k: &str| d[k].as_u64().ok_or(UNSAFE);
        let (w, h) = (side("/Width")?, side("/Height")?);
        let depth = if d["/ColorSpace"] == "/DeviceGray" {
            1
        } else {
            3
        };
        let size = w * h * depth;
        let jpeg = d["/Filter"] == "/DCTDecode";
        let pixels = if jpeg {
            let data = show(reference, "--raw-stream-data", 100 << 20)?;
            let decoder = JpegDecoder::new(Cursor::new(data)).map_err(|_| UNSAFE)?;
            if decoder.total_bytes() != size {
                return Err(UNSAFE.into());
            }
            let mut pixels = vec![0; size as usize];
            decoder.read_image(&mut pixels).map_err(|_| UNSAFE)?;
            pixels
        } else {
            show(reference, "--filtered-stream-data", size)?
        };
        if pixels.len() as u64 != size {
            return Err(UNSAFE.into());
        }
        // JPEG mixes blocks of 16 pixels, so its edges can be a little gray.
        let (inset, darkest) = if jpeg { (16, 24) } else { (0, 0) };
        for &[x, y, r, b] in &picture.covers {
            for row in y + inset..b.saturating_sub(inset) {
                let at = |column: u32| ((u64::from(row) * w + u64::from(column)) * depth) as usize;
                let (from, to) = (x + inset, r.saturating_sub(inset));
                if from < to && pixels[at(from)..at(to)].iter().any(|p| *p > darkest) {
                    return Err(UNSAFE.into());
                }
            }
        }
        Ok(())
    }

    fn write(&self, path: &Path, value: &Value) -> Result<()> {
        let file = File::create(path).map_err(|_| WRITE_ERROR)?;
        let mut writer = std::io::BufWriter::new(file);
        serde_json::to_writer(&mut writer, value).map_err(|_| WRITE_ERROR)?;
        writer.flush().map_err(|_| WRITE_ERROR.into())
    }
}

fn drawing([w, h]: [f64; 2]) -> Vec<u8> {
    format!("q {w:.4} 0 0 {h:.4} 0 0 cm /Page Do Q\n").into_bytes()
}

/// Notes about the original that can hang on anything, also deep inside.
const NOTES: [&str; 2] = ["/PieceInfo", "/Metadata"];
/// More of them, on pages, annotations and other objects with a type. In a list
/// of resources the same short word can be the name of a font.
const EXTRAS: [&str; 7] = [
    "/Thumb",
    "/B",
    "/StructParents",
    "/StructParent",
    "/AA",
    "/AF",
    "/LastModified",
];
/// Take the notes out. Tells whether there were any.
fn strip(value: &mut Value) -> bool {
    match value {
        Value::Object(dict) => {
            let mut found = false;
            let typed = ["/Type", "/Subtype"]
                .iter()
                .any(|k| dict.get(*k).is_some_and(|v| v.is_string()));
            for key in NOTES
                .iter()
                .chain(EXTRAS.iter().take(if typed { usize::MAX } else { 0 }))
            {
                found |= dict.remove(*key).is_some();
            }
            for child in dict.values_mut() {
                found |= strip(child);
            }
            found
        }
        Value::Array(list) => {
            let mut found = false;
            for child in list {
                found |= strip(child);
            }
            found
        }
        _ => false,
    }
}

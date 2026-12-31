//! English OCR adds text streams without re-rendering the original PDF.
//! Only one raster is live at a time. Review text stays in private scratch.
use super::optimize::{Picture, Prepared, resize::inherited, resolve};
use super::*;
use image::{GrayImage, ImageDecoder, codecs::png::PngDecoder, imageops};
use serde::Serialize;
use serde_json::{Value, json};
use std::io::Cursor;
mod layer;
mod recognize;
pub use recognize::Word;
use recognize::{Reading, UNCLEAR};

pub const MISSING: &str = "English OCR needs Tesseract 5, eng.traineddata and pdf.ttf. Install the English OCR package and reopen FolioKite.";
const OCR_ERROR: &str = "Couldn’t recognize this page. Check the English OCR engine.";
const LARGE: &str = "This page is too large to recognize safely. Try a smaller page range.";
fn check(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        Err("Cancelled".into())
    } else {
        Ok(())
    }
}

pub struct Engine {
    pub binary: PathBuf,
    pub data: PathBuf,
}
impl Engine {
    pub fn available(&self) -> bool {
        self.binary.is_file()
            && self.data.join("eng.traineddata").is_file()
            && self.data.join("pdf.ttf").is_file()
    }
}

#[derive(Default, Serialize, Debug)]
pub struct Summary {
    pub added: u32,
    pub words: u64,
    pub existing: Vec<u32>,
    pub empty: Vec<u32>,
    /// Pages with at least one word marked in the transcript, worst first.
    pub uncertain: Vec<u32>,
    /// How many of those were hard to read as a whole. They come first.
    pub unclear: u32,
}

/// Thread-safe, immutable OCR recognizer shared by worker tasks.
pub struct Recognizer {
    engine: Engine,
    plan: Rotation,
    meta: Arc<Value>,
    scratch_dir: PathBuf,
}

/// Completed recognition output for a single page (holds only extracted words,
/// never the page raster).
pub struct PageResult {
    page: u32,
    kind: PageKind,
}
enum PageKind {
    Existing,
    Recognized {
        geometry: Geometry,
        reading: Reading,
    },
}

pub struct Job {
    recognizer: Arc<Recognizer>,
    scratch: tempfile::TempDir,
    patch: Value,
    font: String,
    next: u64,
    pub summary: Summary,
    doubts: Vec<(f64, u32)>,
    last: u32,
}

impl Document {
    pub fn start_ocr(&self, engine: Engine, plan: Rotation, cancel: &AtomicBool) -> Result<Job> {
        self.editable()?;
        if !engine.available() {
            return Err(MISSING.into());
        }
        plan.arguments(self.pages)?;
        let scratch = workspace::directory().map_err(|_| WRITE_ERROR)?;
        if fs2::available_space(scratch.path())
            .is_ok_and(|b| b < self.bytes.saturating_add(32 << 20))
        {
            return Err("Free more temporary disk space before starting OCR.".into());
        }
        let meta = self.metadata(cancel)?;
        let max = meta["qpdf"][0]["maxobjectid"]
            .as_u64()
            .filter(|v| *v < 2_000_000_000)
            .ok_or(INVALID)?;
        let mut patch = json!({});
        let font = layer::font(&mut patch, max + 1, &engine.data.join("pdf.ttf"))?;
        let recognizer = Arc::new(Recognizer {
            engine,
            plan,
            meta,
            scratch_dir: scratch.path().to_path_buf(),
        });
        Ok(Job {
            recognizer,
            scratch,
            patch,
            font,
            next: max + 6,
            summary: Summary::default(),
            doubts: vec![],
            last: 0,
        })
    }

    pub fn is_searchable_copy(&self) -> bool {
        self._workspace.is_some() && self.path.file_name() == Some(OsStr::new("searchable.pdf"))
    }
    pub fn recognized_words(&self, n: u32) -> Result<Vec<Word>> {
        if n == 0 || n > self.pages {
            return Err(INVALID.into());
        }
        let dir = self._workspace.as_ref().ok_or(INVALID)?;
        let path = dir.path().join(format!("{n}.json"));
        if !path.exists() {
            return Ok(vec![]);
        }
        serde_json::from_reader(File::open(path).map_err(|_| INVALID)?).map_err(|_| INVALID.into())
    }
}

pub enum Input<'a> {
    Auto,
    Existing,
    Png(&'a [u8]),
}
impl Recognizer {
    // A strict whitelist of content operations proves that this page consists
    // of one full-size scan and has no text to duplicate. Fall back to PDF.js
    // for other layouts, masks, embedded forms and text-bearing pages.
    fn direct(
        &self,
        doc: &Document,
        page: &Value,
        g: Geometry,
        cancel: &AtomicBool,
    ) -> Option<GrayImage> {
        let images = page["images"].as_array()?;
        let contents = page["contents"].as_array()?;
        if images.len() != 1 || contents.len() != 1 {
            return None;
        }
        let key = format!("obj:{}", images[0]["object"].as_str()?);
        let d = &self.meta["qpdf"][1][&key]["stream"]["dict"];
        if !d["/OC"].is_null() {
            return None;
        }
        let pic = Picture::parse(&self.meta, &key, d)?;
        let id = contents[0].as_str()?.strip_suffix(" R")?.replace(' ', ",");
        let bytes = run(
            doc.qpdf()
                .arg(format!("--show-object={id}"))
                .arg("--filtered-stream-data")
                .arg(&doc.path),
            4096,
            cancel,
            30,
            INVALID,
        )
        .ok()?;
        let tokens: Vec<_> = std::str::from_utf8(&bytes)
            .ok()?
            .split_ascii_whitespace()
            .collect();
        let mut t = tokens.as_slice();
        if t.starts_with(&["1", "0", "0", "1", "0", "0", "cm"]) {
            t = &t[7..];
        }
        if let ["BT", font, _, "Tf", _, "TL", "ET", rest @ ..] = t
            && font.starts_with('/')
        {
            t = rest;
        }
        let ["q", a, b, c, e, x, y, "cm", name, "Do", "Q"] = t else {
            return None;
        };
        if *name != images[0]["name"].as_str()? {
            return None;
        }
        for (v, want) in [
            (*a, g.w),
            (*b, 0.),
            (*c, 0.),
            (*e, g.h),
            (*x, g.x),
            (*y, g.y),
        ] {
            let value = v.parse::<f64>().ok()?;
            if !value.is_finite() || (value - want).abs() > 0.001 {
                return None;
            }
        }
        let img = pic.decode(doc, cancel)?.into_luma8();
        let expected = g.w / g.h;
        if ((img.width() as f64 / img.height() as f64) / expected - 1.).abs() > 0.01 {
            return None;
        }
        Some(match g.turns {
            1 => imageops::rotate90(&img),
            2 => imageops::rotate180(&img),
            3 => imageops::rotate270(&img),
            _ => img,
        })
    }

    /// Recognize a page without mutating `Job`. Returns `Ok(None)` when
    /// `Input::Auto` needs a PDF.js render from the desktop adapter.
    pub fn recognize(
        &self,
        doc: &Document,
        n: u32,
        input: Input<'_>,
        cancel: &AtomicBool,
    ) -> Result<Option<PageResult>> {
        check(cancel)?;
        doc.unchanged()?;
        if n == 0 || n > doc.pages {
            return Err("Invalid OCR page order.".into());
        }
        if matches!(input, Input::Existing) {
            return Ok(Some(PageResult {
                page: n,
                kind: PageKind::Existing,
            }));
        }
        let page = &self.meta["pages"][n as usize - 1];
        let turns = *self.plan.overrides.get(&n).unwrap_or(&self.plan.all);
        let g = Geometry::new(&self.meta, page, turns)
            .map_err(|_| format!("Couldn’t determine the visible area of page {n}."))?;
        let img = match input {
            Input::Auto => {
                let Some(img) = self.direct(doc, page, g, cancel) else {
                    check(cancel)?;
                    return Ok(None);
                };
                img
            }
            Input::Existing => unreachable!(),
            Input::Png(bytes) => {
                if bytes.len() > 64 << 20 {
                    return Err(LARGE.into());
                }
                let d = PngDecoder::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
                let (w, h) = d.dimensions();
                if u64::from(w) * u64::from(h) > 16_000_000 || d.total_bytes() > 64_000_000 {
                    return Err(LARGE.into());
                }
                image::DynamicImage::from_decoder(d)
                    .map_err(|_| INVALID)?
                    .into_luma8()
            }
        };
        let dpi = (img.width() as f64 * 72. / (if g.turns % 2 == 0 { g.w } else { g.h } * g.unit))
            .round() as u32;
        let reading = self.read(img, dpi, cancel).map_err(|message| {
            if message == "Cancelled" {
                message
            } else {
                format!("Page {n} · {message}")
            }
        })?;
        check(cancel)?;
        Ok(Some(PageResult {
            page: n,
            kind: PageKind::Recognized {
                geometry: g,
                reading,
            },
        }))
    }
}

impl Job {
    pub fn recognizer(&self) -> Arc<Recognizer> {
        Arc::clone(&self.recognizer)
    }

    pub fn commit(
        &mut self,
        doc: &Document,
        outcome: PageResult,
        cancel: &AtomicBool,
    ) -> Result<()> {
        check(cancel)?;
        doc.unchanged()?;
        let n = outcome.page;
        if n <= self.last || n > doc.pages {
            return Err("Invalid OCR page order.".into());
        }
        match outcome.kind {
            PageKind::Existing => self.summary.existing.push(n),
            PageKind::Recognized {
                geometry,
                mut reading,
            } => {
                if reading.words.is_empty() {
                    self.summary.empty.push(n)
                } else {
                    self.overlay(n, &geometry, &reading)?;
                    reading.map_to_display();
                    self.summary.words += reading.words.len() as u64;
                    self.summary.added += 1;
                    let doubt = reading.doubt();
                    if doubt > 0. {
                        self.doubts.push((doubt, n))
                    }
                    if doubt >= UNCLEAR {
                        self.summary.unclear += 1
                    }
                    let file = File::create(self.scratch.path().join(format!("{n}.json")))
                        .map_err(|_| WRITE_ERROR)?;
                    let mut writer = std::io::BufWriter::new(file);
                    serde_json::to_writer(&mut writer, &reading.words).map_err(|_| WRITE_ERROR)?;
                    writer.flush().map_err(|_| WRITE_ERROR)?;
                }
            }
        }
        self.last = n;
        Ok(())
    }

    /// False requests a one-page text check and render from the desktop
    /// adapter. Existing selectable text always wins over a second OCR layer.
    pub fn step(
        &mut self,
        doc: &Document,
        n: u32,
        input: Input<'_>,
        cancel: &AtomicBool,
    ) -> Result<bool> {
        check(cancel)?;
        doc.unchanged()?;
        if n <= self.last || n > doc.pages {
            return Err("Invalid OCR page order.".into());
        }
        let Some(outcome) = self.recognizer.recognize(doc, n, input, cancel)? else {
            return Ok(false);
        };
        self.commit(doc, outcome, cancel)?;
        Ok(true)
    }

    pub fn finish(
        mut self,
        doc: &Document,
        cancel: &AtomicBool,
    ) -> Result<(Option<Prepared>, Summary)> {
        check(cancel)?;
        doc.unchanged()?;
        if self.summary.added == 0 {
            return Ok((None, self.summary));
        }
        self.doubts.sort_by(|a, b| b.0.total_cmp(&a.0));
        self.summary.uncertain = self.doubts.iter().map(|(_, n)| *n).collect();
        let root = self.scratch.path();
        let patch = root.join("layer.json");
        let out = File::create(&patch).map_err(|_| WRITE_ERROR)?;
        let mut writer = std::io::BufWriter::new(out);
        serde_json::to_writer(
            &mut writer,
            &json!({"qpdf":[self.recognizer.meta["qpdf"][0],self.patch]}),
        )
        .map_err(|_| WRITE_ERROR)?;
        writer.flush().map_err(|_| WRITE_ERROR)?;
        drop(writer);
        let mut arg = OsStr::new("--update-from-json=").to_os_string();
        arg.push(patch);
        let path = root.join("searchable.pdf");
        let mut cmd = doc.qpdf();
        let _angles = doc.rotations(&mut cmd, &self.recognizer.plan)?;
        run(
            cmd.arg(arg)
                .arg("--decode-level=none")
                .arg(&doc.path)
                .arg(&path),
            1024,
            cancel,
            3600,
            WRITE_ERROR,
        )?;
        doc.validate(&path, cancel)?;
        doc.unchanged()?;
        check(cancel)?;
        // Remove the disposable raster and layer assembly files before review.
        for item in fs::read_dir(root).map_err(|_| WRITE_ERROR)? {
            let file = item.map_err(|_| WRITE_ERROR)?.path();
            if file.extension() == Some(OsStr::new("pgm"))
                || file == root.join("layer.json")
                || file.extension() == Some(OsStr::new("txt"))
            {
                fs::remove_file(file).map_err(|_| WRITE_ERROR)?;
            }
        }
        let pdf = doc.version(path, self.scratch, cancel)?;
        Ok((
            Some(Prepared {
                pdf: pdf.into(),
                profile: None,
                limit: None,
            }),
            self.summary,
        ))
    }
}

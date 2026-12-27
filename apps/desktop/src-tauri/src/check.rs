//! Installation checks use only built-in samples. Expose status flags, never
//! engine output, local paths, input names or document content.
use super::*;
use foliokite_engines::document::{
    ocr::{Engine, Input},
    workspace,
};

#[derive(Serialize, Debug)]
pub(super) struct Report {
    version: &'static str,
    platform: &'static str,
    arch: &'static str,
    pdf: bool,
    ocr: bool,
    cache: bool,
}

fn sample(binary: PathBuf) -> Result<Document> {
    let flag = AtomicBool::new(false);
    let doc = Document::sample(binary, include_bytes!("../../public/alpine.pdf"), &flag)?;
    if doc.pages != 6 || !doc.preview(6, &flag)?.starts_with(b"%PDF-") {
        return Err("Sample verification failed.".into());
    }
    let dir = workspace::directory().map_err(|_| "No temporary folder.")?;
    doc.copy(
        &Rotation {
            all: 1,
            ..Default::default()
        },
        &dir.path().join("Check — 90°.pdf"),
        &flag,
        |_| {},
    )?;
    Ok(doc)
}

fn english(doc: &Document, engine: Engine) -> Result<bool> {
    // Feed the reference raster directly to exercise decoding, trained data,
    // layer assembly and PDF validation without a webview or a user file.
    let flag = AtomicBool::new(false);
    let mut job = doc.start_ocr(engine, Rotation::default(), &flag)?;
    job.step(doc, 1, Input::Png(include_bytes!("../ocr-test.png")), &flag)?;
    let (result, _) = job.finish(doc, &flag)?;
    let Some(result) = result else {
        return Ok(false);
    };
    Ok(result
        .pdf
        .recognized_words(1)?
        .iter()
        .any(|w| w.text.eq_ignore_ascii_case("alpine")))
}

pub(super) fn check(app: &AppHandle) -> Report {
    let doc = engine(app).and_then(sample);
    let ocr = doc.as_ref().is_ok_and(|d| {
        ocr::local_engine(app)
            .and_then(|e| english(d, e))
            .unwrap_or(false)
    });
    Report {
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        pdf: doc.is_ok(),
        ocr,
        cache: workspace::managed(),
    }
}

impl Report {
    pub fn passed(&self) -> bool {
        self.pdf && self.ocr && self.cache
    }
}

#[tauri::command]
pub(super) async fn check_installation(app: AppHandle) -> Result<Report> {
    tauri::async_runtime::spawn_blocking(move || check(&app))
        .await
        .map_err(|_| "Installation check failed.".into())
}

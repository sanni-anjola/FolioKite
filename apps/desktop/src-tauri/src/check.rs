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
    signatures: bool,
    cache: bool,
}

fn sample(binary: PathBuf) -> Result<Document> {
    let flag = AtomicBool::new(false);
    let doc = Document::sample(
        binary.clone(),
        include_bytes!("../../public/alpine.pdf"),
        &flag,
    )?;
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
    // Exercise the packaged engine and its UTF-8 input pipe on every OS.
    let protected = dir.path().join("Protected check.pdf");
    let sample_pass = || Password::new("FolioKite test · 雪".to_owned());
    doc.protect(
        &Rotation::default(),
        sample_pass()?,
        &protected,
        &flag,
        |_| {},
    )?;
    let reopened =
        Document::open_with_password(binary.clone(), protected, Some(sample_pass()?), &flag)?;
    if reopened.pages != doc.pages
        || reopened.editable().is_ok()
        || !reopened.preview(6, &flag)?.starts_with(b"%PDF-")
    {
        return Err("Password verification failed.".into());
    }
    let input = dir.path().join("Form check.pdf");
    std::fs::write(
        &input,
        include_bytes!("../../../../crates/engines/tests/data/application.pdf"),
    )
    .map_err(|_| "Couldn’t prepare the form check.")?;
    let form = Document::open_reader(binary.clone(), input, &flag)?;
    form.fill_form(
        &forms::Changes::from([
            ("Full name".into(), vec!["Zoë".into()]),
            ("Agreement".into(), vec!["/Yes".into()]),
        ]),
        &dir.path().join("Filled check.pdf"),
        &flag,
        |_| {},
    )?;
    let marks=serde_json::from_value::<Vec<Mark>>(serde_json::json!([
        {"page":1,"turns":0,"kind":"text","text":"Zoë","x":32,"y":44,"width":32,"height":18},
        {"page":2,"turns":0,"kind":"ink","strokes":[[[0.1,0.2],[0.8,0.7]]],"x":30,"y":42,"width":72,"height":24}
    ])).map_err(|_|"Invalid mark sample.")?;
    doc.mark_copy(
        &marks,
        &Rotation::default(),
        &dir.path().join("Marks check.pdf"),
        &flag,
        |_| {},
    )?;
    let review: Review = serde_json::from_value(serde_json::json!({"flatten":false,"edits":[
    {"page":1,"kind":"note","at":[42,40],"color":[255,210,40],"text":"Check ✓"}
    ]}))
    .map_err(|_| "Invalid review sample.")?;
    let reviewed = dir.path().join("Review check.pdf");
    doc.review_copy(&review, &Rotation::default(), &reviewed, &flag, |_| {})?;
    let copy = Document::open_reader(binary, reviewed, &flag)?;
    if !copy
        .comments(&flag)?
        .iter()
        .any(|c| c.editable && c.text == "Check ✓")
    {
        return Err("Comment verification failed.".into());
    }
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
    let signatures = doc.as_ref().is_ok_and(|d| {
        signatures::worker(app)
            .and_then(|path| d.verify_signatures(&path, None, &AtomicBool::new(false)))
            .is_ok()
    });
    Report {
        signatures,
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
        self.pdf && self.ocr && self.cache && self.signatures
    }
}

#[tauri::command]
pub(super) async fn check_installation(app: AppHandle) -> Result<Report> {
    tauri::async_runtime::spawn_blocking(move || check(&app))
        .await
        .map_err(|_| "Installation check failed.".into())
}

#[test]
fn desktop_pdf_self_check() {
    let binary = std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into());
    sample(binary).unwrap();
}

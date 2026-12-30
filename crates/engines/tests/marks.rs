use base64::{Engine, engine::general_purpose::STANDARD};
use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{Document, marks::Mark};
use serde_json::{Value, json};
use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};

fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}
fn sample() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/registration.pdf")
}
fn read(path: &Path) -> Document {
    Document::open_reader(engine(), path.to_owned(), &AtomicBool::new(false)).unwrap()
}
fn edits() -> Vec<Mark> {
    let img = image::RgbaImage::from_fn(160, 60, |x, y| {
        image::Rgba([10, 60, 95, if (x / 3).abs_diff(y) < 4 { 255 } else { 0 }])
    });
    let mut png = Cursor::new(Vec::new());
    img.write_to(&mut png, image::ImageFormat::Png).unwrap();
    serde_json::from_value(json!([
        {"page":1,"turns":0,"kind":"text","x":40,"y":233,"width":79,"height":18,"text":"Zoë River"},
        {"page":1,"turns":0,"kind":"tick","x":38,"y":386,"width":17,"height":17},
        {"page":1,"turns":0,"kind":"ink","x":40,"y":466,"width":112,"height":44,"strokes":[[[0.02,0.65],[0.2,0.05],[0.06,0.92],[0.52,0.34],[0.6,0.62],[0.98,0.25]]]},
        {"page":2,"turns":0,"kind":"image","x":42,"y":470,"width":120,"height":45,"png":STANDARD.encode(png.into_inner())},
        {"page":2,"turns":0,"kind":"cross","x":38,"y":386,"width":17,"height":17}
    ])).unwrap()
}
fn image_stream(path: &Path, page: usize) -> Vec<u8> {
    let output = Command::new(engine())
        .args(["--json", "--json-key=pages"])
        .arg(path)
        .output()
        .unwrap();
    let pages: Value = serde_json::from_slice(&output.stdout).unwrap();
    let id = pages["pages"][page - 1]["images"][0]["object"]
        .as_str()
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap();
    let raw = Command::new(engine())
        .arg(format!("--show-object={id}"))
        .arg("--raw-stream-data")
        .arg(path)
        .output()
        .unwrap();
    assert!(raw.status.success() && raw.stdout.len() > 10000);
    raw.stdout
}
#[test]
fn scanned_crop_keeps_image_and_searchable_layer() {
    let src = sample();
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("filled.pdf");
    let bytes = fs::read(&src).unwrap();
    let cancel = AtomicBool::new(false);
    let doc = read(&src);
    doc.mark_copy(&edits(), &Rotation::default(), &dest, &cancel, |_| {})
        .unwrap();
    assert_eq!(fs::read(&src).unwrap(), bytes);
    assert_eq!(image_stream(&src, 1), image_stream(&dest, 1));
    let copy = read(&dest);
    assert!(copy.editable().is_ok());
    assert_eq!(copy.pages, 2);
    if let Some(python) = std::env::var_os("FOLIOKITE_PDFIUM_PYTHON") {
        assert!(
            Command::new(python)
                .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/m9/validate.py"))
                .arg(src)
                .arg(dest)
                .status()
                .unwrap()
                .success()
        );
    }
}

#[test]
fn refuses_invalid_marks_forms_and_interrupted_saves() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("out.pdf");
    let doc = read(&sample());
    let cancel = AtomicBool::new(false);
    for value in [
        json!({"page":0,"turns":0,"kind":"tick","x":30,"y":40,"width":20,"height":20}),
        json!({"page":1,"turns":0,"kind":"cross","x":531,"y":40,"width":20,"height":20}),
        json!({"page":1,"turns":0,"kind":"ink","x":30,"y":40,"width":20,"height":20,"strokes":[[[0,0],[1,2]]]}),
        json!({"page":1,"turns":0,"kind":"image","x":30,"y":40,"width":20,"height":20,"png":"invalid"}),
    ] {
        assert!(
            doc.mark_copy(
                &[serde_json::from_value(value).unwrap()],
                &Rotation::default(),
                &dest,
                &cancel,
                |_| {}
            )
            .is_err()
        );
    }
    let form = read(&sample().with_file_name("application.pdf"));
    assert!(
        form.mark_copy(&edits(), &Rotation::default(), &dest, &cancel, |_| {})
            .is_err()
    );
    assert!(
        doc.mark_copy(&edits(), &Rotation::default(), &dest, &cancel, |s| {
            if s.starts_with("Checking") {
                cancel.store(true, Ordering::Relaxed)
            }
        })
        .is_err()
    );
    assert!(!dest.exists());
    fs::write(&dest, b"other").unwrap();
    cancel.store(false, Ordering::Relaxed);
    assert!(
        doc.mark_copy(&edits(), &Rotation::default(), &dest, &cancel, |_| {})
            .is_err()
    );
    assert_eq!(fs::read(dest).unwrap(), b"other");
}

#[test]
#[ignore = "Requires M0 large scan"]
fn large_scan() {
    let dir = tempfile::tempdir().unwrap();
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tmp/pdfs/m0/large.pdf");
    let dest = dir.path().join("marked.pdf");
    let start = Instant::now();
    let doc = read(&src);
    eprintln!("{} bytes opened {:?}", doc.bytes, start.elapsed());
    let mut edits = edits();
    edits.remove(3);
    for m in &mut edits[2..] {
        m.page = doc.pages
    }
    let cancel = AtomicBool::new(false);
    let start = Instant::now();
    doc.mark_copy(&edits, &Rotation::default(), &dest, &cancel, |s| {
        eprintln!("{s} {:?}", start.elapsed())
    })
    .unwrap();
    eprintln!("Saved {:?}", start.elapsed());
    let copy = read(&dest);
    assert_eq!(copy.pages, doc.pages);
    for n in [1, doc.pages] {
        assert_eq!(
            image_stream(&src, n as usize),
            image_stream(&dest, n as usize)
        );
        let start = Instant::now();
        let data = copy.preview(n, &cancel).unwrap();
        eprintln!("preview {n} {} bytes {:?}", data.len(), start.elapsed());
    }
}

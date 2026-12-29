use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{Document, changes::Changes, review::Review};
use serde_json::{Value, json};
use std::{
    fs,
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
fn edits() -> Review {
    serde_json::from_value(json!({"flatten":false, "edits":[
 {"kind":"markup","page":1,"style":"highlight","color":[255,190,20],"lines":[[42,233,95,18,0],[42,259,70,18,0]],"text":"Please check"},
 {"kind":"note","page":1,"color":[255,190,20],"at":[250,230],"text":"Zoë ✓"},
 {"kind":"markup","page":2,"style":"underline","color":[28,118,238],"lines":[[40,390,95,18,0]],"text":""},
 {"kind":"markup","page":2,"style":"strike","color":[236,62,99],"lines":[[40,420,95,18,0]],"text":""},
 {"kind":"ink","page":2,"color":[28,118,238],"points":[[40,460],[75,499],[140,466]],"text":""}
]})).unwrap()
}
fn data(path: &Path) -> Value {
    let output = Command::new(engine())
        .args(["--json", "--json-key=pages", "--json-key=qpdf"])
        .arg(path)
        .output()
        .unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}
#[test]
fn round_trip_and_flatten() {
    let dir = tempfile::tempdir().unwrap();
    let src = sample();
    let dest = dir.path().join("annotated.pdf");
    let flat = dir.path().join("flat.pdf");
    let doc = read(&src);
    let cancel = AtomicBool::new(false);
    let bytes = fs::read(&src).unwrap();
    doc.review_copy(&edits(), &Rotation::default(), &dest, &cancel, |_| {})
        .unwrap();
    assert_eq!(fs::read(&src).unwrap(), bytes);
    let copy = read(&dest);
    let list = copy.comments(&cancel).unwrap();
    assert_eq!(list.len(), 5);
    assert_eq!(list[1].text, "Zoë ✓");
    assert!(list[1].editable && !list[0].editable);
    let meta = data(&dest);
    let objects = meta["qpdf"][1].as_object().unwrap();
    let highlight = objects
        .values()
        .find(|o| o["value"]["/Subtype"] == "/Highlight")
        .unwrap();
    assert_eq!(
        highlight["value"]["/QuadPoints"].as_array().unwrap().len(),
        16
    );
    let revised = dir.path().join("revised.pdf");
    let changes = serde_json::from_value(
        json!({"flatten":false,"edits":[{"kind":"update","page":1,"index":1,"text":"Revised ✓"}]}),
    )
    .unwrap();
    copy.review_copy(&changes, &Rotation::default(), &revised, &cancel, |_| {})
        .unwrap();
    let list = read(&revised).comments(&cancel).unwrap();
    assert_eq!(list[1].text, "Revised ✓");
    assert_eq!(list.len(), 5);
    let mut art = edits();
    art.flatten = true;
    assert!(
        doc.review_copy(&art, &Rotation::default(), &flat, &cancel, |_| {})
            .is_err()
    );
    art.edits.drain(0..2);
    let item=serde_json::from_value(json!({"kind":"markup","page":1,"style":"highlight","color":[255,190,20],"lines":[[42,233,95,18,0],[42,259,70,18,0]],"text":""})).unwrap();
    art.edits.push(item);
    doc.review_copy(&art, &Rotation::default(), &flat, &cancel, |_| {})
        .unwrap();
    assert!(read(&flat).comments(&cancel).unwrap().is_empty());
    for p in 1..=2 {
        let original = image_stream(&src, p);
        for out in [&dest, &flat, &revised] {
            assert_eq!(original, image_stream(out, p))
        }
    }
    if let Some(python) = std::env::var_os("FOLIOKITE_PDFIUM_PYTHON") {
        assert!(
            Command::new(python)
                .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/m10/validate.py"))
                .arg(src)
                .arg(dest)
                .arg(flat)
                .status()
                .unwrap()
                .success()
        );
    }
}
#[test]
fn preserve_foreign_annotations_and_refuse_locked_edits() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("foreign.pdf");
    let dest = dir.path().join("saved.pdf");
    let patch = dir.path().join("patch.json");
    let meta = data(&sample());
    let key = format!("obj:{}", meta["pages"][0]["object"].as_str().unwrap());
    let mut page = meta["qpdf"][1][&key].clone();
    page["value"]["/Annots"] = json!("900 0 R");
    let objects = json!({key:page,"obj:900 0 R":{"value":["901 0 R","902 0 R"]},
 "obj:901 0 R":{"value":{"/Subtype":"/VendorReview","/Rect":[1,2,3,4],"/Custom":"u:Keep"}},
 "obj:902 0 R":{"value":{"/Subtype":"/Text","/Rect":[10,20,30,40],"/Contents":"u:Locked","/F":512}}});
    fs::write(
        &patch,
        json!({"qpdf":[{"jsonversion":2},objects]}).to_string(),
    )
    .unwrap();
    assert!(
        Command::new(engine())
            .arg(sample())
            .arg(format!("--update-from-json={}", patch.display()))
            .arg(&input)
            .status()
            .unwrap()
            .success()
    );
    let doc = read(&input);
    let cancel = AtomicBool::new(false);
    assert!(!doc.comments(&cancel).unwrap()[0].editable);
    for e in [
        json!({"page":1,"kind":"update","index":1,"text":"overwrite"}),
        json!({"page":1,"kind":"note","at":[530,20],"color":[1,2,3],"text":"off page"}),
    ] {
        let review = serde_json::from_value(json!({"flatten":false,"edits":[e]})).unwrap();
        assert!(
            doc.review_copy(&review, &Rotation::default(), &dest, &cancel, |_| {})
                .is_err()
        );
    }
    doc.review_copy(&edits(), &Rotation::default(), &dest, &cancel, |_| {})
        .unwrap();
    let meta = data(&dest);
    let objects = &meta["qpdf"][1];
    let lookup = |r: &Value| &objects[format!("obj:{}", r.as_str().unwrap())]["value"];
    let refs = &lookup(&meta["pages"][0]["object"])["/Annots"];
    assert_eq!(lookup(&refs[0])["/Custom"], "u:Keep");
    assert_eq!(lookup(&refs[1])["/Contents"], "u:Locked");
    assert_eq!(refs.as_array().unwrap().len(), 4);
}
#[test]
fn cancellation_and_form_policy() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("saved.pdf");
    let cancel = AtomicBool::new(false);
    let form = read(&sample().with_file_name("application.pdf"));
    assert!(
        form.review_copy(&edits(), &Rotation::default(), &dest, &cancel, |_| {})
            .is_err()
    );
    assert!(
        read(&sample())
            .review_copy(&edits(), &Rotation::default(), &dest, &cancel, |s| {
                if s.starts_with("Checking") {
                    cancel.store(true, Ordering::Relaxed)
                }
            })
            .is_err()
    );
    assert!(cancel.load(Ordering::Relaxed) && !dest.exists());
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

    for m in &mut edits.edits[2..] {
        m.page = doc.pages
    }
    let cancel = AtomicBool::new(false);
    let start = Instant::now();
    doc.review_copy(&edits, &Rotation::default(), &dest, &cancel, |s| {
        eprintln!("{s} {:?}", start.elapsed())
    })
    .unwrap();
    eprintln!("Saved {:?}", start.elapsed());
    let copy = read(&dest);
    assert_eq!(copy.pages, doc.pages);
    let start = Instant::now();
    let comments = copy.comments(&cancel).unwrap();
    assert_eq!(comments[4].page, doc.pages);
    eprintln!("Loaded comments {:?}", start.elapsed());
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

#[test]
fn an_existing_comment_changes_next_to_new_marks() {
    let dir = tempfile::tempdir().unwrap();
    let cancel = AtomicBool::new(false);
    let old = dir.path().join("old.pdf");
    read(&sample())
        .review_copy(&edits(), &Rotation::default(), &old, &cancel, |_| {})
        .unwrap();
    let changes: Changes = serde_json::from_value(json!({
        "marks": [{"page":1,"turns":0,"kind":"cross","x":38,"y":386,"width":17,"height":17}],
        "review": {"flatten":false,"edits":[
            {"kind":"update","page":1,"index":1,"text":"Changed"},
            {"kind":"note","page":1,"color":[255,190,20],"at":[250,330],"text":"New"}
        ]},
    }))
    .unwrap();
    let new = dir.path().join("new.pdf");
    read(&old)
        .changed_copy(&changes, &Rotation::default(), &new, &cancel, |_| {})
        .unwrap();
    let texts: Vec<_> = read(&new)
        .comments(&cancel)
        .unwrap()
        .into_iter()
        .map(|c| c.text)
        .collect();
    assert_eq!(texts, ["Please check", "Changed", "New", "", "", ""]);
}

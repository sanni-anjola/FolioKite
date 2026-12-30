//! Page numbers on a long document stay small and quick.
use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{Document, optimize::Task};
use serde_json::{Map, json};
use std::{fs, path::PathBuf, process::Command, sync::atomic::AtomicBool, time::Instant};

#[test]
fn numbers_two_thousand_pages() {
    const PAGES: usize = 2000;
    let engine = std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into());
    let dir = tempfile::tempdir().unwrap();
    let mut objects = Map::new();
    let kids: Vec<_> = (0..PAGES).map(|i| format!("{} 0 R", i + 4)).collect();
    for page in &kids {
        objects.insert(
            format!("obj:{page}"),
            json!({"value": {"/Type": "/Page", "/Parent": "2 0 R", "/MediaBox": [0, 0, 400, 500],
                "/Contents": "3 0 R", "/Resources": {}}}),
        );
    }
    objects.insert(
        "obj:1 0 R".into(),
        json!({"value": {"/Type": "/Catalog", "/Pages": "2 0 R"}}),
    );
    objects.insert(
        "obj:2 0 R".into(),
        json!({"value": {"/Type": "/Pages", "/Count": PAGES, "/Kids": kids}}),
    );
    objects.insert(
        "obj:3 0 R".into(),
        json!({"stream": {"dict": {}, "data": "cSBRCg=="}}),
    );
    objects.insert(
        "trailer".into(),
        json!({"value": {"/Root": "1 0 R", "/Size": PAGES + 4}}),
    );
    let input = dir.path().join("long.json");
    let source = dir.path().join("long.pdf");
    let json = json!({"qpdf": [{"jsonversion": 2, "pdfversion": "1.7", "maxobjectid": PAGES + 3,
        "pushedinheritedpageresources": false, "calledgetallpages": false}, objects]});
    fs::write(&input, serde_json::to_vec(&json).unwrap()).unwrap();
    assert!(
        Command::new(&engine)
            .arg("--json-input")
            .args([&input, &source])
            .status()
            .unwrap()
            .success()
    );
    let stop = AtomicBool::new(false);
    let doc = Document::open(engine, source, &stop).unwrap();
    let task: Task = serde_json::from_value(json!({"kind": "number", "from": 1, "to": PAGES,
        "start": 1, "style": "total", "side": "center", "top": false, "size": 10, "margin": 24}))
    .unwrap();
    let started = Instant::now();
    let result = doc
        .prepare(task, &Rotation::default(), &stop, |_| {})
        .unwrap();
    assert_eq!(result.pdf.pages as usize, PAGES);
    let added = result.pdf.bytes.saturating_sub(doc.bytes) / PAGES as u64;
    assert!(added < 700, "{added} bytes a page");
    println!("{:?}, {added} bytes a page", started.elapsed());
}

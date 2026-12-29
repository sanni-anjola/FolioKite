use foliokite_engines::document::Document;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::AtomicBool,
};

fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}

/// The bundled sample with a changed catalog and any extra objects.
fn sample(dir: &Path, catalog: &[(&str, Value)], extra: Value) -> PathBuf {
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/public/alpine.pdf");
    let output = Command::new(engine())
        .args(["--json", "--json-key=qpdf"])
        .arg(&input)
        .output()
        .unwrap();
    let source: Value = serde_json::from_slice(&output.stdout).unwrap();
    let id = format!(
        "obj:{}",
        source["qpdf"][1]["trailer"]["value"]["/Root"]
            .as_str()
            .unwrap()
    );
    let mut objects = extra;
    objects[&id] = source["qpdf"][1][&id].clone();
    for (key, value) in catalog {
        objects[&id]["value"][*key] = value.clone();
    }
    let update = dir.join("patch.json");
    let patch = json!({"qpdf": [source["qpdf"][0], objects]});
    fs::write(&update, serde_json::to_vec(&patch).unwrap()).unwrap();
    let path = dir.join("sample.pdf");
    assert!(
        Command::new(engine())
            .arg(&input)
            .arg(format!("--update-from-json={}", update.display()))
            .arg(&path)
            .status()
            .unwrap()
            .success()
    );
    path
}
fn open(path: PathBuf) -> Document {
    Document::open_reader(engine(), path, &AtomicBool::new(false)).unwrap()
}

#[test]
fn an_empty_form_is_an_ordinary_pdf() {
    for form in [
        json!({"/Fields": []}),
        json!({"/Fields": [], "/SigFlags": 3, "/DA": "u:/Helv 0 Tf 0 g"}),
        json!({}),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let doc = open(sample(dir.path(), &[("/AcroForm", form)], json!({})));
        assert_eq!(doc.read_only, None);
        assert!(doc.form.is_none());
        assert!(doc.editable().is_ok());
        assert!(doc.printable().is_ok());
    }
}

#[test]
fn restricted_documents_open_and_print_but_stay_unchanged() {
    for (key, value, reason) in [
        ("/AcroForm", json!({"/Fields": [], "/XFA": "u:"}), "XFA"),
        ("/Perms", json!({"/DocMDP": null, "/UR3": {}}), "Signature"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let doc = open(sample(dir.path(), &[(key, value)], json!({})));
        assert!(doc.read_only.unwrap().contains(reason));
        assert!(doc.printable().is_ok());
        assert!(doc.editable().is_err());
        assert_eq!(doc.pages, 6);
    }
}

#[test]
fn heavy_accessibility_tags_do_not_block_the_tools() {
    let dir = tempfile::tempdir().unwrap();
    let mut extra = json!({});
    let mut kids = Vec::new();
    for i in 1000..121_000 {
        kids.push(json!(format!("{i} 0 R")));
        extra[format!("obj:{i} 0 R")] =
            json!({"value": {"/Type": "/StructElem", "/S": "/P", "/P": "999 0 R", "/K": i}});
    }
    extra["obj:999 0 R"] = json!({"value": {"/Type": "/StructTreeRoot", "/K": kids}});
    let doc = open(sample(
        dir.path(),
        &[("/StructTreeRoot", json!("999 0 R"))],
        extra,
    ));
    let cancel = AtomicBool::new(false);
    assert!(doc.comments(&cancel).unwrap().is_empty());
    doc.analyze(&cancel).unwrap();
}

#[test]
fn a_file_is_known_by_its_contents_and_not_by_its_name() {
    let dir = tempfile::tempdir().unwrap();
    let path = sample(dir.path(), &[], json!({}));
    let open = |path: &Path| {
        Document::open_reader(engine(), path.into(), &AtomicBool::new(false)).unwrap()
    };
    let doc = open(&path);
    let print = doc.fingerprint().unwrap();
    assert_eq!(doc.location(), Some(&*dunce::canonicalize(&path).unwrap()));

    let moved = dir.path().join("moved.pdf");
    fs::copy(&path, &moved).unwrap();
    assert_eq!(open(&moved).fingerprint().unwrap(), print);

    let mut data = fs::read(&path).unwrap();
    data.extend_from_slice(b"\n% changed\n");
    fs::write(&path, &data).unwrap();
    // An open document never answers for another version of its file.
    assert!(doc.fingerprint().is_err());
    assert_ne!(open(&path).fingerprint().unwrap(), print);

    let bytes = include_bytes!("../../../apps/desktop/public/alpine.pdf");
    let shown = Document::sample(engine(), bytes, &AtomicBool::new(false)).unwrap();
    assert!(shown.location().is_none());
    assert!(shown.fingerprint().is_ok());
}

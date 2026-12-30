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

/// Tools that copy pages often leave the form behind. What is left of a field
/// belongs to nothing, and the file is an ordinary one.
#[test]
fn fields_without_a_form_are_part_of_an_ordinary_pdf() {
    let mut data = b"%PDF-1.7\n".to_vec();
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R << /Type /Annot /Subtype /Widget /FT /Btn /T (b) /Rect [50 9 60 20] >>] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (a) /V (Yes) /Rect [9 9 40 20] >>",
    ];
    let mut table = String::from("xref\n0 5\n0000000000 65535 f \n");
    for (i, body) in objects.iter().enumerate() {
        table += &format!("{:010} 00000 n \n", data.len());
        data.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", i + 1).as_bytes());
    }
    let start = data.len();
    let end = format!("{table}trailer\n<< /Root 1 0 R /Size 5 >>\nstartxref\n{start}\n%%EOF\n");
    data.extend_from_slice(end.as_bytes());
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("copied.pdf");
    fs::write(&path, data).unwrap();
    let doc = open(path);
    assert_eq!((doc.pages, doc.repaired), (1, false));
    assert_eq!(doc.read_only, None);
    assert!(doc.form.is_none());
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

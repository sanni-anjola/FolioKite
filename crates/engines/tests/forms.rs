use foliokite_engines::document::{Document, forms::Changes};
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
fn application() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/application.pdf")
}
fn open(path: &Path) -> Document {
    let doc = Document::open_reader(engine(), path.to_owned(), &AtomicBool::new(false)).unwrap();
    assert!(doc.form.is_some(), "{:?}", doc.read_only);
    doc
}
fn edits() -> Changes {
    serde_json::from_str(r#"{"Full name":["Zoë García"],"Plan":["/1"],"Region":["South"],"Interests":["Reading","Outdoors"],"About":["Line one\nLine two"],"Agreement":["/Yes"]}"#).unwrap()
}
#[test]
fn fill_reopen_and_edit_again() {
    let input = application();
    let before = fs::read(&input).unwrap();
    let cancel = AtomicBool::new(false);
    let doc = open(&input);
    let bridge: serde_json::Value =
        serde_json::from_str(include_str!("data/application.json")).unwrap();
    assert_eq!(
        serde_json::to_value(doc.form.as_ref().unwrap().widgets()).unwrap(),
        bridge
    );
    assert!(doc.editable().is_err());
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("filled.pdf");
    doc.fill_form(&edits(), &out, &cancel, |_| {}).unwrap();
    let reopened = open(&out);
    assert!(reopened.printable().is_ok());
    let widgets = serde_json::to_value(reopened.form.as_ref().unwrap().widgets()).unwrap();
    assert_eq!(widgets[0]["value"][0], "Zoë García");
    assert_eq!(widgets[7]["value"], widgets[0]["value"]);
    assert_eq!(widgets[5]["readOnly"], true);
    assert_eq!(widgets[8]["value"][0], "/Yes");
    if let Some(python) = std::env::var_os("FOLIOKITE_PDFIUM_PYTHON") {
        assert!(
            Command::new(python)
                .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/m8/validate.py"))
                .arg(&input)
                .arg(&out)
                .status()
                .unwrap()
                .success()
        );
    }
    let next = dir.path().join("updated.pdf");
    let changes = serde_json::from_str(
        r#"{"Full name":["André"],"Plan":["/0"],"Agreement":[],"About":[],"Interests":[]}"#,
    )
    .unwrap();
    reopened
        .fill_form(&changes, &next, &cancel, |_| {})
        .unwrap();
    assert_eq!(open(&next).pages, 2);
    assert_eq!(fs::read(input).unwrap(), before);
}

#[test]
fn invalid_and_interrupted_edits_cannot_publish() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("out.pdf");
    let input = dir.path().join("form.pdf");
    fs::copy(application(), &input).unwrap();
    let doc = open(&input);
    let cancel = AtomicBool::new(false);
    for (name, value) in [
        ("Member code", "changed"),
        ("Unknown", "no"),
        ("Plan", "/3"),
        ("Region", "Invalid"),
        ("Full name", "x\ny"),
        ("Full name", "你"),
        ("Full name", &"a".repeat(61)),
    ] {
        assert!(
            doc.fill_form(
                &Changes::from([(name.into(), vec![value.to_string()])]),
                &out,
                &cancel,
                |_| {}
            )
            .is_err()
        );
        assert!(!out.exists());
    }
    assert!(
        doc.fill_form(&edits(), &out, &cancel, |stage| {
            if stage.contains("Checking") {
                cancel.store(true, Ordering::Relaxed)
            }
        })
        .is_err()
    );
    assert!(!out.exists());
    cancel.store(false, Ordering::Relaxed);
    fs::write(&out, b"other").unwrap();
    assert!(doc.fill_form(&edits(), &out, &cancel, |_| {}).is_err());
    assert_eq!(fs::read(&out).unwrap(), b"other");
    fs::write(&input, b"changed").unwrap();
    assert!(
        doc.fill_form(&edits(), &dir.path().join("new.pdf"), &cancel, |_| {})
            .is_err()
    );
}

#[test]
#[ignore = "Requires the M0 large scan"]
fn large_form() {
    let dir = tempfile::tempdir().unwrap();
    let scan = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tmp/pdfs/m0/large.pdf");
    let src = dir.path().join("large.pdf");
    assert!(
        Command::new(engine())
            .args(["--empty", "--pages"])
            .arg(application())
            .arg("1")
            .arg(scan)
            .arg("1-z")
            .arg(application())
            .args(["2", "--"])
            .arg(&src)
            .status()
            .unwrap()
            .success()
    );
    let start = Instant::now();
    let doc = open(&src);
    let cancel = AtomicBool::new(false);
    eprintln!(
        "{} bytes, {} pages, open {:?}",
        doc.bytes,
        doc.pages,
        start.elapsed()
    );
    for page in [1, doc.pages] {
        let start = Instant::now();
        let data = doc.preview(page, &cancel).unwrap();
        eprintln!("page {page} {} bytes {:?}", data.len(), start.elapsed());
    }
    let dest = dir.path().join("saved.pdf");
    let start = Instant::now();
    doc.fill_form(&edits(), &dest, &cancel, |s| {
        eprintln!("{s} {:?}", start.elapsed())
    })
    .unwrap();
    eprintln!("Saved {:?}", start.elapsed());
    assert_eq!(open(&dest).pages, 322);
}

fn variant(dir: &Path, object: u32, key: &str, value: serde_json::Value) -> PathBuf {
    changed(dir, &[(object, key, value)])
}

fn changed(dir: &Path, edits: &[(u32, &str, serde_json::Value)]) -> PathBuf {
    let output = Command::new(engine())
        .args(["--json", "--json-key=qpdf"])
        .arg(application())
        .output()
        .unwrap();
    let source: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let mut objects = serde_json::json!({});
    for (object, key, value) in edits {
        let id = format!("obj:{object} 0 R");
        if objects[&id].is_null() {
            objects[&id] = source["qpdf"][1][&id].clone();
        }
        objects[&id]["value"][*key] = value.clone();
    }
    let patch = serde_json::json!({"qpdf": [source["qpdf"][0], objects]});
    let update = dir.join("patch.json");
    fs::write(&update, serde_json::to_vec(&patch).unwrap()).unwrap();
    let path = dir.join("variant.pdf");
    assert!(
        Command::new(engine())
            .arg(application())
            .arg(format!("--update-from-json={}", update.display()))
            .arg(&path)
            .status()
            .unwrap()
            .success()
    );
    path
}

#[test]
fn active_locked_and_incomplete_forms_cannot_be_rewritten() {
    use serde_json::json;
    let cancel = AtomicBool::new(false);
    for (object, key, value, reason) in [
        (2, "/Perms", json!({"/DocMDP":"10 0 R"}), "Signature"),
        (4, "/CO", json!(["10 0 R"]), "calculations"),
        (
            2,
            "/OpenAction",
            json!({"/S":"/JavaScript","/JS":"u:"}),
            "actions",
        ),
        (4, "/XFA", json!("u:"), "XFA"),
        (4, "/SigFlags", json!(3), "incremental"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = variant(dir.path(), object, key, value);
        let doc = Document::open_reader(engine(), path, &cancel).unwrap();
        assert!(doc.form.is_none());
        assert!(doc.read_only.unwrap().contains(reason));
        assert!(doc.editable().is_err());
        assert!(doc.printable().is_ok());
        let target = dir.path().join("blocked.pdf");
        assert!(doc.fill_form(&edits(), &target, &cancel, |_| {}).is_err());
        assert!(!target.exists());
    }
}

#[test]
fn cropped_and_rotated_forms_keep_their_geometry() {
    use serde_json::json;
    for (key, value) in [
        ("/CropBox", json!([10, 15, 550, 660])),
        ("/Rotate", json!(90)),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let input = variant(dir.path(), 5, key, value.clone());
        let output = dir.path().join("filled.pdf");
        open(&input)
            .fill_form(&edits(), &output, &AtomicBool::new(false), |_| {})
            .unwrap();
        let data = Command::new(engine())
            .args(["--json", "--json-key=qpdf", "--json-key=pages"])
            .arg(output)
            .output()
            .unwrap();
        let pdf: serde_json::Value = serde_json::from_slice(&data.stdout).unwrap();
        let page = pdf["pages"][0]["object"].as_str().unwrap();
        assert_eq!(pdf["qpdf"][1][format!("obj:{page}")]["value"][key], value);
    }
}

fn widgets(doc: &Document) -> Vec<serde_json::Value> {
    let value = serde_json::to_value(doc.form.as_ref().unwrap().widgets()).unwrap();
    value.as_array().unwrap().clone()
}

#[test]
fn harmless_settings_keep_every_field() {
    use serde_json::json;
    for (object, key, value) in [
        (4, "/NeedAppearances", json!(true)),
        (2, "/OpenAction", json!(["5 0 R", "/Fit"])),
        (
            2,
            "/OpenAction",
            json!({"/S":"/GoTo","/D":["5 0 R", "/Fit"]}),
        ),
        // Neither button state needs an "/Off" drawing.
        (40, "/AP", json!({"/N":{"/Yes":"41 0 R"}})),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let doc = open(&variant(dir.path(), object, key, value));
        assert_eq!(widgets(&doc).len(), 9, "{key}");
        assert!(!doc.read_only.unwrap().contains("some fields"));
        let out = dir.path().join("filled.pdf");
        doc.fill_form(&edits(), &out, &AtomicBool::new(false), |_| {})
            .unwrap();
        assert_eq!(widgets(&open(&out)).len(), 9);
    }
}

#[test]
fn unsupported_fields_are_left_alone() {
    use serde_json::json;
    let cancel = AtomicBool::new(false);
    let script = json!({"/F":{"/S":"/JavaScript","/JS":"u:"}});
    for (object, key, value, name, partial) in [
        (10, "/AA", script.clone(), "Full name", true),
        // One of two widgets. Both must go, or their values could disagree.
        (14, "/AA", script, "Full name", true),
        (36, "/Ff", json!(1 << 25), "About", true),
        (39, "/Ff", json!(1 << 16), "Agreement", false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let doc = open(&variant(dir.path(), object, key, value));
        assert!(widgets(&doc).iter().all(|w| w["name"] != name));
        assert_eq!(
            doc.read_only.unwrap().contains("some fields"),
            partial,
            "{key}"
        );
        let out = dir.path().join("filled.pdf");
        assert!(doc.fill_form(&edits(), &out, &cancel, |_| {}).is_err());
        assert!(!out.exists());
        let mut supported = edits();
        supported.remove(name);
        doc.fill_form(&supported, &out, &cancel, |_| {}).unwrap();
        assert_eq!(widgets(&open(&out)).len(), widgets(&doc).len());
    }
}

#[test]
fn comb_characters_sit_in_equal_cells() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let input = changed(
        dir.path(),
        &[(10, "/Ff", json!(1 << 24)), (10, "/MaxLen", json!(8))],
    );
    let out = dir.path().join("comb.pdf");
    let changes = Changes::from([("Full name".into(), vec!["MiMi".into()])]);
    open(&input)
        .fill_form(&changes, &out, &AtomicBool::new(false), |_| {})
        .unwrap();
    let data = Command::new(engine())
        .args(["--json=2", "--json-key=qpdf"])
        .arg(&out)
        .output()
        .unwrap();
    let pdf: serde_json::Value = serde_json::from_slice(&data.stdout).unwrap();
    // Saving renumbers objects. Follow the first field to its first widget.
    let objects = &pdf["qpdf"][1];
    let field = objects
        .as_object()
        .unwrap()
        .values()
        .find(|o| o["value"]["/T"] == "u:Full name")
        .unwrap();
    let widget = field["value"]["/Kids"][0].as_str().unwrap();
    let ap = objects[format!("obj:{widget}")]["value"]["/AP"]["/N"]
        .as_str()
        .unwrap();
    let id = ap.split(' ').next().unwrap();
    let stream = Command::new(engine())
        .args([&format!("--show-object={id}"), "--filtered-stream-data"])
        .arg(&out)
        .output()
        .unwrap();
    let text = String::from_utf8(stream.stdout).unwrap();
    let starts: Vec<f64> = text
        .lines()
        .filter(|l| l.ends_with(" Tj"))
        .map(|l| l.split(' ').nth(4).unwrap().parse().unwrap())
        .collect();
    assert_eq!(starts.len(), 4);
    // 466 points over 8 cells. The same letter repeats two cells later.
    for i in 0..2 {
        assert!(
            (starts[i + 2] - starts[i] - 116.5).abs() < 0.01,
            "{starts:?}"
        );
    }
    assert!(starts[0] > 0. && starts[3] < 233.);
}

/// Both lists may point to the same object. The second one must not come back
/// empty, or a form that calculates totals would look safe to fill.
#[test]
fn a_calculation_order_shared_with_the_fields_is_noticed() {
    let mut data = b"%PDF-1.7\n".to_vec();
    let mut places = vec![];
    for (i, body) in [
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields 5 0 R /CO 5 0 R >> >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (total) /V (1) /Rect [72 700 200 720] /P 3 0 R /F 4 >>",
        "[4 0 R]",
    ]
    .iter()
    .enumerate()
    {
        places.push(data.len());
        data.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", i + 1).as_bytes());
    }
    let start = data.len();
    let mut end = String::from("xref\n0 6\n0000000000 65535 f \n");
    for at in places {
        end += &format!("{at:010} 00000 n \n");
    }
    end += &format!("trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n{start}\n%%EOF\n");
    data.extend_from_slice(end.as_bytes());
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("total.pdf");
    fs::write(&path, data).unwrap();
    let doc = Document::open_reader(engine(), path, &AtomicBool::new(false)).unwrap();
    assert!(doc.form.is_none());
    assert!(doc.read_only.unwrap().contains("calculations"));
}

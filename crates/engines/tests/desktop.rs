use foliokite_core::rotation::Rotation;
use foliokite_engines::document::Document;
use std::{fs, path::PathBuf, process::Command, sync::atomic::AtomicBool, time::Instant};

const SAMPLE: &[u8] = include_bytes!("../../../apps/desktop/public/alpine.pdf");

fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}

#[test]
fn inspect_rotate_reopen_and_validate_page_order() {
    let dir = tempfile::tempdir().unwrap();
    let token = AtomicBool::new(false);
    let doc = Document::sample(engine(), SAMPLE, &token).unwrap();
    assert_eq!(doc.pages, 6);
    assert!(doc.preview(7, &token).is_err());
    let copy = dir.path().join("My journal — rotated.pdf");
    let plan = Rotation {
        all: 1,
        overrides: [(2, 0), (3, 3)].into(),
    };
    doc.copy(&plan, &copy, &token, |_| {}).unwrap();
    let reopened = Document::open(engine(), copy.clone(), &token).unwrap();
    assert_eq!(reopened.pages, 6);
    for (n, deg) in [90, 0, 270, 90, 90, 90].into_iter().enumerate() {
        let preview = reopened.preview(n as u32 + 1, &token).unwrap();
        let out = dir.path().join("preview.pdf");
        fs::write(&out, preview).unwrap();
        let output = Command::new(engine())
            .args(["--json", "--json-key=qpdf"])
            .arg(&out)
            .output()
            .unwrap();
        assert!(output.status.success());
        let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let page = json["qpdf"][1]
            .as_object()
            .unwrap()
            .values()
            .map(|obj| &obj["value"])
            .find(|p| p["/Type"] == "/Page")
            .unwrap();
        assert_eq!(page["/Rotate"].as_u64().unwrap_or_default(), deg);
    }
}

#[test]
fn preserves_inputs_on_failure_and_cancel() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("input.pdf");
    let copy = dir.path().join("result.pdf");
    fs::write(&input, SAMPLE).unwrap();
    let token = AtomicBool::new(false);
    let doc = Document::open(engine(), input.clone(), &token).unwrap();
    let plan = Rotation::default();
    assert!(doc.copy(&plan, &input, &token, |_| {}).is_err());
    fs::hard_link(&input, &copy).unwrap();
    assert!(doc.copy(&plan, &copy, &token, |_| {}).is_err());
    assert_eq!(fs::read(&input).unwrap(), SAMPLE);
    fs::remove_file(&copy).unwrap();
    let cancel = AtomicBool::new(true);
    assert_eq!(
        doc.copy(&plan, &copy, &cancel, |_| {}).unwrap_err(),
        "Cancelled"
    );
    assert!(
        doc.copy(&plan, &dir.path().join("absent/test.pdf"), &token, |_| {})
            .is_err()
    );
    fs::write(&input, "invalid").unwrap();
    assert!(doc.copy(&plan, &copy, &token, |_| {}).is_err());
    assert!(Document::open(engine(), input, &token).is_err());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
#[ignore = "Run after generating the M0 --large fixture"]
fn large_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = PathBuf::from("../../tmp/pdfs/m0/large.pdf");
    let token = AtomicBool::new(false);
    let started = Instant::now();
    let doc = Document::open(engine(), path, &token).unwrap();
    eprintln!("{} bytes, inspected in {:?}", doc.bytes, started.elapsed());
    assert!(doc.bytes >= 1_000_000_000);
    assert_eq!(doc.pages, 320);
    for n in [1, 161, 320] {
        let now = Instant::now();
        let data = doc.preview(n, &token).unwrap();
        eprintln!("page {n}: {} bytes in {:?}", data.len(), now.elapsed());
        assert!(data.len() < 5_000_000);
    }
    let copy = dir.path().join("copy.pdf");
    let plan = Rotation {
        all: 0,
        overrides: [(320, 1)].into(),
    };
    let save = Instant::now();
    doc.copy(&plan, &copy, &token, |s| {
        eprintln!("{s} {:?}", save.elapsed())
    })
    .unwrap();
    let reopened = Document::open(engine(), copy, &token).unwrap();
    assert_eq!(doc.pages, reopened.pages);
    eprintln!("Save, validate and reopen: {:?}", save.elapsed());
}

#[test]
fn unavailable_engine_and_cancel_during_validation_do_not_publish() {
    let dir = tempfile::tempdir().unwrap();
    let token = AtomicBool::new(false);
    assert!(Document::sample(dir.path().join("unavailable"), SAMPLE, &token).is_err());
    let source = dir.path().join("Données #1 & friends (2).pdf");
    fs::write(&source, SAMPLE).unwrap();
    let doc = Document::open(engine(), source.clone(), &token).unwrap();
    let out = dir.path().join("cancelled.pdf");
    let result = doc.copy(&Rotation::default(), &out, &token, |stage| {
        if stage == "Checking copy" {
            token.store(true, std::sync::atomic::Ordering::Relaxed)
        }
    });
    assert_eq!(result.unwrap_err(), "Cancelled");
    assert!(!out.exists());
    assert_eq!(fs::read(source).unwrap(), SAMPLE);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
#[ignore = "Run with tests/m0/fixtures.py --large and a local qpdf binary"]
fn release_workloads() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tmp/pdfs/m0");
    let folder = tempfile::tempdir().unwrap();
    let cancel = AtomicBool::new(false);
    for (name, pages) in [("text", 100), ("jpeg", 16), ("large", 320)] {
        let now = Instant::now();
        let doc = Document::open(engine(), root.join(format!("{name}.pdf")), &cancel).unwrap();
        assert_eq!(doc.pages, pages);
        let first = doc.preview(1, &cancel).unwrap();
        let start = now.elapsed();
        assert!(first.starts_with(b"%PDF-"));
        let now = Instant::now();
        let last = doc.preview(pages, &cancel).unwrap();
        let jump = now.elapsed();
        assert!(last.starts_with(b"%PDF-"));
        let output = folder.path().join(format!("{name} — rotated.pdf"));
        let now = Instant::now();
        let bytes = doc
            .copy(
                &Rotation {
                    all: 0,
                    overrides: [(pages, 1)].into(),
                },
                &output,
                &cancel,
                |_| {},
            )
            .unwrap();
        let reopened = Document::open(engine(), output, &cancel).unwrap();
        assert_eq!(reopened.pages, pages);
        println!(
            "{name}: {} bytes, first fragment {start:?}, last {jump:?}, export+validate+reopen {:?}, output {bytes} bytes",
            doc.bytes,
            now.elapsed()
        );
    }
}

#[test]
fn bounded_range_reads_and_revision_checks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("some notes.pdf");
    fs::write(&path, SAMPLE).unwrap();
    let doc = Document::open_reader(engine(), path.clone(), &AtomicBool::new(false)).unwrap();
    assert_eq!(doc.read_range(3, 10).unwrap(), SAMPLE[3..13]);
    assert!(doc.read_range(0, 0).is_err());
    assert!(doc.read_range(0, 1_048_577).is_err());
    assert!(doc.read_range(u64::MAX, 10).is_err());
    assert!(doc.read_range(doc.bytes - 1, 2).is_err());
    assert!(doc.outline().unwrap().is_array());
    fs::write(path, b"changed").unwrap();
    assert!(doc.read_range(0, 1).is_err());
}

#[test]
fn reader_never_rewrites_a_form_or_certified_document() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("form.pdf");
    let cancel = AtomicBool::new(false);
    for (entry, signed) in [
        ("/AcroForm << /Fields [6 0 R] >>", false),
        ("/Perms << /DocMDP 4 0 R >>", true),
        ("/AcroForm << /Fields [5 0 R] >>", true),
    ] {
        let widgets = if entry.contains("5 0 R") {
            "/Annots [5 0 R]"
        } else if entry.contains("6 0 R") {
            "/Annots [6 0 R]"
        } else {
            ""
        };
        // Structural fixture only. No certificate or cryptographic validity is implied.
        let pdf = format!(
            "%PDF-1.6
1 0 obj << /Type /Catalog /Pages 2 0 R {entry} >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] {widgets} >> endobj
4 0 obj << /Type /Sig >> endobj
5 0 obj << /Type /Annot /Subtype /Widget /Rect [20 20 80 80] /FT /Sig /T (Sample) /V 4 0 R >> endobj
6 0 obj << /Type /Annot /Subtype /Widget /Rect [20 20 80 80] /FT /Tx /T (Name) >> endobj
trailer << /Size 7 /Root 1 0 R >>
%%EOF
"
        );
        fs::write(&path, &pdf).unwrap();
        let doc = Document::open_reader(engine(), path.clone(), &cancel).unwrap();
        let reason = doc.read_only.unwrap();
        assert_eq!(reason.contains("Signature present · not verified"), signed);
        assert_eq!(doc.read_range(0, 5).unwrap(), b"%PDF-");
        assert!(Document::open(engine(), path.clone(), &cancel).is_err());
        assert!(
            doc.copy(
                &Rotation::default(),
                &dir.path().join("out.pdf"),
                &cancel,
                |_| {}
            )
            .is_err()
        );
        assert!(!dir.path().join("out.pdf").exists());
        assert_eq!(fs::read_to_string(&path).unwrap(), pdf);
    }
}

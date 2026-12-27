use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{
    Document,
    ocr::{Engine, Input},
};
use std::{path::PathBuf, sync::atomic::AtomicBool, time::Instant};
fn bin() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}
fn engine() -> Engine {
    let dir = PathBuf::from(
        std::env::var_os("OCR_DIR").unwrap_or_else(|| "../../apps/desktop/src-tauri/engine".into()),
    );
    Engine {
        binary: std::env::var_os("OCR_BINARY")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                dir.join(if cfg!(windows) {
                    "tesseract.exe"
                } else {
                    "tesseract"
                })
            }),
        data: std::env::var_os("OCR_DATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| dir.join("tessdata")),
    }
}

#[test]
fn incomplete_installation_is_unavailable() {
    let tmp = tempfile::tempdir().unwrap();
    let engine = Engine {
        binary: tmp.path().join("tesseract"),
        data: tmp.path().into(),
    };
    assert!(!engine.available());
    std::fs::write(&engine.binary, []).unwrap();
    std::fs::write(engine.data.join("eng.traineddata"), []).unwrap();
    assert!(!engine.available());
}

#[test]
#[ignore = "Run with Tesseract and generated scan fixtures"]
fn benchmark() {
    let tmp = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tmp");
    std::fs::create_dir_all(tmp.join("m4")).unwrap();
    let c = AtomicBool::new(false);
    for f in std::env::var("OCR_FILES")
        .unwrap_or("scan jpeg".into())
        .split_whitespace()
    {
        let src = Document::open(bin(), tmp.join(format!("pdfs/m0/{f}.pdf")), &c).unwrap();
        let now = Instant::now();
        let mut job = src.start_ocr(engine(), Rotation::default(), &c).unwrap();
        for n in 1..=src.pages {
            assert!(job.step(&src, n, Input::Auto, &c).unwrap());
            if n % 40 == 0 {
                println!("{n} pages in {:?}", now.elapsed())
            }
        }
        let (output, report) = job.finish(&src, &c).unwrap();
        println!(
            "{f} {:?} added {}, words {}, marked {}, unclear {}, empty {}",
            now.elapsed(),
            report.added,
            report.words,
            report.uncertain.len(),
            report.unclear,
            report.empty.len()
        );
        assert_eq!(report.added, src.pages);
        // These scans are clean, so none should ask for a full check.
        assert_eq!(report.unclear, 0);
        let prepared = output.unwrap();
        let words = prepared.pdf.recognized_words(1).unwrap();
        assert!(words.iter().any(|w| w.text == "Warehouse"));
        let dest = tmp.join(format!("m4/{f}.pdf"));
        assert!(!dest.exists(), "Use a fresh benchmark output directory");
        prepared.save(&src, &dest, &c).unwrap();
    }
}

#[test]
#[ignore = "Run after tests/m4/mixed.py with the English OCR engine"]
fn mixed_pages() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tmp/m4");
    let c = AtomicBool::new(false);
    let src = Document::open(bin(), root.join("mixed.pdf"), &c).unwrap();
    let mut plan = Rotation::default();
    plan.overrides.insert(5, 3);
    let mut job = src.start_ocr(engine(), plan, &c).unwrap();
    for n in 1..=5 {
        let direct = job.step(&src, n, Input::Auto, &c).unwrap();
        assert_eq!(direct, n == 3 || n == 5, "page {n}");
        if !direct {
            src.for_render(n, &c).unwrap();
            let png;
            let input = if n == 2 {
                Input::Existing
            } else {
                png = std::fs::read(root.join(format!("page{n}.png"))).unwrap();
                Input::Png(&png)
            };
            job.step(&src, n, input, &c).unwrap();
        }
    }
    let (result, report) = job.finish(&src, &c).unwrap();
    assert_eq!(report.existing, [2]);
    assert_eq!(report.empty, [4]);
    assert_eq!(report.added, 3);
    let result = result.unwrap();
    for n in [1, 3, 5] {
        let words = result.pdf.recognized_words(n).unwrap();
        let word = words.iter().find(|w| w.text == "Warehouse").unwrap();
        let (x, y) = match n {
            1 => (0.846, 0.044),
            3 => (0.070, 0.158),
            _ => (0.158, 0.729),
        };
        println!("Page {n} {:?}", word);
        assert!((word.x - x).abs() < 0.035 && (word.y - y).abs() < 0.035);
    }
    let dest = root.join("mixed-result.pdf");
    result.save(&src, &dest, &c).unwrap();
    let mut skipped = src.start_ocr(engine(), Rotation::default(), &c).unwrap();
    skipped.step(&src, 2, Input::Existing, &c).unwrap();
    assert!(skipped.step(&src, 2, Input::Existing, &c).is_err());
    assert!(skipped.finish(&src, &c).unwrap().0.is_none());
    let mut cancelled = src.start_ocr(engine(), Rotation::default(), &c).unwrap();
    c.store(true, std::sync::atomic::Ordering::Relaxed);
    assert_eq!(
        cancelled.step(&src, 1, Input::Auto, &c).unwrap_err(),
        "Cancelled"
    );
}

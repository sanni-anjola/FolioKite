//! Crop, page numbers and stamps on pages that are turned, moved and scaled.
use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{Document, marks::Mark, optimize::Task};
use image::GrayImage;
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
fn no() -> AtomicBool {
    AtomicBool::new(false)
}
fn read(path: &Path) -> Document {
    Document::open_reader(engine(), path.to_owned(), &no()).unwrap()
}
fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}
/// One page for each quarter turn, with a moved crop. Only page 1 has a font.
fn turned(folder: &Path) -> PathBuf {
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Count 4 /Kids [3 0 R 4 0 R 5 0 R 6 0 R] >>".into(),
    ];
    for i in 0..4 {
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [10 20 410 620] /CropBox [40 60 400 600] /Rotate {} {} /Contents 7 0 R /Resources << /Font << /F1 8 0 R >> >> >>",
            i * 90,
            if i == 3 { "/UserUnit 2" } else { "" }
        ));
    }
    let mut text = String::from("0.5 g 60 80 40 30 re f 330 540 50 40 re f 0 g\n");
    for (x, y, word) in [
        (80, 500, "NorthWest"),
        (260, 480, "East"),
        (90, 130, "South"),
        (220, 320, "Middle"),
    ] {
        text += &format!("BT /F1 20 Tf {x} {y} Td ({word}) Tj ET\n");
    }
    // The page leaves a transform behind, as real files do.
    text += "2 0 0 2 30 30 cm";
    objects.push(stream("", &text));
    objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into());
    let mut data = b"%PDF-1.7\n".to_vec();
    let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
    for (i, body) in objects.iter().enumerate() {
        table += &format!("{:010} 00000 n \n", data.len());
        data.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", i + 1).as_bytes());
    }
    let start = data.len();
    data.extend_from_slice(
        format!(
            "{table}trailer\n<< /Root 1 0 R /Size {} >>\nstartxref\n{start}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    let path = folder.join("turned.pdf");
    fs::write(&path, data).unwrap();
    path
}
fn picture(path: &Path, n: u32) -> GrayImage {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("page");
    let n = n.to_string();
    let status = Command::new("pdftoppm")
        .args([
            "-r",
            "100",
            "-png",
            "-cropbox",
            "-singlefile",
            "-f",
            &n,
            "-l",
            &n,
        ])
        .args([path, &base])
        .status()
        .unwrap();
    assert!(status.success());
    image::open(base.with_extension("png"))
        .unwrap()
        .into_luma8()
}
fn text(path: &Path, n: u32) -> String {
    let n = n.to_string();
    let out = Command::new("pdftotext")
        .args(["-cropbox", "-layout", "-f", &n, "-l", &n])
        .arg(path)
        .arg("-")
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap()
}
fn make(doc: &Document, task: Value, plan: &Rotation, to: &Path) {
    let task: Task = serde_json::from_value(task).unwrap();
    let result = doc.prepare(task, plan, &no(), |_| {}).unwrap();
    assert!(result.profile.is_none());
    result.save(doc, to, &no()).unwrap();
}

#[test]
fn crops_what_people_see_on_every_turn() {
    let dir = tempfile::tempdir().unwrap();
    let source = turned(dir.path());
    let doc = read(&source);
    let saved = dir.path().join("cropped.pdf");
    let (l, t, r, b) = (0.1, 0.2, 0.25, 0.05);
    make(
        &doc,
        json!({"kind": "crop", "left": l, "top": t, "right": r, "bottom": b, "from": 1, "to": 4}),
        &Rotation::default(),
        &saved,
    );
    for n in 1..=4 {
        let (before, after) = (picture(&source, n), picture(&saved, n));
        let (w, h) = (f64::from(before.width()), f64::from(before.height()));
        let (x, y) = ((w * l) as u32, (h * t) as u32);
        assert!(
            (f64::from(after.width()) - w * (1. - l - r)).abs() < 3.,
            "page {n}"
        );
        assert!(
            (f64::from(after.height()) - h * (1. - t - b)).abs() < 3.,
            "page {n}"
        );
        // Compare in small blocks: letters can move by part of a pixel.
        let mut off = 0;
        for by in 0..(after.height() - 6) / 6 {
            for bx in 0..(after.width() - 6) / 6 {
                let sum = |image: &GrayImage, x: u32, y: u32| -> i32 {
                    (0..36)
                        .map(|i| i32::from(image.get_pixel(x + i % 6, y + i / 6)[0]))
                        .sum()
                };
                let d = sum(&before, x + bx * 6, y + by * 6) - sum(&after, bx * 6, by * 6);
                off += i32::from(d.abs() > 36 * 110);
            }
        }
        assert!(off < 12, "page {n}: {off} blocks differ");
    }
    // Only the chosen page changes, and the hidden part is still in the file.
    let one = dir.path().join("one.pdf");
    make(
        &doc,
        json!({"kind": "crop", "left": 0.5, "top": 0, "right": 0, "bottom": 0, "from": 1, "to": 1}),
        &Rotation::default(),
        &one,
    );
    assert_eq!(picture(&one, 2), picture(&source, 2));
    let all = Command::new("pdftotext")
        .arg(&one)
        .arg("-")
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&all.stdout).contains("NorthWest"));
}

#[test]
fn numbers_stand_upright_where_people_see_them() {
    let dir = tempfile::tempdir().unwrap();
    let source = turned(dir.path());
    let doc = read(&source);
    // The last page is also turned in the app before saving.
    let plan = Rotation {
        all: 0,
        overrides: [(4, 1)].into(),
    };
    let saved = dir.path().join("numbered.pdf");
    make(
        &doc,
        json!({"kind": "number", "from": 2, "to": 4, "start": 7, "style": "words",
            "side": "right", "top": false, "size": 12, "margin": 20}),
        &plan,
        &saved,
    );
    assert!(!text(&saved, 1).contains("Page"));
    for n in 2..=4u32 {
        let words = format!("Page {} of 9", n + 5);
        assert!(
            text(&saved, n).contains(&words),
            "page {n}: {}",
            text(&saved, n)
        );
        let after = picture(&saved, n);
        let (w, h) = (after.width(), after.height());
        // Points on the page to pixels at 100 dpi. Poppler draws a page with a
        // UserUnit of 2 at half its size.
        let unit = if n == 4 { 2. } else { 1. };
        let px = |points: f64| (points * 100. / 72. / unit) as u32;
        let ink = |x: u32, y: u32, r: u32, b: u32| {
            (y..b)
                .flat_map(|y| (x..r).map(move |x| (x, y)))
                .filter(|&(x, y)| after.get_pixel(x, y)[0] < 128)
                .count()
        };
        let line = ink(
            w - px(20. + 75.),
            h - px(20. + 15.),
            w - px(19.),
            h - px(19.),
        );
        assert!(
            line > 30,
            "page {n} has its number at the bottom right: {line}"
        );
        assert_eq!(
            ink(w - px(18.), h - px(36.), w, h),
            0,
            "page {n} keeps its margin"
        );
    }
    for wrong in [
        json!({"from": 0, "to": 2}),
        json!({"from": 1, "to": 5}),
        json!({"size": 200}),
    ] {
        let mut task = json!({"kind": "number", "from": 1, "to": 4, "start": 1, "style": "plain",
            "side": "center", "top": true, "size": 10, "margin": 20});
        task.as_object_mut()
            .unwrap()
            .extend(wrong.as_object().unwrap().clone());
        let task: Task = serde_json::from_value(task).unwrap();
        assert!(
            doc.prepare(task, &Rotation::default(), &no(), |_| {})
                .is_err()
        );
    }
}

#[test]
fn stamps_are_words_in_a_colored_box() {
    let dir = tempfile::tempdir().unwrap();
    let source = turned(dir.path());
    let doc = read(&source);
    let marks: Vec<Mark> = serde_json::from_value(json!([
        {"page": 1, "turns": 0, "kind": "stamp", "x": 60, "y": 200, "width": 170, "height": 48,
            "text": "APPROVED", "note": "29 Dec 2026", "color": [20, 120, 80]},
        {"page": 2, "turns": 0, "kind": "stamp", "x": 60, "y": 100, "width": 120, "height": 40,
            "text": "DRAFT", "note": "", "color": [190, 50, 50]}
    ]))
    .unwrap();
    let saved = dir.path().join("stamped.pdf");
    doc.mark_copy(&marks, &Rotation::default(), &saved, &no(), |_| {})
        .unwrap();
    assert!(text(&saved, 1).contains("APPROVED") && text(&saved, 1).contains("29 Dec 2026"));
    assert!(text(&saved, 2).contains("DRAFT"));
    let bad = |mark: Value| {
        let marks: Vec<Mark> = serde_json::from_value(json!([mark])).unwrap();
        doc.mark_copy(
            &marks,
            &Rotation::default(),
            &dir.path().join("bad.pdf"),
            &no(),
            |_| {},
        )
        .is_err()
    };
    assert!(bad(
        json!({"page": 1, "turns": 0, "kind": "stamp", "x": 60, "y": 200, "width": 170,
        "height": 48, "text": " ", "note": "", "color": [0, 0, 0]})
    ));
    if let Some(folder) = std::env::var_os("FOLIOKITE_KEEP") {
        fs::copy(&saved, Path::new(&folder).join("stamped.pdf")).unwrap();
    }
}

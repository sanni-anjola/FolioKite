use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{
    Document, changes::Changes, optimize::Prepared, redact::Redaction,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
};

const SECRET: &str = "ZEBRA9471";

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
fn output(cmd: &mut Command) -> Vec<u8> {
    let out = cmd.output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}
fn hex(text: &str) -> String {
    text.bytes().map(|b| format!("{b:02X}")).collect()
}
/// UTF-16, the way PDF writes text that isn't plain Latin.
fn wide(text: &str) -> Vec<u8> {
    text.encode_utf16().flat_map(u16::to_be_bytes).collect()
}

/// A PDF written object by object, with an earlier revision left inside.
struct Raw {
    data: Vec<u8>,
    previous: usize,
}
impl Raw {
    fn new() -> Self {
        Self {
            data: b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n".to_vec(),
            previous: 0,
        }
    }
    fn revise(&mut self, objects: &[(usize, String)], size: usize, trailer: &str) {
        let mut places = vec![];
        for (id, body) in objects {
            places.push((*id, self.data.len()));
            self.data
                .extend_from_slice(format!("{id} 0 obj\n{body}\nendobj\n").as_bytes());
        }
        let start = self.data.len();
        let mut table = String::from("xref\n");
        if self.previous == 0 {
            table += "0 1\n0000000000 65535 f \n";
        }
        for (id, at) in places {
            table += &format!("{id} 1\n{at:010} 00000 n \n");
        }
        let previous = match self.previous {
            0 => String::new(),
            n => format!("/Prev {n}"),
        };
        table += &format!(
            "trailer\n<< /Root 1 0 R /Size {size} {trailer} {previous} >>\nstartxref\n{start}\n%%EOF\n"
        );
        self.data.extend_from_slice(table.as_bytes());
        self.previous = start;
    }
}
fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// Three pages. The secret is on page 1 and, unseen, in many other places.
fn trap(folder: &Path, layers: bool) -> PathBuf {
    let s = SECRET;
    let h = hex(s);
    let w: String = wide(s).iter().map(|b| format!("{b:02X}")).collect();
    let xmp = format!("<x:xmpmeta><title>{s}</title></x:xmpmeta>");
    let shared = "<< /Font << /F1 11 0 R /F2 12 0 R /B 11 0 R >> /XObject << /Form 13 0 R /Pic 14 0 R /Fine 35 0 R >> /Properties << /MC0 << /Metadata 20 0 R >> >> >>";
    let mut objects = vec![
        (
            1,
            format!(
                "<< /Type /Catalog /Pages 2 0 R /Outlines 15 0 R /Metadata 20 0 R /StructTreeRoot 21 0 R /MarkInfo << /Marked true >> /Names << /Dests << /Names [(section.{s}) [3 0 R /Fit]] >> /EmbeddedFiles << /Names [({s}.txt) 23 0 R] >> >> /PageLabels << /Nums [0 << /P ({s}) >>] >> {} >>",
                if layers {
                    "/OCProperties << /OCGs [30 0 R] /D << /OFF [30 0 R] /Order [30 0 R] >> >>"
                } else {
                    ""
                }
            ),
        ),
        (2, "<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>".into()),
        // The page to redact.
        (
            3,
            format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Contents 6 0 R /Resources 10 0 R /StructParents 0 /Annots [16 0 R 17 0 R] /PieceInfo << /App << /Private ({s}) >> >> /Thumb 14 0 R >>"),
        ),
        // Kept, turned and cropped, with the same resources as page 1.
        (
            4,
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /CropBox [20 30 380 480] /Rotate 90 /Contents 7 0 R /Resources 10 0 R /Annots 18 0 R /Metadata 20 0 R /PieceInfo << /App << /Private 20 0 R >> >> /B [31 0 R] /AA << /O << /S /JavaScript /JS 20 0 R >> >> >>".into(),
        ),
        // Holds a file that can't be seen, so it has to become a picture too.
        (
            5,
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Contents 8 0 R /Resources 10 0 R /Annots [24 0 R] >>".into(),
        ),
        (
            6,
            stream(
                "",
                &format!("/Span << /ActualText ({s}) >> BDC BT /F1 24 Tf 60 400 Td ({s}) Tj ET EMC\nBT /F1 18 Tf 60 360 Td <{h}> Tj ET\nBT /F2 18 Tf 60 330 Td <{w}> Tj ET\nBT /F1 18 Tf 60 300 Td [(ZEB) -20 (RA9) 10 (471)] TJ ET\nBT 3 Tr /F1 18 Tf 60 400 Td ({s}) Tj ET\n/Form Do q 200 0 0 40 60 200 cm /Pic Do Q\nBT 0 Tr /F1 14 Tf 60 100 Td (Stays visible) Tj ET"),
            ),
        ),
        (
            7,
            stream("", "BT /F1 18 Tf 60 400 Td (Second page) Tj ET BT /B 18 Tf 60 300 Td (Bold name) Tj ET /Fine Do"),
        ),
        (8, stream("", "BT /F1 18 Tf 60 400 Td (Third page) Tj ET")),
        (10, shared.into()),
        (11, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into()),
        (
            12,
            "<< /Type /Font /Subtype /Type0 /BaseFont /Helvetica /Encoding /Identity-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Helvetica /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>] >>".into(),
        ),
        (
            13,
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 400 500] /Resources << /Font << /F1 11 0 R >> >>",
                &format!("BT /F1 18 Tf 60 270 Td ({s}) Tj ET"),
            ),
        ),
        (
            14,
            stream(
                "/Type /XObject /Subtype /Image /Width 9 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Metadata 20 0 R",
                s,
            ),
        ),
        (15, "<< /Type /Outlines /First 19 0 R /Last 19 0 R /Count 1 >>".into()),
        (
            16,
            format!("<< /Type /Annot /Subtype /Text /Rect [300 400 320 420] /Contents <FEFF{w}> /T ({s}) >>"),
        ),
        (
            17,
            format!("<< /Type /Annot /Subtype /Link /Rect [60 390 200 420] /A << /S /URI /URI (https://example.com/{s}) >> >>"),
        ),
        (
            18,
            format!(
                "[<< /Type /Annot /Subtype /Link /Rect [60 390 90 410] /Dest [3 0 R /XYZ 0 0 0] >> << /Type /Annot /Subtype /Link /Rect [60 290 90 310] /A << /S /GoTo /D (section.{s}) >> >> << /Type /Annot /Subtype /Text /F 2 /Rect [0 0 9 9] /Contents ({s}) >> << /Type /Annot /Subtype /Text /P 4 0 R /Rect [100 300 120 320] /Contents (Fine to keep) /AA << /E << /S /JavaScript /JS ({s}) >> >> /StructParent 3 >> << /Type /Annot /Subtype /Link /Rect [60 190 90 210] /A << /S /URI /URI (https://example.com/kept) >> >>]"
            ),
        ),
        (
            19,
            format!("<< /Title ({s}) /Parent 15 0 R /Dest [3 0 R /Fit] >>"),
        ),
        (20, stream("/Type /Metadata /Subtype /XML", &xmp)),
        (21, "<< /Type /StructTreeRoot /K 22 0 R >>".into()),
        (
            22,
            format!("<< /Type /StructElem /S /P /P 21 0 R /Pg 3 0 R /K 0 /ActualText ({s}) /Alt <FEFF{w}> >>"),
        ),
        (
            23,
            format!("<< /Type /Filespec /F ({s}.txt) /EF << /F 25 0 R >> >>"),
        ),
        (
            24,
            format!("<< /Type /Annot /Subtype /FileAttachment /Rect [60 300 80 320] /FS 23 0 R /Contents ({s}) >>"),
        ),
        (25, stream("/Type /EmbeddedFile", s)),
        (26, format!("<< /Title ({s}) /Author <FEFF{w}> >>")),
        (30, format!("<< /Type /OCG /Name ({s}) >>")),
        (31, format!("<< /P 4 0 R /N 31 0 R /V 31 0 R /T << /I << /Title ({s}) >> /F 31 0 R >> >>")),
        // Used on page 2, with notes and a leftover inside.
        (
            35,
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 400 500] /PieceInfo << /App << /Private 20 0 R >> >> /Resources << /Font << /F1 11 0 R >> /XObject << /Left 13 0 R >> >>",
                "BT /F1 14 Tf 60 250 Td (Inside a form) Tj ET",
            ),
        ),
    ];
    let mut raw = Raw::new();
    let info = "/Info 26 0 R";
    // The first revision shows the secret on page 2 as well.
    let second = objects.iter().position(|(id, _)| *id == 7).unwrap();
    let final_text = objects[second].1.clone();
    objects[second].1 = stream("", &format!("BT /F1 18 Tf 60 400 Td ({s}) Tj ET"));
    raw.revise(&objects, 36, info);
    raw.revise(&[(7, final_text)], 36, info);
    let path = folder.join("trap.pdf");
    fs::write(&path, raw.data).unwrap();
    path
}

fn picture(path: &Path, n: u32) -> Vec<u8> {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("page");
    output(
        Command::new("pdftoppm")
            .args(["-r", "150", "-png", "-cropbox", "-singlefile", "-f"])
            .arg(n.to_string())
            .arg("-l")
            .arg(n.to_string())
            .args([path, &base]),
    );
    fs::read(base.with_extension("png")).unwrap()
}
fn redact(doc: &Document, order: Value, plan: Rotation) -> (Vec<u32>, Prepared) {
    let order: Redaction = serde_json::from_value(order).unwrap();
    let (mut job, pages) = doc.start_redaction(order, plan, &no()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    for &n in &pages {
        // The app draws what the job gives it, never the document itself.
        let page = dir.path().join("page.pdf");
        fs::write(&page, job.page(doc, n, &no()).unwrap()).unwrap();
        job.picture(doc, n, &picture(&page, 1), &no()).unwrap();
    }
    (pages, job.finish(doc, &no(), |_| {}).unwrap())
}
/// Boxes over everything on page 1 except its last line.
fn boxes() -> Value {
    json!([
        {"page": 1, "x": 0.1, "y": 0.12, "width": 0.85, "height": 0.3},
        {"page": 1, "x": 0.1, "y": 0.42, "width": 0.7, "height": 0.2}
    ])
}
fn contains(data: &[u8], needle: &[u8]) -> bool {
    data.windows(needle.len()).any(|w| w == needle)
}
/// Every way the secret could still be written in a file, after unpacking it.
fn traces(path: &Path) -> Vec<String> {
    let dir = tempfile::tempdir().unwrap();
    let open = dir.path().join("open.pdf");
    output(
        Command::new(engine())
            .args([
                "--stream-data=uncompress",
                "--decode-level=all",
                "--object-streams=disable",
                "--preserve-unreferenced",
            ])
            .args([path, &open]),
    );
    let json = output(
        Command::new(engine())
            .args(["--json", "--json-key=qpdf", "--json-stream-data=none"])
            .arg(path),
    );
    let text = output(Command::new("pdftotext").arg(path).arg("-"));
    let mut found = vec![];
    // Kerning splits the word, so its parts count as well.
    for word in [SECRET, "ZEB", "9471"] {
        let forms = [
            ("text", word.as_bytes().to_vec()),
            ("UTF-16", wide(word)),
            ("hex", hex(word).into_bytes()),
            ("small hex", hex(word).to_lowercase().into_bytes()),
            (
                "UTF-16 hex",
                wide(word)
                    .iter()
                    .flat_map(|b| format!("{b:02x}").into_bytes())
                    .collect(),
            ),
        ];
        for (place, data) in [
            ("file", fs::read(path).unwrap()),
            ("unpacked file", fs::read(&open).unwrap()),
            ("objects", json.clone()),
            ("words", text.clone()),
        ] {
            for (form, needle) in &forms {
                if contains(&data, needle) {
                    found.push(format!("{word} as {form} in the {place}"));
                }
            }
        }
    }
    found
}
fn page_text(path: &Path, n: u32) -> String {
    let n = n.to_string();
    String::from_utf8(output(
        Command::new("pdftotext")
            .args(["-f", &n, "-l", &n])
            .arg(path)
            .arg("-"),
    ))
    .unwrap()
}
fn dark(path: &Path, n: u32, [x, y, r, b]: [f64; 4]) -> bool {
    let image = image::load_from_memory(&picture(path, n))
        .unwrap()
        .into_luma8();
    let (w, h) = (f64::from(image.width()), f64::from(image.height()));
    let mut all = true;
    for row in (y * h) as u32 + 2..(b * h) as u32 - 2 {
        for column in (x * w) as u32 + 2..(r * w) as u32 - 2 {
            all &= image.get_pixel(column, row)[0] < 25;
        }
    }
    all
}

#[test]
fn nothing_of_the_secret_is_left() {
    let dir = tempfile::tempdir().unwrap();
    let source = trap(dir.path(), false);
    let before = fs::read(&source).unwrap();
    // The trap itself has to work, or its silence would prove nothing.
    let traces_before = traces(&source);
    for place in ["file", "unpacked file", "objects", "words"] {
        assert!(traces_before.iter().any(|t| t.ends_with(place)), "{place}");
    }
    let doc = read(&source);
    assert!(!doc.repaired);
    let (pages, result) = redact(
        &doc,
        json!({"areas": boxes(), "all": false}),
        Rotation::default(),
    );
    // Page 3 hides a file, so it moves over as a picture too.
    assert_eq!(pages, [1, 3]);
    assert!(result.pdf.is_redacted_copy());
    let saved = dir.path().join("saved.pdf");
    result.save(&doc, &saved, &no()).unwrap();
    assert_eq!(traces(&saved), Vec::<String>::new());
    assert_eq!(fs::read(&source).unwrap(), before);

    assert_eq!(read(&saved).pages, 3);
    assert_eq!(page_text(&saved, 1).trim(), "");
    assert!(dark(&saved, 1, [0.1, 0.12, 0.95, 0.42]));
    assert!(dark(&saved, 1, [0.1, 0.42, 0.8, 0.62]));
    // The line outside the boxes is still there to read.
    assert!(!dark(&saved, 1, [0.1, 0.75, 0.6, 0.85]));
    // The other page keeps its text, look, font named like a page entry and web
    // link. Its note is gone.
    let second = page_text(&saved, 2);
    for words in ["Second page", "Bold name", "Inside a form"] {
        assert!(second.contains(words), "{words} in {second}");
    }
    let raw = output(
        Command::new(engine())
            .args(["--json", "--json-key=qpdf"])
            .arg(&saved),
    );
    assert!(!contains(&raw, b"Fine to keep"));
    assert!(contains(&raw, b"https://example.com/kept"));
    for gone in ["JavaScript", "/GoTo", "/Dest", "/Outlines", "/Metadata"] {
        assert!(!contains(&raw, gone.as_bytes()), "{gone}");
    }
    let look = |path| {
        image::load_from_memory(&picture(path, 2))
            .unwrap()
            .into_luma8()
    };
    assert_eq!(look(&saved).dimensions(), look(&source).dimensions());
}

/// The same name is on a page with a box and in comments on another one.
#[test]
fn comments_on_other_pages_stay_only_on_request() {
    let dir = tempfile::tempdir().unwrap();
    let mut objects = vec![
        (1, "<< /Type /Catalog /Pages 2 0 R >>".into()),
        (2, "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>".into()),
        (3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>".into()),
        (4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> /Annots [8 0 R 9 0 R 10 0 R 11 0 R 12 0 R 13 0 R] >>".into()),
        (5, stream("", &format!("BT /F1 24 Tf 60 400 Td ({SECRET}) Tj ET"))),
        (6, stream("", "BT /F1 18 Tf 60 400 Td (Second page) Tj ET")),
        (7, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into()),
    ];
    let note = |id: usize, kind: &str, more: String| {
        (
            id,
            format!("<< /Type /Annot /Subtype /{kind} /Rect [60 200 90 230] {more} >>"),
        )
    };
    objects.extend([
        // A closed note with its window, the reply to it, and who wrote a mark.
        note(
            8,
            "Text",
            format!("/Contents ({SECRET} called) /Popup 9 0 R"),
        ),
        note(9, "Popup", "/Parent 8 0 R".into()),
        note(
            10,
            "Text",
            format!("/Contents (Yes) /RC (<p>{SECRET}</p>) /IRT 8 0 R"),
        ),
        note(
            11,
            "Highlight",
            format!("/T ({SECRET}) /QuadPoints [60 230 90 230 60 200 90 200]"),
        ),
        note(
            12,
            "Link",
            "/A << /S /URI /URI (https://example.com/kept) >>".into(),
        ),
        // Never shown on the screen, so nobody could decide to keep it.
        note(13, "Text", "/F 32 /Contents (Unseen)".into()),
    ]);
    let mut raw = Raw::new();
    raw.revise(&objects, 14, "");
    let source = dir.path().join("notes.pdf");
    fs::write(&source, raw.data).unwrap();
    let doc = read(&source);
    let areas = json!([{"page": 1, "x": 0.1, "y": 0.1, "width": 0.8, "height": 0.2}]);
    let make = |order: Value, name: &str| {
        let (pages, result) = redact(&doc, order, Rotation::default());
        assert_eq!(pages, [1]);
        let saved = dir.path().join(name);
        result.save(&doc, &saved, &no()).unwrap();
        assert!(page_text(&saved, 2).contains("Second page"));
        let raw = output(
            Command::new(engine())
                .args(["--json", "--json-key=qpdf"])
                .arg(&saved),
        );
        assert!(contains(&raw, b"https://example.com/kept"));
        assert!(!contains(&raw, b"Unseen"));
        saved
    };
    // Without a word about comments, they go.
    let clean = make(json!({"areas": areas, "all": false}), "clean.pdf");
    assert_eq!(traces(&clean), Vec::<String>::new());
    assert!(read(&clean).comments(&no()).unwrap().is_empty());
    let kept = make(
        json!({"areas": areas, "all": false, "comments": true}),
        "kept.pdf",
    );
    assert_eq!(read(&kept).comments(&no()).unwrap().len(), 3);
    assert!(!traces(&kept).is_empty());
}

/// A text box from another app says the name in plain sight. Pages that become
/// pictures must not carry it over as pixels.
#[test]
fn pictures_show_no_comment_that_goes() {
    let dir = tempfile::tempdir().unwrap();
    let look = |id: usize, color: &str| {
        (
            id,
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 100 50]",
                &format!("{color} rg 0 0 100 50 re f"),
            ),
        )
    };
    // Red is a text box, green something that no reader knows and blue the answer
    // in a form, on both pages.
    let annotations = "[<< /Type /Annot /Subtype /FreeText /F 4 /Rect [60 300 160 350] /Contents (Name) /DA (/F1 12 Tf) /AP << /N 7 0 R >> >> << /Type /Annot /Subtype /Unheard /F 4 /Rect [60 200 160 250] /AP << /N 9 0 R >> >> << /Type /Annot /Subtype /Widget /FT /Tx /T (field) /F 4 /Rect [200 300 300 350] /AP << /N 8 0 R >> >>]";
    let page = format!(
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Contents 5 0 R /Resources << >> /Annots {annotations} >>"
    );
    let mut raw = Raw::new();
    raw.revise(
        &[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".into()),
            (2, "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>".into()),
            (3, page.clone()),
            (4, page),
            (5, stream("", "0 0 0 rg 60 400 40 40 re f")),
            look(7, "1 0 0"),
            look(8, "0 0 1"),
            look(9, "0 1 0"),
        ],
        10,
        "",
    );
    let source = dir.path().join("boxes.pdf");
    fs::write(&source, raw.data).unwrap();
    let doc = read(&source);
    let colors = |path: &Path, n| {
        let image = image::load_from_memory(&picture(path, n))
            .unwrap()
            .into_rgb8();
        let has = |test: fn(&[u8; 3]) -> bool| image.pixels().any(|p| test(&p.0));
        (
            has(|p| p[2] < 80 && (p[0] > 200) != (p[1] > 200)),
            has(|p| p[2] > 200 && p[0] < 80 && p[1] < 80),
        )
    };
    assert_eq!(colors(&source, 1), (true, true));
    let areas = json!([{"page": 1, "x": 0.1, "y": 0.02, "width": 0.2, "height": 0.05}]);
    // Whether every page becomes a picture, whether comments on other pages
    // stay, and whether the text box shows on the second page.
    for (all, comments, shown) in [
        (true, false, false),
        (true, true, true),
        (false, false, false),
        (false, true, true),
    ] {
        let order = json!({"areas": areas, "all": all, "comments": comments});
        let (pages, result) = redact(&doc, order, Rotation::default());
        // The field alone turns the second page into a picture.
        assert_eq!(pages, [1, 2]);
        let saved = dir.path().join(format!("{all}-{comments}.pdf"));
        result.save(&doc, &saved, &no()).unwrap();
        let what = format!("all {all}, comments {comments}");
        assert_eq!(colors(&saved, 1), (false, true), "{what}");
        assert_eq!(colors(&saved, 2), (shown, true), "{what}");
    }
}

#[test]
fn hidden_layers_turn_every_page_into_a_picture() {
    let dir = tempfile::tempdir().unwrap();
    let source = trap(dir.path(), true);
    let doc = read(&source);
    let turned = Rotation {
        all: 1,
        ..Default::default()
    };
    let (pages, result) = redact(&doc, json!({"areas": boxes(), "all": false}), turned);
    assert_eq!(pages, [1, 2, 3]);
    let saved = dir.path().join("saved.pdf");
    result.save(&doc, &saved, &no()).unwrap();
    assert_eq!(traces(&saved), Vec::<String>::new());
    let image = image::load_from_memory(&picture(&saved, 1)).unwrap();
    assert!(image.width() > image.height(), "the turn is in the copy");
    // On the page turned clockwise, the box from the top is on the right.
    assert!(dark(&saved, 1, [0.6, 0.12, 0.86, 0.9]));
}

#[test]
fn refuses_anything_doubtful() {
    let dir = tempfile::tempdir().unwrap();
    let source = trap(dir.path(), false);
    let doc = read(&source);
    let start = |order: Value| {
        doc.start_redaction(
            serde_json::from_value(order).unwrap(),
            Rotation::default(),
            &no(),
        )
    };
    for areas in [
        json!([]),
        json!([{"page": 9, "x": 0, "y": 0, "width": 0.1, "height": 0.1}]),
        json!([{"page": 1, "x": 0.95, "y": 0, "width": 0.1, "height": 0.1}]),
        json!([{"page": 1, "x": 0.1, "y": 0, "width": 0, "height": 0.1}]),
    ] {
        assert!(start(json!({"areas": areas, "all": false})).is_err());
    }
    // A missing picture, a picture of another page and one that never came.
    let (job, _) = start(json!({"areas": boxes(), "all": false})).unwrap();
    assert!(job.finish(&doc, &no(), |_| {}).is_err());
    let (mut job, _) = start(json!({"areas": boxes(), "all": false})).unwrap();
    assert!(job.picture(&doc, 1, &picture(&source, 2), &no()).is_err());
    assert!(job.picture(&doc, 2, &picture(&source, 2), &no()).is_err());
    assert!(job.picture(&doc, 1, b"not a picture", &no()).is_err());
    let stop = AtomicBool::new(false);
    job.picture(&doc, 1, &picture(&source, 1), &stop).unwrap();
    job.picture(&doc, 3, &picture(&source, 3), &stop).unwrap();
    stop.store(true, Ordering::Relaxed);
    assert_eq!(job.finish(&doc, &stop, |_| {}).err().unwrap(), "Cancelled");
}

#[test]
fn a_photo_is_stored_as_jpeg_and_still_black() {
    let dir = tempfile::tempdir().unwrap();
    let source = trap(dir.path(), false);
    let doc = read(&source);
    let mut seed = 7u32;
    // Light paper with a little grain, like a scan.
    let noise = image::RgbImage::from_fn(1200, 1500, |x, _| {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let grain = (seed >> 29) as u8;
        image::Rgb([200 + grain, (x / 8) as u8 + grain, 190 + grain])
    });
    let mut png = std::io::Cursor::new(vec![]);
    noise.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let order = json!({"areas": [{"page": 1, "x": 0.333, "y": 0.2, "width": 0.3, "height": 0.21}], "all": false});
    let (mut job, _) = doc
        .start_redaction(
            serde_json::from_value(order).unwrap(),
            Rotation::default(),
            &no(),
        )
        .unwrap();
    job.picture(&doc, 1, png.get_ref(), &no()).unwrap();
    job.picture(&doc, 3, &picture(&source, 3), &no()).unwrap();
    let result = job.finish(&doc, &no(), |_| {}).unwrap();
    let saved = dir.path().join("photo.pdf");
    result.save(&doc, &saved, &no()).unwrap();
    assert!(contains(&fs::read(&saved).unwrap(), b"/DCTDecode"));
    assert!(dark(&saved, 1, [0.35, 0.22, 0.62, 0.39]));
}

/// Somebody types the secret and writes it in a comment before redacting, and
/// goes on working afterwards.
#[test]
fn redaction_holds_with_other_changes_before_and_after_it() {
    let dir = tempfile::tempdir().unwrap();
    let source = trap(dir.path(), false);
    let doc = read(&source);
    let plain = Rotation::default;
    let changes = |value: Value| serde_json::from_value::<Changes>(value).unwrap();
    let typed = changes(json!({
        "marks": [{"page": 1, "turns": 0, "kind": "text", "text": SECRET, "x": 60, "y": 260, "width": 120, "height": 20}],
        "review": {"flatten": false, "edits": [
            {"page": 1, "kind": "note", "color": [255, 190, 20], "at": [60, 200], "text": SECRET},
            {"page": 2, "kind": "note", "color": [255, 190, 20], "at": [60, 200], "text": SECRET}
        ]},
    }));
    let first = doc.apply(&typed, &plain(), &no(), |_| {}).unwrap();
    assert!(!first.pdf.is_redacted_copy());
    let marked = dir.path().join("marked.pdf");
    first.save(&doc, &marked, &no()).unwrap();
    // The page now has the secret once more, in a font of its own.
    let count = |path| page_text(path, 1).matches(SECRET).count();
    assert_eq!(count(&marked), count(&source) + 1);

    let order = json!({"areas": boxes(), "all": false});
    let (_, second) = redact(&first.pdf, order, plain());
    assert!(second.pdf.is_redacted_copy());
    let numbers = json!({
        "kind": "number", "from": 1, "to": 3, "start": 1, "style": "plain",
        "side": "center", "top": false, "size": 12, "margin": 20,
    });
    let third = second
        .pdf
        .prepare(
            serde_json::from_value(numbers).unwrap(),
            &plain(),
            &no(),
            |_| {},
        )
        .unwrap();
    let after = changes(json!({
        "marks": [{"page": 1, "turns": 0, "kind": "tick", "x": 30, "y": 440, "width": 20, "height": 20}],
        "review": {"flatten": false, "edits": [{"page": 1, "kind": "note", "color": [255, 190, 20], "at": [300, 440], "text": "Done"}]},
    }));
    let fourth = third.pdf.apply(&after, &plain(), &no(), |_| {}).unwrap();
    assert!(third.pdf.is_redacted_copy() && fourth.pdf.is_redacted_copy());
    let saved = dir.path().join("saved.pdf");
    fourth.save(&doc, &saved, &no()).unwrap();
    assert_eq!(traces(&saved), Vec::<String>::new());
    assert_eq!(page_text(&saved, 1).trim(), "1");
    assert!(dark(&saved, 1, [0.1, 0.12, 0.95, 0.42]));
    let left: Vec<_> = read(&saved)
        .comments(&no())
        .unwrap()
        .into_iter()
        .map(|c| c.text)
        .collect();
    assert_eq!(left, ["Done"]);
}

use foliokite_engines::document::{
    Document,
    organize::*,
    photo::{Layout, Paper},
};
use image::{RgbImage, RgbaImage};
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

const SAMPLE: &[u8] = include_bytes!("../../../apps/desktop/public/alpine.pdf");
fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}
fn page(id: u64, page: u32, turns: u8) -> Page {
    Page { id, page, turns }
}
fn inspect(path: &Path) -> Value {
    let output = Command::new(engine())
        .arg("--json")
        .arg(path)
        .output()
        .unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}
fn raw(path: &Path, reference: &str, decode: bool) -> Vec<u8> {
    let id = reference.split_whitespace().next().unwrap();
    let output = Command::new(engine())
        .arg(format!("--show-object={id}"))
        .arg(if decode {
            "--filtered-stream-data"
        } else {
            "--raw-stream-data"
        })
        .arg(path)
        .output()
        .unwrap();
    assert!(output.status.success());
    output.stdout
}
fn dict(meta: &Value, p: usize) -> &Value {
    &meta["qpdf"][1][format!("obj:{}", meta["pages"][p]["object"].as_str().unwrap())]["value"]
}

#[test]
fn interleave_reorder_and_rotate_duplicates() {
    let c = AtomicBool::new(false);
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("São Paulo — volume 2.pdf");
    fs::write(&file, SAMPLE).unwrap();
    let second = Document::open(engine(), file.clone(), &c).unwrap();
    let files = Inputs::from([
        (1, Arc::new(Document::sample(engine(), SAMPLE, &c).unwrap())),
        (2, Arc::new(second)),
    ]);
    let pages = [
        page(1, 3, 1),
        page(2, 6, 3),
        page(1, 1, 0),
        page(1, 3, 2),
        page(1, 3, 0),
    ];
    let dest = dir.path().join("ordered.pdf");
    assemble(&files, &pages, &dest, &c).unwrap();
    let meta = inspect(&dest);
    let original = inspect(&file);
    assert_eq!(meta["pages"].as_array().unwrap().len(), 5);
    for (i, p) in pages.iter().enumerate() {
        let degrees = dict(&meta, i)["/Rotate"].as_u64().unwrap_or(0);
        assert_eq!(degrees, u64::from(p.turns) * 90);
        let contents = |m: &Value, n: usize, path: &Path| {
            raw(path, m["pages"][n]["contents"][0].as_str().unwrap(), true)
        };
        assert_eq!(
            contents(&meta, i, &dest),
            contents(&original, p.page as usize - 1, &file)
        );
    }
    assert!(assemble(&files, &pages, &dest, &c).is_err());
    assert_eq!(fs::read(&file).unwrap(), SAMPLE);
    for invalid in [page(1, 0, 0), page(1, 7, 0), page(1, 1, 4), page(3, 1, 0)] {
        assert!(validate(&files, &[invalid]).is_err());
    }
    assert!(validate(&files, &[]).is_err());
}

#[test]
fn split_preflight_and_interrupted_batch() {
    let c = AtomicBool::new(false);
    let dir = tempfile::tempdir().unwrap();
    let files = Inputs::from([(1, Arc::new(Document::sample(engine(), SAMPLE, &c).unwrap()))]);
    let groups = [vec![page(1, 1, 0), page(1, 3, 1)], vec![page(1, 5, 0)]];
    let one = dir.path().join("Alpine Journal-part-0001.pdf");
    let two = dir.path().join("Alpine Journal-part-0002.pdf");
    fs::write(&two, b"protected").unwrap();
    assert!(
        split(&files, &groups, dir.path(), &c, |_| {})
            .unwrap_err()
            .contains("already exists")
    );
    assert!(!one.exists());
    assert_eq!(fs::read(&two).unwrap(), b"protected");
    fs::remove_file(&two).unwrap();
    let error = split(&files, &groups, dir.path(), &c, |s| {
        if s.starts_with("Saving PDF 2") {
            c.store(true, Ordering::Relaxed)
        }
    })
    .unwrap_err();
    assert!(error.contains("0001.pdf"));
    assert_eq!(inspect(&one)["pages"].as_array().unwrap().len(), 2);
    assert!(!two.exists());

    let c = AtomicBool::new(false);
    let many_dir = tempfile::tempdir().unwrap();
    let many_groups: Vec<_> = (1..=6).map(|n| vec![page(1, n, (n % 4) as u8)]).collect();
    let stages = std::cell::RefCell::new(Vec::new());
    let status = split(&files, &many_groups, many_dir.path(), &c, |s| {
        stages.borrow_mut().push(s);
    })
    .unwrap();
    assert!(status.contains("6 files"));
    assert_eq!(
        *stages.borrow(),
        (1..=6)
            .map(|n| format!("Saving PDF {n} of 6"))
            .collect::<Vec<_>>()
    );
    for n in 1..=6u32 {
        let part = many_dir
            .path()
            .join(format!("Alpine Journal-part-{n:04}.pdf"));
        let meta = inspect(&part);
        assert_eq!(meta["pages"].as_array().unwrap().len(), 1);
        assert_eq!(
            dict(&meta, 0)["/Rotate"].as_u64().unwrap_or(0),
            u64::from((n % 4) * 90)
        );
    }
}

#[test]
fn jpg_passthrough_png_alpha_and_fit() {
    let c = AtomicBool::new(false);
    let dir = tempfile::tempdir().unwrap();
    let jpg = dir.path().join("red.jpg");
    let png = dir.path().join("transparent.png");
    RgbImage::from_pixel(100, 50, image::Rgb([240, 1, 1]))
        .save(&jpg)
        .unwrap();
    RgbaImage::from_pixel(50, 90, image::Rgba([1, 100, 255, 128]))
        .save(&png)
        .unwrap();
    let a = Document::import(engine(), jpg.clone(), Layout::default(), &c).unwrap();
    let b = Document::import(engine(), png.clone(), Layout::default(), &c).unwrap();
    let b = b
        .relayout(
            Layout {
                paper: Paper::A4,
                margin: 10.,
            },
            &c,
        )
        .unwrap();
    let files = Inputs::from([(0, Arc::new(a)), (1, Arc::new(b))]);
    let dest = dir.path().join("images.pdf");
    assemble(&files, &[page(1, 1, 0), page(0, 1, 0)], &dest, &c).unwrap();
    let m = inspect(&dest);
    let image = |i: usize| m["pages"][i]["images"][0]["object"].as_str().unwrap();
    assert_eq!(raw(&dest, image(1), false), fs::read(&jpg).unwrap());
    assert_eq!(raw(&dest, image(0), true), [1, 100, 255].repeat(50 * 90));
    let alpha = m["qpdf"][1][format!("obj:{}", image(0))]["stream"]["dict"]["/SMask"]
        .as_str()
        .unwrap();
    assert_eq!(raw(&dest, alpha, true), vec![128; 50 * 90]);
    assert!((dict(&m, 0)["/MediaBox"][2].as_f64().unwrap() - 595.276).abs() < 0.1);
    assert_eq!(dict(&m, 1)["/MediaBox"][2], 24);
    let mut batch = Batch::new(dir.path(), &files[&0], 1, "png").unwrap();
    assert!(batch.image(b"bad", &c).is_err());
    batch.image(&fs::read(&png).unwrap(), &c).unwrap();
    assert!(batch.image(&fs::read(&png).unwrap(), &c).is_err());
    let png_out = dir.path().join("red-page-0001.png");
    assert_eq!(
        image::open(&png_out).unwrap().to_rgba8(),
        image::open(&png).unwrap().to_rgba8()
    );
    let data = fs::read(png_out).unwrap();
    let phys = data.windows(4).position(|w| w == b"pHYs").unwrap();
    assert_eq!(&data[phys + 4..phys + 8], &11811u32.to_be_bytes());
    let mut jpgbatch = Batch::new(dir.path(), &files[&0], 1, "jpg")
        .unwrap()
        .with_dpi(150)
        .unwrap();
    jpgbatch.image(&fs::read(&jpg).unwrap(), &c).unwrap();
    let jpg_out = dir.path().join("red-page-0001.jpg");
    assert_eq!(
        image::open(&jpg_out).unwrap().to_rgb8(),
        image::open(&jpg).unwrap().to_rgb8()
    );
    assert_eq!(&fs::read(jpg_out).unwrap()[13..18], &[1, 0, 150, 0, 150]);
    assert!(!files[&1].for_render(1, &c).unwrap().is_empty());
}

#[test]
#[ignore = "Run after generating tests/m0/fixtures.py --large"]
fn large() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tmp");
    let c = AtomicBool::new(false);
    let doc = Document::open(engine(), dir.join("pdfs/m0/large.pdf"), &c).unwrap();
    let files = Inputs::from([
        (0, Arc::new(doc)),
        (1, Arc::new(Document::sample(engine(), SAMPLE, &c).unwrap())),
    ]);
    let mut pages: Vec<_> = (1..=320).rev().map(|n| page(0, n, 0)).collect();
    pages.insert(160, page(1, 1, 1));
    pages.push(page(0, 320, 2));
    let path = dir.join("m3/ordered.pdf");
    let t = Instant::now();
    let bytes = assemble(&files, &pages, &path, &c).unwrap();
    println!("{bytes} bytes in {:?}", t.elapsed());
    assert_eq!(Document::open(engine(), path, &c).unwrap().pages, 322);
}

#[test]
fn exif_rotation_and_sixteen_bit_png() {
    let dir = tempfile::tempdir().unwrap();
    let jpg = dir.path().join("portrait.jpg");
    RgbImage::from_fn(900, 600, |x, _| {
        image::Rgb(if x < 450 { [245, 0, 0] } else { [0, 0, 245] })
    })
    .save(&jpg)
    .unwrap();
    let mut bytes = fs::read(&jpg).unwrap();
    // APP1 containing TIFF orientation 6, i.e. 90 degrees clockwise.
    let exif =
        b"\xff\xe1\0\x22Exif\0\0II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
    bytes.splice(2..2, exif.iter().copied());
    fs::write(&jpg, &bytes).unwrap();
    let png = dir.path().join("gradient.png");
    let gray = image::ImageBuffer::from_pixel(1200, 600, image::Luma([0x1234u16]));
    gray.save(&png).unwrap();
    let c = AtomicBool::new(false);
    let load = |path| Arc::new(Document::import(engine(), path, Layout::default(), &c).unwrap());
    let inputs = Inputs::from([(0, load(jpg)), (1, load(png))]);
    let path = dir.path().join("photo.pdf");
    assemble(&inputs, &[page(0, 1, 0), page(1, 1, 0)], &path, &c).unwrap();
    let m = inspect(&path);
    assert_eq!(
        dict(&m, 0)["/MediaBox"],
        serde_json::json!([0, 0, 144, 216])
    );
    let pic = |i: usize| m["pages"][i]["images"][0]["object"].as_str().unwrap();
    assert_eq!(raw(&path, pic(0), false), bytes);
    assert_eq!(m["pages"][1]["images"][0]["bitspercomponent"], 16);
    assert_eq!(raw(&path, pic(1), true), [0x12, 0x34].repeat(1200 * 600));
    if let Some(copy) = std::env::var_os("M3_FIXTURE_DIR") {
        for name in ["photo.pdf", "portrait.jpg", "gradient.png"] {
            let target = PathBuf::from(&copy).join(name);
            if !target.exists() {
                fs::copy(dir.path().join(name), target).unwrap();
            }
        }
    }
}

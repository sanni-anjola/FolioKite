use foliokite_core::{Profile, rotation::Rotation};
use foliokite_engines::document::{Document, optimize::Task};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};

fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}
const SAMPLE: &[u8] = include_bytes!("../../../apps/desktop/public/alpine.pdf");
#[test]
fn resize_and_compress_sample() {
    let c = AtomicBool::new(false);
    let doc = Document::sample(engine(), SAMPLE, &c).unwrap();
    let plan = Rotation {
        all: 1,
        ..Default::default()
    };
    assert_eq!(doc.analyze(&c).unwrap().recommended, Profile::Lossless);
    for task in [
        Task::Resize {
            width: 210.,
            height: 297.,
        },
        Task::Compress {
            profile: Profile::Lossless,
        },
    ] {
        let saved = doc.prepare(task, &plan, &c, |_| {}).unwrap();
        assert_eq!(saved.pdf.pages, 6);
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("trial.pdf");
        assert_eq!(saved.save(&doc, &out, &c).unwrap(), saved.pdf.bytes);
        assert!(saved.save(&doc, &out, &c).is_err());
        assert!(!saved.pdf.preview(1, &c).unwrap().is_empty());
    }
    assert!(
        doc.prepare(Task::Target { bytes: doc.bytes }, &plan, &c, |_| {})
            .err()
            .unwrap()
            .contains("already")
    );
    assert!(
        doc.prepare(
            Task::Resize {
                width: 1.,
                height: 300.
            },
            &plan,
            &c,
            |_| {}
        )
        .is_err()
    );
    c.store(true, Ordering::Relaxed);
    assert!(doc.analyze(&c).is_err());
}

#[test]
#[ignore = "Run after generating tests/m0/fixtures.py in the workspace"]
fn benchmark() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tmp");
    let output = dir.join("m2/verified");
    std::fs::create_dir_all(&output).unwrap();
    let c = AtomicBool::new(false);
    let plan = Rotation::default();
    for file in std::env::var("M2_FILES")
        .unwrap_or("scan jpeg text".into())
        .split_whitespace()
    {
        let doc = Document::open(engine(), dir.join(format!("pdfs/m0/{file}.pdf")), &c).unwrap();
        let t = Instant::now();
        let info = doc.analyze(&c).unwrap();
        println!("{file} {} {info:?} {:?}", doc.bytes, t.elapsed());
        let mut tasks = vec![Task::Compress {
            profile: info.recommended,
        }];
        if file == "scan" {
            tasks.push(Task::Target { bytes: 1 });
            tasks.push(Task::Resize {
                width: 148.,
                height: 210.,
            })
        }
        for (i, task) in tasks.into_iter().enumerate() {
            let t = Instant::now();
            let saved = doc.prepare(task, &plan, &c, |_| {}).unwrap();
            let out = output.join(format!("{file}-{i}.pdf"));
            println!(
                "{file} {:?} {} {:?}",
                saved.profile,
                saved.pdf.bytes,
                t.elapsed()
            );
            if saved.profile.is_some() {
                assert!(saved.pdf.bytes < doc.bytes)
            }
            if i == 1 {
                assert_eq!(saved.limit, Some(1));
                assert_eq!(saved.profile, Some(Profile::Compact))
            }
            if !out.exists() {
                saved.save(&doc, &out, &c).unwrap();
            }
        }
    }
}

#[test]
fn try_quality_levels_from_original_and_validate_grayscale_stream() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use image::{ColorType, GrayImage, codecs::jpeg::JpegEncoder};
    use serde_json::{Value, json};
    use std::{fs, process::Command};

    // Deterministic noisy paper with a full-width dark heading.
    let mut seed = 42u32;
    let gray = GrayImage::from_fn(900, 1500, |_, y| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        image::Luma([if (100..150).contains(&y) {
            10
        } else {
            235 + (seed >> 28) as u8
        }])
    });
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 99)
        .encode_image(&gray)
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let jsonfile = dir.path().join("input.json");
    let file = dir.path().join("input.pdf");
    let json = json!({"qpdf":[{"jsonversion":2,"pdfversion":"1.6"},{
        "obj:1 0 R":{"value":{"/Type":"/Catalog","/Pages":"2 0 R"}},
        "obj:2 0 R":{"value":{"/Type":"/Pages","/Count":1,"/Kids":["3 0 R"],"/MediaBox":[-10,-20,500,820]}},
        "obj:3 0 R":{"value":{"/Type":"/Page","/Parent":"2 0 R","/Rotate":90,"/CropBox":[15,20,465,770],"/UserUnit":2,"/Contents":"4 0 R","/Resources":{"/XObject":{"/I":"5 0 R"}}}},
        "obj:4 0 R":{"stream":{"dict":{},"data":STANDARD.encode("q 450 0 0 750 15 20 cm /I Do Q\n")}},
        "obj:5 0 R":{"stream":{"dict":{"/Subtype":"/Image","/Type":"/XObject","/Filter":"/DCTDecode","/BitsPerComponent":8,"/ColorSpace":"/DeviceGray","/Width":900,"/Height":1500},"data":STANDARD.encode(&bytes)}},
        "trailer":{"value":{"/Root":"1 0 R","/Size":6}}
    }]});
    fs::write(&jsonfile, json.to_string()).unwrap();
    assert!(
        Command::new(engine())
            .arg("--json-input")
            .arg(jsonfile)
            .arg(&file)
            .status()
            .unwrap()
            .success()
    );
    let c = AtomicBool::new(false);
    let doc = Document::open(engine(), file.clone(), &c).unwrap();
    let info = doc.analyze(&c).unwrap();
    assert_eq!(info.estimates.len(), 3);
    assert_ne!(info.recommended, Profile::Compact);
    let plan = Rotation::default();
    let detail = doc
        .prepare(
            Task::Compress {
                profile: Profile::Detail,
            },
            &plan,
            &c,
            |_| {},
        )
        .unwrap();
    let limit = detail.pdf.bytes;
    let fit = doc
        .prepare(Task::Target { bytes: limit }, &plan, &c, |_| {})
        .unwrap();
    assert_eq!(fit.profile, Some(Profile::Detail));
    let smallest = doc
        .prepare(Task::Target { bytes: 1 }, &plan, &c, |_| {})
        .unwrap();
    assert_eq!(smallest.profile, Some(Profile::Compact));
    assert!(smallest.pdf.bytes < limit);
    let output = dir.path().join("out.pdf");
    smallest.save(&doc, &output, &c).unwrap();
    let meta = |file: &std::path::Path| -> Value {
        let data = Command::new(engine())
            .args(["--json", "--json-key=pages", "--json-key=qpdf"])
            .arg(file)
            .output()
            .unwrap();
        serde_json::from_slice(&data.stdout).unwrap()
    };
    let m = meta(&output);
    let img = &m["pages"][0]["images"][0];
    assert_eq!(img["colorspace"], "/DeviceGray");
    let id = img["object"]
        .as_str()
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap();
    let raw = Command::new(engine())
        .arg(format!("--show-object={id}"))
        .arg("--raw-stream-data")
        .arg(&output)
        .output()
        .unwrap();
    let decoded = image::load_from_memory(&raw.stdout).unwrap();
    assert_eq!(decoded.color(), ColorType::L8);
    assert_eq!(decoded.height(), 1320);
    assert!(decoded.to_luma8().get_pixel(100, 110)[0] < 30);
    let rotated = Rotation {
        all: 1,
        ..Default::default()
    };
    let resized = doc
        .prepare(
            Task::Resize {
                width: 215.9,
                height: 279.4,
            },
            &rotated,
            &c,
            |_| {},
        )
        .unwrap();
    let paper = dir.path().join("paper.pdf");
    resized.save(&doc, &paper, &c).unwrap();
    let m = meta(&paper);
    let page = &m["pages"][0];
    let dict = &m["qpdf"][1][format!("obj:{}", page["object"].as_str().unwrap())]["value"];
    assert_eq!(dict["/Rotate"], 180);
    assert!(dict["/UserUnit"].is_null());
    assert_eq!(page["contents"].as_array().unwrap().len(), 3);
    let cancelled = doc.prepare(
        Task::Compress {
            profile: Profile::Balanced,
        },
        &plan,
        &c,
        |stage| {
            if stage.contains("Image") {
                c.store(true, Ordering::Relaxed)
            }
        },
    );
    assert_eq!(cancelled.err().unwrap(), "Cancelled");
    c.store(false, Ordering::Relaxed);
    fs::write(&file, b"changed").unwrap();
    assert!(
        smallest
            .save(&doc, &dir.path().join("lost.pdf"), &c)
            .is_err()
    );
}

#[test]
fn parallel_multi_image_compress_and_target_profiles() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use image::{RgbImage, codecs::jpeg::JpegEncoder};
    use serde_json::{Map, Value, json};
    use std::{fs, process::Command};

    let pages = 8u32;
    let dir = tempfile::tempdir().unwrap();
    let mut objects = Map::new();
    let mut kids = Vec::new();
    for p in 0..pages {
        let mut seed = 100u32 + p * 7919;
        let rgb = RgbImage::from_fn(700, 900, |x, y| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let n = (seed >> 26) as u8;
            image::Rgb([
                ((x / 3) as u8).wrapping_add(n),
                ((y / 4) as u8).wrapping_add(n),
                ((p * 25) as u8).wrapping_add(n),
            ])
        });
        let mut bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut bytes, 98)
            .encode_image(&rgb)
            .unwrap();
        let page_id = 3 + p * 3;
        let content_id = page_id + 1;
        let img_id = page_id + 2;
        let page_ref = format!("{page_id} 0 R");
        let content_ref = format!("{content_id} 0 R");
        let img_ref = format!("{img_id} 0 R");
        kids.push(Value::String(page_ref.clone()));
        objects.insert(
            format!("obj:{page_ref}"),
            json!({"value":{"/Type":"/Page","/Parent":"2 0 R","/MediaBox":[0,0,612,792],"/Contents":content_ref,"/Resources":{"/XObject":{"/I":img_ref}}}}),
        );
        objects.insert(
            format!("obj:{content_ref}"),
            json!({"stream":{"dict":{},"data":STANDARD.encode("q 612 0 0 792 0 0 cm /I Do Q\n")}}),
        );
        objects.insert(
            format!("obj:{img_ref}"),
            json!({"stream":{"dict":{"/Subtype":"/Image","/Type":"/XObject","/Filter":"/DCTDecode","/BitsPerComponent":8,"/ColorSpace":"/DeviceRGB","/Width":700,"/Height":900},"data":STANDARD.encode(&bytes)}}),
        );
    }
    let last = 2 + pages * 3;
    objects.insert(
        "obj:1 0 R".into(),
        json!({"value":{"/Type":"/Catalog","/Pages":"2 0 R"}}),
    );
    objects.insert(
        "obj:2 0 R".into(),
        json!({"value":{"/Type":"/Pages","/Count":pages,"/Kids":kids}}),
    );
    objects.insert(
        "trailer".into(),
        json!({"value":{"/Root":"1 0 R","/Size":last + 1}}),
    );
    let jsonfile = dir.path().join("multi.json");
    let file = dir.path().join("multi.pdf");
    fs::write(
        &jsonfile,
        json!({"qpdf":[{"jsonversion":2,"pdfversion":"1.6"},objects]}).to_string(),
    )
    .unwrap();
    assert!(
        Command::new(engine())
            .arg("--json-input")
            .arg(jsonfile)
            .arg(&file)
            .status()
            .unwrap()
            .success()
    );

    let c = AtomicBool::new(false);
    let plan = Rotation::default();
    let doc = Document::open(engine(), file, &c).unwrap();
    let analysis = doc.analyze(&c).unwrap();
    assert_eq!(analysis.eligible, pages as usize);

    let detail = doc
        .prepare(
            Task::Compress {
                profile: Profile::Detail,
            },
            &plan,
            &c,
            |_| {},
        )
        .unwrap();
    let balanced = doc
        .prepare(
            Task::Compress {
                profile: Profile::Balanced,
            },
            &plan,
            &c,
            |_| {},
        )
        .unwrap();
    let compact = doc
        .prepare(
            Task::Compress {
                profile: Profile::Compact,
            },
            &plan,
            &c,
            |_| {},
        )
        .unwrap();
    assert!(compact.pdf.bytes < balanced.pdf.bytes && balanced.pdf.bytes < detail.pdf.bytes);

    let fit_detail = doc
        .prepare(
            Task::Target {
                bytes: detail.pdf.bytes,
            },
            &plan,
            &c,
            |_| {},
        )
        .unwrap();
    assert_eq!(fit_detail.profile, Some(Profile::Detail));

    let fit_balanced = doc
        .prepare(
            Task::Target {
                bytes: balanced.pdf.bytes,
            },
            &plan,
            &c,
            |_| {},
        )
        .unwrap();
    assert_eq!(fit_balanced.profile, Some(Profile::Balanced));

    let unreachable = doc
        .prepare(Task::Target { bytes: 1 }, &plan, &c, |_| {})
        .unwrap();
    assert_eq!(unreachable.profile, Some(Profile::Compact));
    assert_eq!(unreachable.pdf.bytes, compact.pdf.bytes);

    let cancelled = doc.prepare(
        Task::Compress {
            profile: Profile::Balanced,
        },
        &plan,
        &c,
        |stage| {
            if stage.contains("Image 2") {
                c.store(true, Ordering::Relaxed);
            }
        },
    );
    assert_eq!(cancelled.err().unwrap(), "Cancelled");
}

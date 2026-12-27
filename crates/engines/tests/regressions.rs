//! Inputs that ordinary documents contain but the generated samples didn't.
use foliokite_core::{Profile, rotation::Rotation};
use foliokite_engines::document::{
    Document,
    optimize::Task,
    organize::{Inputs, Page, assemble},
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, atomic::AtomicBool},
};

const SAMPLE: &[u8] = include_bytes!("../../../apps/desktop/public/alpine.pdf");
const A5: Task = Task::Resize {
    width: 148.,
    height: 210.,
};

fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}
fn data(bytes: impl AsRef<[u8]>) -> String {
    use base64::{Engine, engine::general_purpose::STANDARD};
    STANDARD.encode(bytes)
}
/// One page of 1224 × 1584 points. Extra objects start at number 5.
fn build(dir: &Path, resources: Value, content: &str, extra: Vec<Value>) -> PathBuf {
    let mut objects = json!({
        "obj:1 0 R":{"value":{"/Type":"/Catalog","/Pages":"2 0 R"}},
        "obj:2 0 R":{"value":{"/Type":"/Pages","/Count":1,"/Kids":["3 0 R"],"/Resources":resources}},
        "obj:3 0 R":{"value":{"/Type":"/Page","/Parent":"2 0 R","/MediaBox":[0,0,1224,1584],"/Contents":"4 0 R"}},
        "obj:4 0 R":{"stream":{"dict":{},"data":data(content)}},
        "trailer":{"value":{"/Root":"1 0 R","/Size":5 + extra.len()}}
    });
    for (i, item) in extra.into_iter().enumerate() {
        objects[format!("obj:{} 0 R", i + 5)] = item;
    }
    let source = dir.join("input.json");
    let file = dir.join("input.pdf");
    let doc = json!({"qpdf":[{"jsonversion":2,"pdfversion":"1.7"}, objects]});
    fs::write(&source, doc.to_string()).unwrap();
    let status = Command::new(engine())
        .arg("--json-input")
        .args([&source, &file])
        .status();
    assert!(status.unwrap().success());
    file
}
fn meta(file: &Path) -> Value {
    let out = Command::new(engine())
        .args(["--json", "--json-key=pages", "--json-key=qpdf"])
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success());
    serde_json::from_slice(&out.stdout).unwrap()
}

#[test]
fn recoverable_damage_opens_with_a_warning_and_exports_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let c = AtomicBool::new(false);
    let plan = Rotation::default();
    let file = dir.path().join("damaged.pdf");
    let mut bytes = SAMPLE.to_vec();
    // Send readers to the wrong place for the cross-reference table.
    let at = bytes.windows(9).rposition(|w| w == b"startxref").unwrap() + 10;
    bytes[at] = if bytes[at] == b'1' { b'2' } else { b'1' };
    fs::write(&file, &bytes).unwrap();
    assert!(!Document::sample(engine(), SAMPLE, &c).unwrap().repaired);

    let doc = Document::open(engine(), file.clone(), &c).unwrap();
    assert!(doc.repaired);
    assert_eq!(doc.pages, 6);
    assert!(doc.preview(6, &c).unwrap().starts_with(b"%PDF-"));
    doc.for_render(1, &c).unwrap();
    doc.analyze(&c).unwrap();
    let copy = dir.path().join("copy.pdf");
    doc.copy(&plan, &copy, &c, |_| {}).unwrap();
    assert!(!Document::open(engine(), copy, &c).unwrap().repaired);
    let resized = doc.prepare(A5, &plan, &c, |_| {}).unwrap();
    assert!(!resized.pdf.repaired);
    let merged = dir.path().join("merged.pdf");
    let pages = [6, 1].map(|page| Page {
        id: 1,
        page,
        turns: 0,
    });
    assemble(&Inputs::from([(1, Arc::new(doc))]), &pages, &merged, &c).unwrap();
    assert_eq!(Document::open(engine(), merged, &c).unwrap().pages, 2);
    assert_eq!(fs::read(&file).unwrap(), bytes);

    fs::write(&file, b"%PDF-1.7\nnot really").unwrap();
    assert!(Document::open(engine(), file, &c).is_err());
}

#[test]
fn resizing_moves_gradients_and_tiles_with_the_page() {
    let dir = tempfile::tempdir().unwrap();
    let c = AtomicBool::new(false);
    let shading = json!({"/ShadingType":2,"/ColorSpace":"/DeviceRGB","/Coords":[700,0,1100,0],
        "/Function":{"/FunctionType":2,"/Domain":[0,1],"/N":1,"/C0":[1,0,0],"/C1":[0,0,1]}});
    let gradient = json!({"/Type":"/Pattern","/PatternType":2,"/Shading":shading});
    let tile = json!({"/Type":"/Pattern","/PatternType":1,"/PaintType":1,"/TilingType":1,
        "/BBox":[0,0,40,40],"/XStep":40,"/YStep":40,"/Resources":{},"/Matrix":[2,0,0,3,10,20]});
    let file = build(
        dir.path(),
        json!({"/Pattern":{"/A":"5 0 R","/B":"6 0 R","/C":gradient}}),
        "/Pattern cs /A scn 700 1000 400 400 re f /B scn 100 100 400 400 re f",
        vec![
            json!({"value":gradient}),
            json!({"stream":{"dict":tile,"data":data("0 1 0 rg 0 0 20 20 re f")}}),
        ],
    );
    let doc = Document::open(engine(), file, &c).unwrap();
    let resized = doc.prepare(A5, &Rotation::default(), &c, |_| {}).unwrap();
    let out = dir.path().join("a5.pdf");
    resized.save(&doc, &out, &c).unwrap();
    let m = meta(&out);
    let object = |v: &Value| m["qpdf"][1][format!("obj:{}", v.as_str().unwrap())].clone();
    let page = object(&m["pages"][0]["object"])["value"].clone();
    let patterns = &page["/Resources"]["/Pattern"];
    let a5 = [148. * 72. / 25.4, 210. * 72. / 25.4];
    let s = f64::min(a5[0] / 1224., a5[1] / 1584.);
    let (tx, ty) = ((a5[0] - s * 1224.) / 2., (a5[1] - s * 1584.) / 2.);
    let expect = |dict: &Value, want: [f64; 6]| {
        for (v, want) in dict["/Matrix"].as_array().unwrap().iter().zip(want) {
            assert!((v.as_f64().unwrap() - want).abs() < 1e-4, "{dict} {want}");
        }
    };
    expect(&object(&patterns["/A"])["value"], [s, 0., 0., s, tx, ty]);
    expect(&patterns["/C"], [s, 0., 0., s, tx, ty]);
    let stream = &object(&patterns["/B"])["stream"];
    expect(
        &stream["dict"],
        [2. * s, 0., 0., 3. * s, 10. * s + tx, 20. * s + ty],
    );
    let id = patterns["/B"].as_str().unwrap().replace(" 0 R", "");
    let tile = Command::new(engine())
        .args([&format!("--show-object={id}"), "--filtered-stream-data"])
        .arg(&out)
        .output()
        .unwrap();
    assert_eq!(tile.stdout, b"0 1 0 rg 0 0 20 20 re f");
}

#[test]
fn color_profiles_survive_compression_and_other_spaces_are_skipped() {
    use image::{RgbImage, codecs::jpeg::JpegEncoder};
    let mut seed = 7u32;
    let img = RgbImage::from_fn(1500, 1500, |x, y| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let noise = (seed >> 29) as u8;
        image::Rgb([(x / 8) as u8 + noise, (y / 8) as u8 + noise, 90 + noise])
    });
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 98)
        .encode_image(&img)
        .unwrap();
    for (profile, supported) in [
        (json!({"/N":3}), true),
        (json!({"/N":3,"/Alternate":"/DeviceRGB"}), true),
        (
            json!({"/N":3,"/Alternate":["/Lab",{"/WhitePoint":[1,1,1]}]}),
            false,
        ),
        (json!({"/N":4,"/Alternate":"/DeviceCMYK"}), false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let c = AtomicBool::new(false);
        let file = build(
            dir.path(),
            json!({"/XObject":{"/I":"5 0 R"}}),
            "q 1224 0 0 1584 0 0 cm /I Do Q",
            vec![
                json!({"stream":{"dict":{"/Type":"/XObject","/Subtype":"/Image","/Width":1500,"/Height":1500,
                    "/BitsPerComponent":8,"/Filter":"/DCTDecode","/ColorSpace":"6 0 R"},"data":data(&bytes)}}),
                json!({"value":["/ICCBased","7 0 R"]}),
                json!({"stream":{"dict":profile,"data":data("profile")}}),
            ],
        );
        let doc = Document::open(engine(), file, &c).unwrap();
        assert_eq!(doc.analyze(&c).unwrap().eligible, usize::from(supported));
        if !supported {
            continue;
        }
        let task = Task::Compress {
            profile: Profile::Compact,
        };
        let small = doc.prepare(task, &Rotation::default(), &c, |_| {}).unwrap();
        assert!(small.pdf.bytes * 3 < doc.bytes);
        let out = dir.path().join("small.pdf");
        small.save(&doc, &out, &c).unwrap();
        let m = meta(&out);
        let image = &m["pages"][0]["images"][0];
        assert_eq!(image["width"], 1320);
        let object = &m["qpdf"][1][format!("obj:{}", image["object"].as_str().unwrap())];
        let space = object["stream"]["dict"]["/ColorSpace"].as_str().unwrap();
        assert_eq!(
            m["qpdf"][1][format!("obj:{space}")]["value"][0],
            "/ICCBased"
        );
    }
}

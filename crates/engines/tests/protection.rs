use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{
    Document,
    changes::Changes,
    protection::{PASSWORD_REQUIRED, Password, WRONG_PASSWORD},
};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};

const SAMPLE: &[u8] = include_bytes!("../../../apps/desktop/public/alpine.pdf");
const SYNTHETIC: &str = "  @–雪 café 1234 🔐  ";
fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}
fn secret(text: &str) -> Password {
    Password::new(text.to_owned()).unwrap()
}
fn unlock(file: &Path, text: &str) -> Result<Document, String> {
    Document::open_with_password(
        engine(),
        file.into(),
        Some(secret(text)),
        &AtomicBool::new(false),
    )
}

// Optional independent interoperability check with the same PDFium used in M0.
// Only synthetic data crosses the pipe, never in the command line.
fn independent(path: &Path, pages: u32) {
    let Some(python) = std::env::var_os("FOLIOKITE_PDFIUM_PYTHON") else {
        return;
    };
    let mut child = Command::new(python)
        .args([
            "-c",
            r#"
import sys,pypdfium2 as pdf
file,pages=sys.argv[1:]
for password in (None,'incorrect'):
    try: pdf.PdfDocument(file,password=password)
    except pdf.PdfiumError: pass
    else: raise AssertionError('unexpected access')
doc=pdf.PdfDocument(file,password=sys.stdin.buffer.read().decode('utf-8'))
assert len(doc)==int(pages)
for n in (0,len(doc)-1):
    page=doc[n]
    image=page.render(scale=0.25)
    assert image.width>0 and image.height>0
    if n and len(doc)==6: assert page.get_rotation()==90
print('PDFium verified',len(doc),'pages')
"#,
        ])
        .arg(path)
        .arg(pages.to_string())
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(SYNTHETIC.as_bytes())
        .unwrap();
    assert!(child.wait().unwrap().success());
}

#[test]
fn a_protected_copy_has_comments_marks_and_turned_pages() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("notes.pdf");
    fs::write(&source, SAMPLE).unwrap();
    let cancel = AtomicBool::new(false);
    let doc = Document::open(engine(), source.clone(), &cancel).unwrap();
    let changes: Changes = serde_json::from_value(serde_json::json!({
        "marks": [{"page": 1, "turns": 0, "kind": "tick", "x": 60, "y": 60, "width": 20, "height": 20}],
        "review": {"flatten": false, "edits": [
            {"page": 1, "kind": "note", "at": [90, 90], "color": [255, 190, 20], "text": "Check this"}
        ]},
    }))
    .unwrap();
    let plan = Rotation {
        all: 0,
        overrides: [(6, 1)].into(),
    };
    // The same two steps as in the app: write the changes, then lock them.
    let changed = doc.apply(&changes, &plan, &cancel, |_| {}).unwrap().pdf;
    let out = dir.path().join("protected.pdf");
    changed
        .protect(
            &Rotation::default(),
            secret(SYNTHETIC),
            &out,
            &cancel,
            |_| {},
        )
        .unwrap();
    assert_eq!(fs::read(&source).unwrap(), SAMPLE);
    assert_eq!(
        Document::open_reader(engine(), out.clone(), &cancel)
            .err()
            .unwrap(),
        PASSWORD_REQUIRED
    );
    let file = unlock(&out, SYNTHETIC).unwrap();
    assert_eq!(file.pages, 6);
    // One page as plain text, unlocked if it has to be.
    let page = |file: &Document, page| {
        let part = dir.path().join("part.pdf");
        fs::write(&part, file.preview(page, &cancel).unwrap()).unwrap();
        let plain = Command::new(engine())
            .args(["--qdf", "--object-streams=disable"])
            .args([part.as_os_str(), "-".as_ref()])
            .output()
            .unwrap();
        assert!(plain.status.success());
        String::from_utf8_lossy(&plain.stdout).into_owned()
    };
    // The tick and the picture of the note are the only drawings added.
    let drawings = |text: &str| text.matches("/Subtype /Form").count();
    let first = page(&file, 1);
    assert_eq!(drawings(&first), drawings(&page(&doc, 1)) + 2);
    assert_eq!(first.matches("/Subtype /Text").count(), 1);
    assert!(page(&file, 6).contains("/Rotate 90"));
}

#[test]
fn encrypted_copy_reopens_read_only_and_preserves_input() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("Café & notes.pdf");
    fs::write(&source, SAMPLE).unwrap();
    let cancel = AtomicBool::new(false);
    let doc = Document::open(engine(), source.clone(), &cancel).unwrap();
    let out = dir.path().join("保護 — notes.pdf");
    let plan = Rotation {
        all: 0,
        overrides: [(6, 1)].into(),
    };
    doc.protect(&plan, secret(SYNTHETIC), &out, &cancel, |_| {})
        .unwrap();
    assert_eq!(fs::read(&source).unwrap(), SAMPLE);
    assert_eq!(
        Document::open_reader(engine(), out.clone(), &cancel)
            .err()
            .unwrap(),
        PASSWORD_REQUIRED
    );
    for wrong in ["", "incorrect", SYNTHETIC.trim()] {
        assert_eq!(unlock(&out, wrong).err().unwrap(), WRONG_PASSWORD);
    }
    let file = unlock(&out, SYNTHETIC).unwrap();
    let p = file.permissions.unwrap();
    assert!(p.lockable && p.copy && p.print);
    assert!(file.printable().is_ok());
    assert_eq!(file.pages, 6);
    assert!(file.preview(6, &cancel).unwrap().starts_with(b"%PDF-"));
    assert!(file.outline().unwrap().is_array());
    assert!(file.read_range(0, 20).is_err());
    assert!(file.for_render(1, &cancel).is_err());
    assert!(file.analyze(&cancel).is_err());
    let other = dir.path().join("other.pdf");
    assert!(file.copy(&plan, &other, &cancel, |_| {}).is_err());
    assert!(
        file.protect(&plan, secret("abc"), &other, &cancel, |_| {})
            .is_err()
    );
    assert!(!other.exists());
    independent(&out, 6);
}

#[test]
fn invalid_passwords_cancellation_and_collision_never_publish() {
    let dir = tempfile::tempdir().unwrap();
    let cancel = AtomicBool::new(false);
    let doc = Document::sample(engine(), SAMPLE, &cancel).unwrap();
    let plan = Rotation::default();
    let out = dir.path().join("test.pdf");
    for invalid in ["abc\n--replace-input", "abc\r", "abc\0"] {
        assert!(Password::new(invalid.into()).is_err())
    }
    for invalid in ["", "   ", &"é".repeat(64)] {
        assert!(
            doc.protect(&plan, secret(invalid), &out, &cancel, |_| {})
                .is_err()
        );
    }
    let result = doc.protect(&plan, secret(SYNTHETIC), &out, &cancel, |s| {
        if s.starts_with("Verifying") {
            cancel.store(true, Ordering::Relaxed)
        }
    });
    assert_eq!(result.unwrap_err(), "Cancelled");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    cancel.store(false, Ordering::Relaxed);
    fs::write(&out, b"existing").unwrap();
    assert!(
        doc.protect(&plan, secret(SYNTHETIC), &out, &cancel, |_| {})
            .is_err()
    );
    assert_eq!(fs::read(out).unwrap(), b"existing");
}

#[test]
fn permission_only_files_do_not_prompt_or_grant_restricted_actions() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("original.pdf");
    let out = dir.path().join("restricted.pdf");
    fs::write(&source, SAMPLE).unwrap();
    let mut child = Command::new(engine())
        .arg("@-")
        .arg(&source)
        .arg(&out)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"--encrypt\n--user-password=\n--owner-password=fixture-only\n--bits=256\n--extract=n\n--print=none\n--modify=none\n--\n").unwrap();
    assert!(child.wait().unwrap().success());
    let flag = AtomicBool::new(false);
    let doc = Document::open_reader(engine(), out.clone(), &flag).unwrap();
    let p = doc.permissions.unwrap();
    assert!(!p.lockable && !p.copy && !p.print);
    assert!(doc.printable().is_err());
    assert!(doc.editable().is_err());
    assert!(Document::open(engine(), out, &flag).is_err());
}

#[test]
#[ignore = "Requires generated M0 1 GB scan"]
fn protect_large() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tmp/pdfs/m0/large.pdf");
    let dir = tempfile::tempdir().unwrap();
    let flag = AtomicBool::new(false);
    let doc = Document::open(engine(), root, &flag).unwrap();
    let out = dir.path().join("protected.pdf");
    let now = Instant::now();
    let bytes = doc
        .protect(&Rotation::default(), secret(SYNTHETIC), &out, &flag, |s| {
            eprintln!("{s} {:?}", now.elapsed())
        })
        .unwrap();
    eprintln!("Verified {} bytes in {:?}", bytes, now.elapsed());
    let now = Instant::now();
    let reader = unlock(&out, SYNTHETIC).unwrap();
    assert_eq!(reader.pages, 320);
    eprintln!("Authenticated in {:?}", now.elapsed());
    for page in [1, 161, 320] {
        let now = Instant::now();
        let data = reader.preview(page, &flag).unwrap();
        assert!(data.starts_with(b"%PDF-") && data.len() < 5_000_000);
        eprintln!("Page {page} {} bytes {:?}", data.len(), now.elapsed());
    }
    independent(&out, 320);
    let canceled = dir.path().join("canceled.pdf");
    let result = std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(150));
            flag.store(true, Ordering::Relaxed);
        });
        doc.protect(
            &Rotation::default(),
            secret(SYNTHETIC),
            &canceled,
            &flag,
            |_| {},
        )
    });
    assert_eq!(result.unwrap_err(), "Cancelled");
    assert!(!canceled.exists());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
#[cfg(unix)]
fn engine_receives_credentials_only_by_pipe() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let wrapper = dir.path().join("qpdf-audit");
    // Intercept the actual child argument vector before running qpdf. Never
    // print argv or stdin, even if a future regression puts a secret in it.
    fs::write(
        &wrapper,
        r#"#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --password=*|--user-password=*|--owner-password=*|*private-test-marker*) exit 42;;
  esac
done
exec "${QPDF:-qpdf}" "$@"
"#,
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let flag = AtomicBool::new(false);
    let doc = Document::sample(wrapper.clone(), SAMPLE, &flag).unwrap();
    let dest = dir.path().join("sealed.pdf");
    let password = || secret("--private-test-marker");
    doc.protect(&Rotation::default(), password(), &dest, &flag, |_| {})
        .unwrap();
    let opened = Document::open_with_password(wrapper, dest, Some(password()), &flag).unwrap();
    assert_eq!(opened.pages, 6);
    assert!(opened.outline().unwrap().is_array());
    assert!(opened.preview(2, &flag).unwrap().starts_with(b"%PDF-"));
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn unsupported_security_handler_fails_closed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("unsupported.pdf");
    // No protected content. Only a reference to a nonexistent handler.
    fs::write(
        &path,
        b"%PDF-1.6
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 640 480] >> endobj
4 0 obj << /Filter /TestSecurityHandler >> endobj
trailer << /Root 1 0 R /Size 5 /Encrypt 4 0 R >>
%%EOF
",
    )
    .unwrap();
    let error = Document::open_reader(engine(), path, &AtomicBool::new(false))
        .err()
        .unwrap();
    assert!(error.contains("unsupported"));
}

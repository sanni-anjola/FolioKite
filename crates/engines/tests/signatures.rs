use foliokite_engines::document::Document;
use std::{path::PathBuf, sync::atomic::AtomicBool};

fn engine() -> PathBuf {
    std::env::var_os("QPDF")
        .map(PathBuf::from)
        .unwrap_or_else(|| "qpdf".into())
}
const SAMPLE: &[u8] = include_bytes!("../../../apps/desktop/public/alpine.pdf");

#[test]
fn unavailable_worker_and_locked_documents_fail_closed() {
    let flag = AtomicBool::new(false);
    let doc = Document::sample(engine(), SAMPLE, &flag).unwrap();
    let missing = PathBuf::from("signatures");
    assert!(doc.verify_signatures(&missing, None, &flag).is_err());
    let form = Document::open_reader(
        engine(),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data/application.pdf"),
        &flag,
    )
    .unwrap();
    assert!(
        form.digital_ids(&missing, &flag)
            .err()
            .unwrap()
            .contains("Read only")
    );
}

#[test]
#[cfg(unix)]
fn signing_is_bound_to_the_preflight_and_never_publishes_invalid_or_interrupted_results() {
    use std::{fs, os::unix::fs::PermissionsExt, sync::atomic::Ordering};
    let folder = tempfile::tempdir().unwrap();
    let worker = folder.path().join("signatures");
    let source = folder.path().join("sample.pdf");
    fs::write(&source, SAMPLE).unwrap();
    let dest = folder.path().join("signed.pdf");
    let flag = AtomicBool::new(false);
    let doc = Document::open_reader(engine(), source.clone(), &flag).unwrap();
    let fp = "1".repeat(64);
    let digest = "2".repeat(64);
    // This stub cannot sign. It only tests the host boundary and failure paths.
    fs::write(&worker,format!(r#"#!/bin/sh
if [ "$1" = list ]; then
  echo '{{"identities":[{{"name":"test","fingerprint":"{fp}","issuer":"sample","expires":"2030-01-01"}}],"digest":"{digest}"}}'
else
  printf broken > "$3"
  echo '{{"integrity":"invalid"}}'
fi
"#)).unwrap();
    fs::set_permissions(&worker, fs::Permissions::from_mode(0o700)).unwrap();
    let list = doc.digital_ids(&worker, &flag).unwrap();
    assert!(list.select(&digest).is_err());
    let approval = list.select(&fp).unwrap();
    let result = doc.sign_copy(&worker, &approval, &dest, &flag, |_| {});
    assert!(result.unwrap_err().contains("validate"));
    assert!(!dest.exists());
    let interrupted = doc.sign_copy(&worker, &approval, &dest, &flag, |_| {
        flag.store(true, Ordering::Relaxed)
    });
    assert_eq!(interrupted.unwrap_err(), "Cancelled");
    assert!(!dest.exists());
    flag.store(false, Ordering::Relaxed);
    fs::write(&dest, b"existing").unwrap();
    assert!(
        doc.sign_copy(&worker, &approval, &dest, &flag, |_| {})
            .is_err()
    );
    assert_eq!(fs::read(&dest).unwrap(), b"existing");
    assert_eq!(fs::read(&source).unwrap(), SAMPLE);
    fs::write(source, b"%PDF-changed").unwrap();
    assert!(
        doc.sign_copy(
            &worker,
            &approval,
            &folder.path().join("new.pdf"),
            &flag,
            |_| {}
        )
        .unwrap_err()
        .contains("changed")
    );
}

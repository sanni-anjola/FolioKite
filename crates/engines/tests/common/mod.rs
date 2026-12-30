#![cfg(unix)]
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

/// Writes a program that a test runs in place of an engine.
///
/// Another process writes it. If this one did, a test that starts an engine at
/// the same moment would hand it the open file, and Linux refuses to run a
/// program that somebody can still write to.
pub fn program(path: &Path, script: &str) {
    let mut shell = Command::new("sh")
        .args(["-c", r#"cat > "$0" && chmod 700 "$0""#])
        .arg(path)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = shell.stdin.take().unwrap();
    input.write_all(script.as_bytes()).unwrap();
    drop(input);
    assert!(shell.wait().unwrap().success());
}

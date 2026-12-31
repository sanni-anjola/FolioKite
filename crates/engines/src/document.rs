//! Desktop PDF jobs. Only pass trusted engine locations and user-selected paths.
use foliokite_core::rotation::Rotation;
use protection::{Password, Permissions, SourceFile};
use std::{
    ffi::OsStr,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

type Result<T> = std::result::Result<T, String>;
const INVALID: &str = "This PDF is damaged or uses an unsupported security method.";
const CHANGED: &str = "This PDF changed on disk. Reopen it before continuing.";
const WRITE_ERROR: &str = "Couldn’t write a copy. Check free space and folder permissions.";
const PREVIEW_LIMIT: u64 = 64 * 1024 * 1024;
const PAGE_ERROR: &str = "This page is too large to preview safely.";
const COLLISION: &str = "That file already exists. Choose a new name to keep both copies.";

fn run(
    cmd: &mut Command,
    limit: u64,
    cancel: &AtomicBool,
    timeout: u64,
    error: &str,
) -> Result<Vec<u8>> {
    run_private(cmd, limit, cancel, timeout, error, &[])
}

fn run_private(
    cmd: &mut Command,
    limit: u64,
    cancel: &AtomicBool,
    timeout: u64,
    error: &str,
    input: &[u8],
) -> Result<Vec<u8>> {
    let (status, bytes) = execute(cmd, limit, cancel, timeout, error, input)?;
    if !status.success() {
        return Err(error.into());
    }
    Ok(bytes)
}

// Only short, bounded job records go down this private pipe. Never
// append their contents to argv, environment, disk-backed files or diagnostics.
fn execute(
    cmd: &mut Command,
    limit: u64,
    cancel: &AtomicBool,
    timeout: u64,
    error: &str,
    input: &[u8],
) -> Result<(std::process::ExitStatus, Vec<u8>)> {
    if input.len() > 2048 {
        return Err(error.into());
    }
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .stdin(if input.is_empty() {
            Stdio::null()
        } else {
            Stdio::piped()
        })
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| {
            if Path::new(cmd.get_program()).file_stem() == Some(OsStr::new("tesseract")) {
                ocr::MISSING
            } else if Path::new(cmd.get_program()).file_stem() == Some(OsStr::new("signatures")) {
                "The digital signature engine is unavailable. Check your installation."
            } else {
                "The qpdf engine is unavailable. Reinstall FolioKite or install qpdf."
            }
        })?;
    if let Some(mut pipe) = child.stdin.take()
        && pipe.write_all(input).is_err()
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error.into());
    }
    let mut output = child.stdout.take().unwrap();
    // Drain concurrently to avoid blocking on a full pipe. Closing an oversized
    // stream makes the writer stop, even when a page references huge resources.
    let reader = thread::spawn(move || {
        let mut buf = vec![];
        if limit == 0 {
            return std::io::copy(&mut output, &mut std::io::sink()).map(|_| buf);
        }
        output.take(limit + 1).read_to_end(&mut buf).map(|_| buf)
    });
    let start = Instant::now();
    let mut pause = Duration::from_micros(250);
    loop {
        if cancel.load(Ordering::Relaxed) || start.elapsed().as_secs() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader.join();
            return Err(if cancel.load(Ordering::Relaxed) {
                "Cancelled"
            } else {
                "The PDF engine timed out."
            }
            .into());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let buf = reader.join().map_err(|_| error)?.map_err(|_| error)?;
                if buf.len() as u64 > limit {
                    return Err(if limit == PREVIEW_LIMIT {
                        PAGE_ERROR
                    } else {
                        error
                    }
                    .into());
                }
                return Ok((status, buf));
            }
            Ok(None) => {
                thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(6));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.into());
            }
        }
    }
}

/// qpdf exits with 3 after recovering from minor damage. Accept that for files
/// the user picked. Outputs go through a plain, strict command in `validate`.
fn tolerant(engine: &Path) -> Command {
    let mut cmd = Command::new(engine);
    cmd.arg("--warning-exit-0");
    cmd
}

fn parse_count(output: &[u8]) -> Result<u32> {
    String::from_utf8_lossy(output)
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| INVALID.into())
}

pub struct Document {
    engine: PathBuf,
    path: PathBuf,
    modified: SystemTime,
    pub pages: u32,
    pub bytes: u64,
    pub name: String,
    /// qpdf had to recover the file structure. Pages could be missing.
    pub repaired: bool,
    pub read_only: Option<&'static str>,
    pub form: Option<forms::Form>,
    pub permissions: Option<Permissions>,
    /// Content was removed for good, here or in the file this was made from.
    redacted: bool,
    password: Option<Password>,
    _workspace: Option<tempfile::TempDir>,
    image: Option<(PathBuf, u64, SystemTime)>,
    metadata_cache: Mutex<Option<Arc<serde_json::Value>>>,
    file_handle: OnceLock<File>,
    render_images_safe: OnceLock<bool>,
}

impl Document {
    pub(super) fn from_verified(
        engine: PathBuf,
        path: PathBuf,
        pages: u32,
        name: String,
    ) -> Result<Self> {
        let path = dunce::canonicalize(path).map_err(|_| WRITE_ERROR)?;
        let meta = path.metadata().map_err(|_| WRITE_ERROR)?;
        let modified = meta.modified().map_err(|_| WRITE_ERROR)?;
        Ok(Self {
            engine,
            path,
            modified,
            pages,
            bytes: meta.len(),
            name,
            repaired: false,
            read_only: None,
            form: None,
            permissions: None,
            redacted: false,
            password: None,
            _workspace: None,
            image: None,
            metadata_cache: Mutex::new(None),
            file_handle: OnceLock::new(),
            render_images_safe: OnceLock::new(),
        })
    }
    pub fn sample(engine: PathBuf, data: &[u8], cancel: &AtomicBool) -> Result<Self> {
        let dir = workspace::directory().map_err(|_| WRITE_ERROR)?;
        let path = dir.path().join("Alpine Journal.pdf");
        fs::write(&path, data).map_err(|_| WRITE_ERROR)?;
        let mut doc = Self::open(engine, path, cancel)?;
        doc._workspace = Some(dir);
        Ok(doc)
    }

    pub fn open(engine: PathBuf, path: PathBuf, cancel: &AtomicBool) -> Result<Self> {
        let doc = Self::open_reader(engine, path, cancel)?;
        doc.editable()?;
        Ok(doc)
    }

    pub fn open_reader(engine: PathBuf, path: PathBuf, cancel: &AtomicBool) -> Result<Self> {
        Self::open_with_password(engine, path, None, cancel)
    }

    pub fn open_with_password(
        engine: PathBuf,
        path: PathBuf,
        password: Option<Password>,
        cancel: &AtomicBool,
    ) -> Result<Self> {
        // Windows canonical paths start with \\?\. qpdf treats that question mark
        // as a wildcard and then cannot find the file, so use the plain form.
        let path = dunce::canonicalize(path).map_err(|_| "This file is unavailable.")?;
        if !path.is_file()
            || !path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
        {
            return Err("Choose a PDF file.".into());
        }
        let meta = path.metadata().map_err(|_| INVALID)?;
        let modified = meta.modified().map_err(|_| INVALID)?;
        let mut header = [0; 5];
        File::open(&path)
            .and_then(|mut f| f.read_exact(&mut header))
            .map_err(|_| INVALID)?;
        if &header != b"%PDF-" {
            return Err(INVALID.into());
        }
        let source = SourceFile {
            engine: &engine,
            path: &path,
            password: password.as_ref(),
        };
        let encrypted = source.probe(cancel)?;
        let reader::Inspection {
            mut read_only,
            permissions,
            mut form,
        } = reader::inspect(&source, encrypted, cancel)?;
        let strict = source.count(false, cancel);
        let repaired = strict.is_err();
        if repaired && form.take().is_some() {
            read_only = Some("Damaged form · filling is unavailable");
        }
        let pages = strict.or_else(|_| source.count(true, cancel))?;
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let doc = Self {
            engine,
            path,
            modified,
            pages,
            bytes: meta.len(),
            name,
            repaired,
            read_only,
            form,
            permissions,
            redacted: false,
            password,
            _workspace: None,
            image: None,
            metadata_cache: Mutex::new(None),
            file_handle: OnceLock::new(),
            render_images_safe: OnceLock::new(),
        };
        doc.unchanged()?;
        Ok(doc)
    }

    fn qpdf(&self) -> Command {
        tolerant(&self.engine)
    }

    fn unchanged(&self) -> Result<()> {
        if let Some((path, len, modified)) = &self.image {
            let info = path.metadata().map_err(|_| CHANGED)?;
            if info.len() != *len || info.modified().ok() != Some(*modified) {
                return Err(CHANGED.into());
            }
        }
        let meta = self.path.metadata().map_err(|_| CHANGED)?;
        if meta.len() != self.bytes || meta.modified().ok() != Some(self.modified) {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    pub fn preview(&self, page: u32, cancel: &AtomicBool) -> Result<Vec<u8>> {
        self.unchanged()?;
        if page == 0 || page > self.pages {
            return Err("Page out of range.".into());
        }
        let mut cmd = self.qpdf();
        cmd.args(["--empty", "--pages"]).arg(&self.path);
        let input = self.source().credentials(&mut cmd);
        let bytes = run_private(
            cmd.arg(page.to_string()).args(["--", "-"]),
            PREVIEW_LIMIT,
            cancel,
            90,
            INVALID,
            &input,
        )?;
        self.unchanged()?;
        Ok(bytes)
    }

    pub fn copy(
        &self,
        plan: &Rotation,
        dest: &Path,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<u64> {
        self.export(dest, cancel, |path| {
            check_destination_space(path, self.bytes)?;
            stage("Writing copy");
            let mut cmd = self.qpdf();
            let _args = self.rotations(&mut cmd, plan)?;
            run(
                cmd.arg("--decode-level=none").arg(&self.path).arg(path),
                1024,
                cancel,
                3600,
                WRITE_ERROR,
            )?;
            stage("Checking copy");
            self.validate(path, cancel)
        })
    }

    fn rotations(&self, cmd: &mut Command, plan: &Rotation) -> Result<tempfile::NamedTempFile> {
        let args = plan.arguments(self.pages)?;
        // qpdf argument files keep long lists below Windows command-line limits.
        let mut ranges = workspace::file().map_err(|_| WRITE_ERROR)?;
        if !args.is_empty() {
            for arg in args {
                writeln!(ranges, "{arg}").map_err(|_| WRITE_ERROR)?;
            }
            let mut ref_arg = OsStr::new("@").to_os_string();
            ref_arg.push(ranges.path());
            cmd.arg(ref_arg);
        }
        Ok(ranges)
    }

    fn write_patch(
        &self,
        patch: &serde_json::Value,
        plan: &Rotation,
        path: &Path,
        cancel: &AtomicBool,
    ) -> Result<()> {
        // qpdf requires a seekable patch file. Keep it inside the private
        // session and unlink immediately after writing the staged copy.
        let folder = workspace::directory().map_err(|_| WRITE_ERROR)?;
        let mut file = tempfile::NamedTempFile::new_in(folder.path()).map_err(|_| WRITE_ERROR)?;
        serde_json::to_writer(&mut file, patch).map_err(|_| WRITE_ERROR)?;
        file.flush().map_err(|_| WRITE_ERROR)?;
        let mut option = std::ffi::OsString::from("--update-from-json=");
        option.push(file.path());
        let mut cmd = Command::new(&self.engine);
        let _angles = self.rotations(&mut cmd, plan)?;
        run(
            cmd.arg(&self.path)
                .arg(option)
                .args(["--stream-data=preserve", "--min-version=1.5"])
                .arg(path),
            1024,
            cancel,
            3600,
            WRITE_ERROR,
        )?;
        drop(file);
        drop(folder);
        Ok(())
    }

    fn validate(&self, path: &Path, cancel: &AtomicBool) -> Result<()> {
        self.validate_pages(path, self.pages, cancel)
    }
    fn validate_pages(&self, path: &Path, pages: u32, cancel: &AtomicBool) -> Result<()> {
        let output = run(
            Command::new(&self.engine)
                .args(["--check", "--show-npages"])
                .arg(path),
            65536,
            cancel,
            3600,
            "The copy failed validation. Your original is untouched.",
        )?;
        let actual = String::from_utf8_lossy(&output)
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .and_then(|line| line.trim().parse::<u32>().ok())
            .filter(|n| *n > 0)
            .ok_or(INVALID)?;
        if actual != pages {
            return Err("Page count changed during export.".into());
        }
        Ok(())
    }

    fn export(
        &self,
        dest: &Path,
        cancel: &AtomicBool,
        write: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<u64> {
        self.editable()?;
        if !dest
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
        {
            return Err("Choose a filename ending in .pdf.".into());
        }
        self.unchanged()?;
        commit(dest, cancel, |path| {
            write(path)?;
            self.unchanged()
        })
    }
}
fn check_destination_space(path: &Path, bytes: u64) -> Result<()> {
    let folder = path.parent().ok_or(WRITE_ERROR)?;
    if fs2::available_space(folder).is_ok_and(|available| available < bytes.saturating_add(8 << 20))
    {
        return Err("Not enough space in the destination folder. Choose a different drive or free some space.".into());
    }
    Ok(())
}

fn stage_temp(
    dest: &Path,
    cancel: &AtomicBool,
    write: impl FnOnce(&Path) -> Result<()>,
) -> Result<tempfile::NamedTempFile> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    if dest.symlink_metadata().is_ok() {
        return Err(COLLISION.into());
    }

    let parent = dest.parent().ok_or(WRITE_ERROR)?;
    let mut temp = tempfile::Builder::new();
    temp.prefix(".foliokite-");
    // A temporary file is private. A saved copy gets the usual permissions, so
    // that others can open it in a shared folder. The system applies the umask.
    #[cfg(unix)]
    temp.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o666));
    let temp = temp.tempfile_in(parent).map_err(|_| WRITE_ERROR)?;
    write(temp.path())?;
    temp.as_file().sync_all().map_err(|_| WRITE_ERROR)?;
    Ok(temp)
}

fn publish_temp(temp: tempfile::NamedTempFile, dest: &Path, cancel: &AtomicBool) -> Result<u64> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let file = match temp.persist_noclobber(dest) {
        Ok(file) => file,
        Err(e) if e.error.kind() == ErrorKind::AlreadyExists => return Err(COLLISION.into()),
        // A placeholder followed by rename has a race with other writers.
        Err(_) => return Err("Can’t safely save here. Choose another folder or drive.".into()),
    };
    Ok(file.metadata().map_err(|_| WRITE_ERROR)?.len())
}

fn commit(
    dest: &Path,
    cancel: &AtomicBool,
    write: impl FnOnce(&Path) -> Result<()>,
) -> Result<u64> {
    let temp = stage_temp(dest, cancel, write)?;
    publish_temp(temp, dest, cancel)
}

mod appearance;
pub mod changes;
mod density;
mod geometry;
use geometry::Geometry;
pub mod forms;
pub mod marks;
pub mod ocr;
pub mod optimize;
pub mod organize;
pub mod photo;
pub mod protection;
mod reader;
pub mod redact;
pub use reader::fingerprint;
pub mod review;
pub mod signatures;
pub mod workspace;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn insufficient_capacity_and_mid_write_failure() {
        let folder = tempfile::tempdir().unwrap();
        let out = folder.path().join("copy.pdf");
        assert!(
            check_destination_space(&out, u64::MAX)
                .unwrap_err()
                .contains("space")
        );
        let err = commit(&out, &AtomicBool::new(false), |path| {
            fs::write(path, b"partial").unwrap();
            Err(WRITE_ERROR.into())
        });
        assert!(err.is_err());
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 0);
    }
    #[cfg(unix)]
    #[test]
    fn saved_copies_have_the_usual_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let usual = dir.path().join("usual.pdf");
        fs::write(&usual, "x").unwrap();
        let out = dir.path().join("copy.pdf");
        commit(&out, &AtomicBool::new(false), |path| {
            fs::write(path, "x").map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(mode(&out), mode(&usual));
    }
    #[test]
    fn concurrent_saves_never_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("copy.pdf");
        let wins = thread::scope(|scope| {
            let jobs: Vec<_> = (0..8u8)
                .map(|n| {
                    let out = &out;
                    scope.spawn(move || {
                        commit(out, &AtomicBool::new(false), |path| {
                            fs::write(path, [n; 4096]).map_err(|e| e.to_string())
                        })
                        .is_ok()
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|j| j.join().unwrap())
                .filter(|won| *won)
                .count()
        });
        assert_eq!(wins, 1);
        let data = fs::read(out).unwrap();
        assert_eq!(data.len(), 4096);
        assert!(data.iter().all(|b| *b == data[0]));
    }
    #[cfg(unix)]
    #[test]
    #[ignore = "Needs a mounted exFAT volume"]
    fn exfat_volume() {
        let folder = PathBuf::from(std::env::var_os("FOLIOKITE_EXFAT").unwrap());
        let dir = tempfile::tempdir_in(folder).unwrap();
        let out = dir.path().join("copy.pdf");
        let result = commit(&out, &AtomicBool::new(false), |path| {
            fs::write(path, b"new").map_err(|e| e.to_string())
        });
        assert!(result.unwrap_err().contains("another folder"));
        assert!(!out.exists());
    }
    #[test]
    fn destination_appearing_mid_write_is_preserved() {
        let folder = tempfile::tempdir().unwrap();
        let out = folder.path().join("copy.pdf");
        let err = commit(&out, &AtomicBool::new(false), |path| {
            fs::write(path, b"new").unwrap();
            fs::write(&out, b"other").unwrap();
            Ok(())
        });
        assert_eq!(err.unwrap_err(), COLLISION);
        assert_eq!(fs::read(&out).unwrap(), b"other");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
    }
}

//! Desktop PDF jobs. Only pass trusted engine locations and user-selected paths.
use foliokite_core::rotation::Rotation;
use std::{
    ffi::OsStr,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant, SystemTime},
};

type Result<T> = std::result::Result<T, String>;
const INVALID: &str = "Couldn’t read this PDF. Check that it opens without a password.";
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
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| {
            if Path::new(cmd.get_program()).file_stem() == Some(OsStr::new("tesseract")) {
                ocr::MISSING
            } else {
                "The qpdf engine is unavailable. Reinstall FolioKite or install qpdf."
            }
        })?;
    let output = child.stdout.take().unwrap();
    // Drain concurrently to avoid blocking on a full pipe. Closing an oversized
    // stream makes the writer stop, even when a page references huge resources.
    let reader = thread::spawn(move || {
        let mut buf = vec![];
        output.take(limit + 1).read_to_end(&mut buf).map(|_| buf)
    });
    let start = Instant::now();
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
                if !status.success() {
                    return Err(error.into());
                }
                return Ok(buf);
            }
            Ok(None) => thread::sleep(Duration::from_millis(6)),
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

fn count(mut engine: Command, file: &Path, cancel: &AtomicBool) -> Result<u32> {
    let output = run(
        engine.arg("--show-npages").arg(file),
        64,
        cancel,
        90,
        INVALID,
    )?;
    String::from_utf8_lossy(&output)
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
    _workspace: Option<tempfile::TempDir>,
    image: Option<(PathBuf, u64, SystemTime)>,
}

impl Document {
    pub fn sample(engine: PathBuf, data: &[u8], cancel: &AtomicBool) -> Result<Self> {
        let dir = workspace::directory().map_err(|_| WRITE_ERROR)?;
        let path = dir.path().join("Alpine Journal.pdf");
        fs::write(&path, data).map_err(|_| WRITE_ERROR)?;
        let mut doc = Self::open(engine, path, cancel)?;
        doc._workspace = Some(dir);
        Ok(doc)
    }

    pub fn open(engine: PathBuf, path: PathBuf, cancel: &AtomicBool) -> Result<Self> {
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
        let strict = count(Command::new(&engine), &path, cancel);
        let repaired = strict.is_err();
        let pages = strict.or_else(|_| count(tolerant(&engine), &path, cancel))?;
        let json = run(
            tolerant(&engine)
                .args(["--json", "--json-key=acroform", "--json-key=encrypt"])
                .arg(&path),
            1024 * 1024,
            cancel,
            90,
            INVALID,
        )?;
        let flags: serde_json::Value = serde_json::from_slice(&json).map_err(|_| INVALID)?;
        if flags["acroform"]["hasacroform"] != false || flags["encrypt"]["encrypted"] != false {
            return Err(
                "Encrypted, signed or interactive PDFs aren’t supported in this version.".into(),
            );
        }
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        Ok(Self {
            engine,
            path,
            modified,
            pages,
            bytes: meta.len(),
            name,
            repaired,
            _workspace: None,
            image: None,
        })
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
        run(
            self.qpdf()
                .args(["--empty", "--pages"])
                .arg(&self.path)
                .arg(page.to_string())
                .args(["--", "-"]),
            PREVIEW_LIMIT,
            cancel,
            90,
            INVALID,
        )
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
                cmd.arg(&self.path).arg(path),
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

    fn validate(&self, path: &Path, cancel: &AtomicBool) -> Result<()> {
        self.validate_pages(path, self.pages, cancel)
    }
    fn validate_pages(&self, path: &Path, pages: u32, cancel: &AtomicBool) -> Result<()> {
        if count(Command::new(&self.engine), path, cancel)? != pages {
            return Err("Page count changed during export.".into());
        }
        run(
            Command::new(&self.engine).arg("--check").arg(path),
            65536,
            cancel,
            3600,
            "The copy failed validation. Your original is untouched.",
        )?;
        Ok(())
    }

    fn export(
        &self,
        dest: &Path,
        cancel: &AtomicBool,
        write: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<u64> {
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

fn commit(
    dest: &Path,
    cancel: &AtomicBool,
    write: impl FnOnce(&Path) -> Result<()>,
) -> Result<u64> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    if dest.symlink_metadata().is_ok() {
        return Err(COLLISION.into());
    }

    let parent = dest.parent().ok_or(WRITE_ERROR)?;
    let temp = tempfile::Builder::new()
        .prefix(".foliokite-")
        .tempfile_in(parent)
        .map_err(|_| WRITE_ERROR)?;
    write(temp.path())?;
    temp.as_file().sync_all().map_err(|_| WRITE_ERROR)?;

    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let file = match temp.persist_noclobber(dest) {
        Ok(file) => file,
        Err(e) if e.error.kind() == ErrorKind::AlreadyExists => return Err(COLLISION.into()),
        // On macOS and Linux, exFAT and FAT drives have neither exclusive
        // renames nor hard links. Windows moves without replacing on any drive.
        #[cfg(unix)]
        Err(e) => claim(e.file, dest, || ())?,
        #[cfg(not(unix))]
        Err(_) => return Err(WRITE_ERROR.into()),
    };
    Ok(file.metadata().map_err(|_| WRITE_ERROR)?.len())
}

/// Reserve the name with an exclusive create, which works on every filesystem,
/// then swap the finished file into place. Only ever replace or remove our own
/// empty placeholder, so another app's file survives if it takes the name.
///
/// These drives offer no atomic swap. The check and the rename are separate
/// calls, and losing power between reserving and renaming can leave an empty
/// file. It never leaves a partial PDF.
#[cfg(unix)]
fn claim(temp: tempfile::NamedTempFile, dest: &Path, reserved: impl FnOnce()) -> Result<File> {
    use std::os::unix::fs::MetadataExt;
    let placeholder = File::create_new(dest).map_err(|e| {
        if e.kind() == ErrorKind::AlreadyExists {
            COLLISION
        } else {
            WRITE_ERROR
        }
    })?;
    // FAT drives can give every empty file the same number, so size counts too.
    let ours = || {
        let (Ok(held), Ok(found)) = (placeholder.metadata(), dest.symlink_metadata()) else {
            return false;
        };
        found.is_file()
            && found.len() == 0
            && (held.dev(), held.ino()) == (found.dev(), found.ino())
    };
    reserved();
    if !ours() {
        return Err(COLLISION.into());
    }
    temp.persist(dest).map_err(|_| {
        if ours() {
            let _ = fs::remove_file(dest);
        }
        WRITE_ERROR.into()
    })
}

mod density;
pub mod ocr;
pub mod optimize;
pub mod organize;
pub mod photo;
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
    fn staged(folder: &Path, data: &[u8]) -> tempfile::NamedTempFile {
        let mut temp = tempfile::NamedTempFile::new_in(folder).unwrap();
        temp.write_all(data).unwrap();
        temp
    }
    /// Everything the fallback promises, on whichever drive holds `folder`.
    #[cfg(unix)]
    fn check_claims(folder: &Path) {
        let out = folder.join("copy.pdf");
        let files = || {
            let names = fs::read_dir(folder).unwrap().flatten();
            // macOS keeps its own folders on external drives.
            names
                .filter(|f| !f.file_name().to_string_lossy().starts_with(['.', '$']))
                .count()
        };
        claim(staged(folder, b"new"), &out, || ()).unwrap();
        assert_eq!(fs::read(&out).unwrap(), b"new");
        // The name was already taken.
        fs::write(&out, b"other").unwrap();
        assert_eq!(
            claim(staged(folder, b"new"), &out, || ()).unwrap_err(),
            COLLISION
        );
        assert_eq!(fs::read(&out).unwrap(), b"other");
        fs::remove_file(&out).unwrap();
        // Another app writes into the placeholder, or swaps in its own file.
        let result = claim(staged(folder, b"new"), &out, || {
            fs::write(&out, b"typed").unwrap()
        });
        assert_eq!(result.unwrap_err(), COLLISION);
        assert_eq!(fs::read(&out).unwrap(), b"typed");
        fs::remove_file(&out).unwrap();
        let other = folder.join("other.pdf");
        let result = claim(staged(folder, b"new"), &out, || {
            fs::write(&other, b"moved").unwrap();
            fs::rename(&other, &out).unwrap();
        });
        assert_eq!(result.unwrap_err(), COLLISION);
        assert_eq!(fs::read(&out).unwrap(), b"moved");
        fs::remove_file(&out).unwrap();
        // The finished file vanishes, so the final rename fails.
        let temp = staged(folder, b"new");
        let path = temp.path().to_owned();
        let result = claim(temp, &out, || fs::remove_file(&path).unwrap());
        assert_eq!(result.unwrap_err(), WRITE_ERROR);
        assert_eq!(files(), 0);
        // Many saves race for one name. One wins, and its file is complete.
        let wins = thread::scope(|scope| {
            let jobs: Vec<_> = (0..8u8)
                .map(|n| {
                    let out = &out;
                    scope.spawn(move || claim(staged(folder, &[n; 4096]), out, || ()).is_ok())
                })
                .collect();
            jobs.into_iter()
                .map(|j| j.join().unwrap())
                .filter(|won| *won)
                .count()
        });
        assert_eq!(wins, 1);
        let data = fs::read(&out).unwrap();
        assert!(data.len() == 4096 && data.iter().all(|b| *b == data[0]));
        assert_eq!(files(), 1);
        fs::remove_file(&out).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn claiming_a_name_never_replaces_a_file() {
        check_claims(tempfile::tempdir().unwrap().path());
    }
    /// Set FOLIOKITE_EXFAT to a folder on a mounted exFAT or FAT volume.
    #[cfg(unix)]
    #[test]
    #[ignore = "Needs a mounted exFAT volume"]
    fn exfat_volume() {
        let folder = PathBuf::from(std::env::var_os("FOLIOKITE_EXFAT").unwrap());
        // Prove this drive really takes the fallback.
        let probe = staged(&folder, b"new").persist_noclobber(folder.join("probe.pdf"));
        assert_ne!(probe.unwrap_err().error.kind(), ErrorKind::AlreadyExists);
        check_claims(&folder);
        let out = folder.join("copy.pdf");
        let save = |data: &'static [u8]| {
            commit(&out, &AtomicBool::new(false), move |path| {
                fs::write(path, data).map_err(|e| e.to_string())
            })
        };
        assert_eq!(save(b"new").unwrap(), 3);
        assert_eq!(save(b"other").unwrap_err(), COLLISION);
        assert_eq!(fs::read(&out).unwrap(), b"new");
        fs::remove_file(out).unwrap();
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

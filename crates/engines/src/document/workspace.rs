//! A private directory per running desktop instance. Only recover marked,
//! unlocked sessions under our cache, never files in a user's output folder.
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tempfile::{NamedTempFile, TempDir};

const PREFIX: &str = "session-";
const MARKER: &str = ".foliokite-lease";
const MAGIC: &[u8] = b"FolioKite temporary session v1\n";
static ROOT: OnceLock<PathBuf> = OnceLock::new();

pub struct SessionDir {
    // Drop the lock before TempDir, including on Windows.
    _lock: File,
    dir: TempDir,
}

impl SessionDir {
    fn create(root: &Path) -> io::Result<Self> {
        fs::create_dir_all(root)?;
        if !root.symlink_metadata()?.is_dir() {
            return Err(io::Error::other("Expected a cache directory"));
        }
        let mut builder = tempfile::Builder::new();
        builder.prefix(PREFIX).rand_bytes(16);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let dir = builder.tempdir_in(root)?;
        let mut lock = File::create_new(dir.path().join(MARKER))?;
        lock.lock()?;
        lock.write_all(MAGIC)?;
        Ok(Self { _lock: lock, dir })
    }
}

/// Caller holds the returned guard for the lifetime of the app.
pub fn start(cache: &Path) -> io::Result<SessionDir> {
    let root = cache.join("work-v1");
    let session = SessionDir::create(&root)?;
    ROOT.set(session.dir.path().to_owned())
        .map_err(|_| io::Error::other("Session already started"))?;
    // Cleanup can be slow after an interrupted multi-gigabyte job.
    let _ = std::thread::Builder::new()
        .name("scratch-cleanup".into())
        .spawn(move || recover(&root));
    Ok(session)
}

fn recover(root: &Path) {
    let Ok(items) = root.read_dir() else { return };
    for entry in items.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|t| t.is_dir())
            || !entry.file_name().to_str().is_some_and(|s| {
                s.strip_prefix(PREFIX).is_some_and(|id| {
                    id.len() == 16 && id.bytes().all(|b| b.is_ascii_alphanumeric())
                })
            })
        {
            continue;
        }
        let marker = path.join(MARKER);
        if !marker
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == MAGIC.len() as u64)
        {
            continue;
        }
        let Ok(mut lock) = File::options().read(true).write(true).open(marker) else {
            continue;
        };
        let mut bytes = [0; MAGIC.len()];
        if lock.try_lock().is_ok() && lock.read_exact(&mut bytes).is_ok() && bytes == MAGIC {
            let _ = fs::remove_dir_all(path);
        }
    }
}

pub(super) fn root() -> PathBuf {
    ROOT.get().cloned().unwrap_or_else(std::env::temp_dir)
}
pub fn managed() -> bool {
    ROOT.get().is_some()
}

pub fn directory() -> io::Result<TempDir> {
    tempfile::tempdir_in(root())
}
pub(super) fn file() -> io::Result<NamedTempFile> {
    NamedTempFile::new_in(root())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recover_only_abandoned_sessions() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path();
        let active = SessionDir::create(root).unwrap();
        let stale = SessionDir::create(root).unwrap();
        let old = stale.dir.keep();
        drop(stale._lock);
        fs::write(old.join("work.pdf"), "partial").unwrap();
        let unknown = root.join("session-1234567890123456");
        fs::create_dir(&unknown).unwrap();
        fs::write(unknown.join(MARKER), vec![0; MAGIC.len()]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&unknown, root.join("session-abcdefghijklmnop")).unwrap();
        recover(root);
        assert!(active.dir.path().is_dir());
        assert!(!old.exists());
        assert!(unknown.is_dir());
        #[cfg(unix)]
        assert!(root.join("session-abcdefghijklmnop").is_symlink());
    }
}

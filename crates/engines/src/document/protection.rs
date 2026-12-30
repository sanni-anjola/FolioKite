//! qpdf handles PDF authentication and encryption. Credentials live only for
//! the lifetime of an authenticated reader or one protected-copy operation.
use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub const PASSWORD_REQUIRED: &str = "Open this PDF on its own and enter its password.";
pub const WRONG_PASSWORD: &str = "That password didn't open this PDF. Try again.";
const VERIFY: &str = "The protected copy failed verification. No file was saved.";
const UNSUPPORTED: &str =
    "This PDF uses unsupported protection or has damaged security information.";

// Deliberately neither Debug, Serialize nor Clone. Keep leading/trailing spaces.
pub struct Password(Zeroizing<String>);
impl Password {
    pub fn new(value: String) -> Result<Self> {
        let value = Zeroizing::new(value);
        if value.len() > 1024 || value.contains(['\n', '\r', '\0']) {
            return Err(
                "This password is too long or contains an unsupported control character.".into(),
            );
        }
        Ok(Self(value))
    }
    fn validate_new(&self) -> Result<()> {
        if self.0.trim().is_empty() {
            return Err("Choose a non-blank password.".into());
        }
        // Standard security handler revision 6 only uses the first 127 bytes.
        if self.0.len() > 127 {
            return Err("Use at most 127 UTF-8 bytes for the password.".into());
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for Password {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        Self::new(String::deserialize(d)?).map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Copy, Serialize)]
pub struct Permissions {
    pub copy: bool,
    pub print: bool,
    pub lockable: bool,
}

pub(super) struct SourceFile<'a> {
    pub engine: &'a Path,
    pub path: &'a Path,
    pub password: Option<&'a Password>,
}

impl SourceFile<'_> {
    pub(super) fn credentials(&self, cmd: &mut Command) -> Zeroizing<Vec<u8>> {
        let mut input = Zeroizing::new(Vec::new());
        if let Some(password) = self.password {
            cmd.arg("@-");
            input.reserve_exact(password.0.len() + 12);
            input.extend_from_slice(b"--password=");
            input.extend_from_slice(password.0.as_bytes());
            input.push(b'\n');
        }
        input
    }
    fn password_status(&self, cancel: &AtomicBool) -> Result<i32> {
        let mut cmd = Command::new(self.engine);
        let input = self.credentials(&mut cmd);
        let (status, _) = execute(
            cmd.arg("--requires-password").arg(self.path),
            64,
            cancel,
            90,
            INVALID,
            &input,
        )?;
        status.code().ok_or_else(|| UNSUPPORTED.into())
    }
    pub(super) fn probe(&self, cancel: &AtomicBool) -> Result<bool> {
        match (self.password_status(cancel)?, self.password.is_some()) {
            (0, false) => Err(PASSWORD_REQUIRED.into()),
            (0, true) => Err(WRONG_PASSWORD.into()),
            (2, false) => Ok(false), // Inspect the catalog next. Errors also return 2.
            (3, _) => Ok(true),
            _ => Err(UNSUPPORTED.into()),
        }
    }
    pub(super) fn read(
        &self,
        cmd: &mut Command,
        limit: u64,
        cancel: &AtomicBool,
        timeout: u64,
        error: &str,
    ) -> Result<Vec<u8>> {
        let input = self.credentials(cmd);
        run_private(cmd.arg(self.path), limit, cancel, timeout, error, &input)
    }
    pub(super) fn count(&self, repair: bool, cancel: &AtomicBool) -> Result<u32> {
        let mut cmd = if repair {
            tolerant(self.engine)
        } else {
            Command::new(self.engine)
        };
        let bytes = self.read(cmd.arg("--show-npages"), 64, cancel, 90, INVALID)?;
        super::parse_count(&bytes)
    }

    fn verify(&self, pages: u32, cancel: &AtomicBool) -> Result<()> {
        // A blank credential must be refused and the intended one accepted.
        if (SourceFile {
            password: None,
            ..*self
        })
        .password_status(cancel)?
            != 0
            || self.password_status(cancel)? != 3
            || self.count(false, cancel)? != pages
        {
            return Err(VERIFY.into());
        }
        let info = Zeroizing::new(self.read(
            Command::new(self.engine).args(["--json", "--json-key=encrypt"]),
            64 * 1024,
            cancel,
            90,
            VERIFY,
        )?);
        #[derive(Deserialize)]
        struct Report {
            encrypt: Encryption,
        }
        #[derive(Deserialize)]
        struct Encryption {
            encrypted: bool,
            userpasswordmatched: bool,
            parameters: Profile,
        }
        #[derive(Deserialize)]
        struct Profile {
            bits: u16,
            streammethod: String,
            stringmethod: String,
        }
        let enc = serde_json::from_slice::<Report>(&info)
            .map_err(|_| VERIFY)?
            .encrypt;
        let p = enc.parameters;
        if !enc.encrypted
            || !enc.userpasswordmatched
            || p.bits != 256
            || p.streammethod != "AESv3"
            || p.stringmethod != "AESv3"
        {
            return Err(VERIFY.into());
        }
        // --check can include sensitive diagnostics. Discard its output.
        self.read(
            Command::new(self.engine).arg("--check"),
            0,
            cancel,
            3600,
            VERIFY,
        )?;
        Ok(())
    }
}

impl Document {
    pub(super) fn source(&self) -> SourceFile<'_> {
        SourceFile {
            engine: &self.engine,
            path: &self.path,
            password: self.password.as_ref(),
        }
    }
    pub fn lock_path(&self) -> Result<PathBuf> {
        if !self.permissions.is_some_and(|p| p.lockable) {
            return Err("This document cannot be locked.".into());
        }
        self.unchanged()?;
        Ok(self.path.clone())
    }
    pub fn printable(&self) -> Result<()> {
        self.unchanged()?;
        // Printing never rewrites the file. Only its own permissions can refuse.
        if self.permissions.is_some_and(|p| !p.print) {
            return Err("This PDF doesn’t allow printing.".into());
        }
        Ok(())
    }
    pub fn protect(
        &self,
        plan: &Rotation,
        password: Password,
        dest: &Path,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<u64> {
        self.editable()?;
        password.validate_new()?;
        self.export(dest, cancel, |path| {
            check_destination_space(path, self.bytes)?;
            stage("Protecting copy");
            let mut cmd = self.qpdf();
            let _rotations = self.rotations(&mut cmd, plan)?;
            // qpdf 11.7+ accepts named fields, including passwords starting
            // with a dash or @. The owner credential is independent and random.
            let mut random = Zeroizing::new([0u8; 32]);
            getrandom::fill(&mut *random)
                .map_err(|_| "Couldn’t generate a secure owner password.")?;
            let mut input = Zeroizing::new(String::with_capacity(320));
            input.push_str("--encrypt\n--user-password=");
            input.push_str(&password.0);
            input.push_str("\n--owner-password=");
            URL_SAFE_NO_PAD.encode_string(random.as_slice(), &mut input);
            input.push_str("\n--bits=256\n--\n");
            run_private(
                cmd.arg("@-").arg(&self.path).arg(path),
                1024,
                cancel,
                3600,
                "Couldn’t protect this copy. Check free space and qpdf 11.7 or later.",
                input.as_bytes(),
            )?;
            drop(input);
            drop(random);
            stage("Verifying password and PDF");
            SourceFile {
                engine: &self.engine,
                path,
                password: Some(&password),
            }
            .verify(self.pages, cancel)
        })
    }
}

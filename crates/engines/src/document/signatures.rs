//! Only public certificate information crosses the IPC boundary. The native
//! provider owns the key. A signing request is bound to the preflight digest.
use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const FAILED: &str = "Couldn’t inspect this PDF’s signatures. The format may be unsupported.";
const WORKER: &str = "The digital signature engine is unavailable. Check your installation.";
const BLOCKED: &str = "Sign an unsigned, undamaged PDF without interactive fields or protection.";
const VERIFY: &str = "Couldn’t validate the signed copy. Your original is untouched.";

#[derive(Serialize, Deserialize, Clone)]
pub struct Identity {
    pub name: String,
    pub issuer: String,
    pub expires: String,
    pub fingerprint: String,
}
#[derive(Deserialize)]
pub struct Choices {
    pub identities: Vec<Identity>,
    digest: String,
}

pub struct Approval {
    pub identity: Identity,
    digest: String,
}

impl Choices {
    pub fn select(&self, fingerprint: &str) -> Result<Approval> {
        let identity = self
            .identities
            .iter()
            .find(|i| i.fingerprint == fingerprint)
            .ok_or("Choose a digital ID again.")?;
        Ok(Approval {
            identity: identity.clone(),
            digest: self.digest.clone(),
        })
    }
}

fn hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
}

impl Document {
    fn signature_job(
        &self,
        engine: &Path,
        job: &str,
        extra: Option<&Path>,
        input: &[u8],
        cancel: &AtomicBool,
    ) -> Result<Value> {
        if self.is_image() || self.permissions.is_some() {
            return Err("Signature checks require the original, unencrypted PDF.".into());
        }
        if !engine.is_absolute() || !engine.is_file() {
            return Err(WORKER.into());
        }
        self.unchanged()?;
        let mut cmd = Command::new(engine);
        cmd.arg(job).arg(&self.path);
        if let Some(extra) = extra {
            cmd.arg(extra);
        }
        let raw = run_private(&mut cmd, 1 << 20, cancel, 1800, WORKER, input)?;
        self.unchanged()?;
        let value: Value = serde_json::from_slice(&raw).map_err(|_| WORKER)?;
        if let Some(error) = value["error"].as_str() {
            let message = match error {
                "restricted" => BLOCKED,
                "changed" => CHANGED,
                "identity" => "The digital ID is no longer available. Reconnect it and try again.",
                "key" => {
                    "Signing was declined or the selected key isn’t supported by its provider."
                }
                "root" => {
                    "Choose a current, self-signed public CA certificate in PEM or DER format."
                }
                "validation" => VERIFY,
                "limit" => "This PDF exceeds the limit of 64 signatures per check.",
                _ if job == "list" => {
                    "Couldn’t access digital IDs. Check the system key store or token."
                }
                _ if job == "sign" => {
                    "The provider couldn’t sign this PDF. Check your digital ID and available space."
                }
                _ => FAILED,
            };
            return Err(message.into());
        }
        Ok(value)
    }

    pub fn verify_signatures(
        &self,
        engine: &Path,
        root: Option<&Path>,
        cancel: &AtomicBool,
    ) -> Result<Value> {
        let report = self.signature_job(engine, "verify", root, &[], cancel)?;
        let entries = report["signatures"].as_array().ok_or(FAILED)?;
        if entries.len() > 64
            || !report["restricted"].is_boolean()
            || entries.is_empty()
                && self
                    .read_only
                    .is_some_and(|s| s.starts_with("Signature present"))
        {
            return Err("This document indicates a signature or certification, but no supported signed field could be verified.".into());
        }
        Ok(report)
    }

    fn signable(&self) -> Result<()> {
        self.editable()?;
        if self.is_image() || self.repaired || self.permissions.is_some() || self.form.is_some() {
            return Err(BLOCKED.into());
        }
        Ok(())
    }

    pub fn digital_ids(&self, engine: &Path, cancel: &AtomicBool) -> Result<Choices> {
        self.signable()?;
        let data = self.signature_job(engine, "list", None, &[], cancel)?;
        let choices: Choices = serde_json::from_value(data).map_err(|_| WORKER)?;
        if choices.identities.len() > 64
            || !choices.identities.is_empty() && !hex(&choices.digest)
            || choices.identities.iter().any(|i| !hex(&i.fingerprint))
        {
            return Err(WORKER.into());
        }
        Ok(choices)
    }

    pub fn sign_copy(
        &self,
        engine: &Path,
        approval: &Approval,
        dest: &Path,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<u64> {
        self.signable()?;
        let fingerprint = &approval.identity.fingerprint;
        let request =
            serde_json::to_vec(&json!({"fingerprint":fingerprint,"digest":approval.digest}))
                .map_err(|_| FAILED)?;
        self.export(dest, cancel, |path| {
            check_destination_space(path, self.bytes)?;
            stage("Signing a separate copy");
            let result = self.signature_job(engine, "sign", Some(path), &request, cancel)?;
            if result["integrity"] != "intact"
                || result["coverage"] != "file"
                || result["policy"] != "ok"
                || result["fingerprint"].as_str() != Some(fingerprint)
                || result["format"] != "/ETSI.CAdES.detached"
            {
                return Err(VERIFY.into());
            }
            stage("Checking the signed PDF");
            self.validate(path, cancel)
        })
    }
}

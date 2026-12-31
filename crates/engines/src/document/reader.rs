//! Read the original, never a reconstructed page, for document-level information.
use super::*;
use serde_json::Value;
use std::io::{Seek, SeekFrom};

fn parse_ref(reference: &Value) -> Result<Option<(&str, String)>> {
    let Some(s) = reference.as_str() else {
        return Ok(None);
    };
    let (id, generation) = s
        .strip_suffix(" R")
        .and_then(|v| v.split_once(' '))
        .ok_or(INVALID)?;
    let id = id.parse::<u32>().map_err(|_| INVALID)?;
    let generation = generation.parse::<u16>().map_err(|_| INVALID)?;
    Ok(Some((s, format!("--json-object={id},{generation}"))))
}

fn objects(source: &SourceFile, references: &[&Value], cancel: &AtomicBool) -> Result<Vec<Value>> {
    let mut cmd = tolerant(source.engine);
    cmd.args(["--json", "--json-key=qpdf"]);
    let mut refs = Vec::with_capacity(references.len());
    let mut any = false;
    for r in references {
        if let Some((s, arg)) = parse_ref(r)? {
            cmd.arg(arg);
            refs.push(Some(s));
            any = true;
        } else {
            refs.push(None);
        }
    }
    if !any {
        return Ok(references.iter().map(|r| (*r).clone()).collect());
    }
    let raw = source.read(&mut cmd, 2 << 20, cancel, 30, INVALID)?;
    let json: Value = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    // Two keys can point to the same object, so leave it for the next one.
    Ok(references
        .iter()
        .zip(refs)
        .map(|(r, s)| match s {
            Some(s) => json["qpdf"][1][format!("obj:{s}")]["value"].clone(),
            None => (*r).clone(),
        })
        .collect())
}

fn object(source: &SourceFile, reference: &Value, cancel: &AtomicBool) -> Result<Value> {
    Ok(objects(source, &[reference], cancel)?.pop().unwrap())
}

/// The length with checksums of the start and the end, where a PDF keeps its
/// own ID and index. This recognizes a file and proves nothing about it.
pub fn fingerprint(path: &Path) -> Result<String> {
    const PART: u64 = 1 << 16;
    let read = || -> std::io::Result<String> {
        let mut file = File::open(path)?;
        let length = file.metadata()?.len();
        let mut sum = |from: u64| -> std::io::Result<u32> {
            let mut data = Vec::new();
            file.seek(SeekFrom::Start(from))?;
            (&mut file).take(PART).read_to_end(&mut data)?;
            Ok(crc32fast::hash(&data))
        };
        let (start, end) = (sum(0)?, sum(length.saturating_sub(PART))?);
        Ok(format!("{length:x}-{start:08x}{end:08x}"))
    };
    read().map_err(|_| CHANGED.into())
}

/// Opening at a chosen page or zoom changes nothing in the form.
fn harmless(action: &Value) -> bool {
    action.is_null()
        || action.is_array()
        || action.is_string()
        || (action["/S"] == "/GoTo" && action["/Next"].is_null())
}

pub(super) struct Inspection {
    pub read_only: Option<&'static str>,
    pub permissions: Option<Permissions>,
    pub form: Option<forms::Form>,
}

pub(super) fn inspect(
    source: &SourceFile,
    encrypted: bool,
    cancel: &AtomicBool,
) -> Result<Inspection> {
    let raw = source.read(
        tolerant(source.engine).args([
            "--json",
            "--json-key=encrypt",
            "--json-key=qpdf",
            "--json-object=trailer",
        ]),
        8 << 20,
        cancel,
        90,
        INVALID,
    )?;
    // Do not deserialize other qpdf encryption fields, which may contain secrets.
    #[derive(serde::Deserialize)]
    struct Report {
        encrypt: Encryption,
        qpdf: Value,
    }
    #[derive(serde::Deserialize)]
    struct Encryption {
        encrypted: bool,
        capabilities: Value,
    }
    let raw = zeroize::Zeroizing::new(raw);
    let json: Report = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    if json.encrypt.encrypted != encrypted {
        return Err(CHANGED.into());
    }
    let root = object(source, &json.qpdf[1]["trailer"]["value"]["/Root"], cancel)?;
    if !root.is_object() {
        return Err(INVALID.into());
    }
    let mut catalog_form = object(source, &root["/AcroForm"], cancel)?;
    if catalog_form.is_object() {
        let mut resolved = objects(
            source,
            &[&catalog_form["/Fields"], &catalog_form["/CO"]],
            cancel,
        )?;
        catalog_form["/CO"] = resolved.pop().unwrap();
        catalog_form["/Fields"] = resolved.pop().unwrap();
    }
    // Pages keep their fields when a tool copies them without the form. qpdf 11,
    // which Ubuntu ships, then fails to list any, so ask only about real forms.
    let form = &if catalog_form["/Fields"].is_null() {
        Value::Null
    } else {
        let raw = source.read(
            tolerant(source.engine).args(["--json", "--json-key=acroform"]),
            8 << 20,
            cancel,
            90,
            INVALID,
        )?;
        let mut json: Value = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
        json["acroform"].take()
    };
    // Editing tools often leave an empty form behind in an ordinary PDF.
    let vacant = catalog_form["/XFA"].is_null()
        && form["fields"].as_array().is_none_or(Vec::is_empty)
        && (catalog_form["/Fields"].is_null()
            || catalog_form["/Fields"]
                .as_array()
                .is_some_and(Vec::is_empty));
    let signed = form["fields"].as_array().is_some_and(|fields| {
        fields
            .iter()
            .any(|f| f["fieldtype"] == "/Sig" && !f["value"].is_null())
    });
    let mut fields = None;
    let reason = if signed || !root["/Perms"].is_null() {
        Some("Signature present · not verified")
    } else if !vacant {
        Some(if encrypted {
            "Protected form · filling is unavailable"
        } else if !catalog_form["/XFA"].is_null() {
            // The file keeps a second copy of the answers in XML. Filling only
            // the ordinary fields would leave the two disagreeing.
            "XFA form · fill it in Adobe Acrobat"
        } else {
            let mut resolved = objects(source, &[&root["/Names"], &root["/OpenAction"]], cancel)?;
            let open_action = resolved.pop().unwrap();
            let names = resolved.pop().unwrap();
            if !names["/JavaScript"].is_null() || !root["/AA"].is_null() || !harmless(&open_action)
            {
                forms::ACTIVE
            } else {
                match forms::Form::inspect(source, form, &catalog_form, cancel) {
                    Ok(data) => {
                        let partial = data.partial;
                        fields = Some(data);
                        if partial {
                            forms::PARTIAL
                        } else {
                            "Interactive form · use Save fillable copy"
                        }
                    }
                    Err(reason) => reason,
                }
            }
        })
    } else {
        None
    };
    if !encrypted {
        return Ok(Inspection {
            read_only: reason,
            permissions: None,
            form: fields,
        });
    }
    let caps = json.encrypt.capabilities;
    let permissions = Permissions {
        copy: caps["extract"] == true,
        // Print rendering is capped at 144 dpi, including low resolution grants.
        print: caps["printlow"] == true,
        lockable: source.password.is_some(),
    };
    let label = if permissions.lockable {
        "Password protected"
    } else {
        "Restricted PDF"
    };
    Ok(Inspection {
        read_only: reason.or(Some(label)),
        permissions: Some(permissions),
        form: None,
    })
}

impl Document {
    pub fn editable(&self) -> Result<()> {
        if let Some(reason) = self.read_only {
            return Err(format!("Read only. {reason}."));
        }
        Ok(())
    }

    /// Tells files apart by their contents, wherever they are.
    pub fn fingerprint(&self) -> Result<String> {
        self.unchanged()?;
        let print = fingerprint(&self.path)?;
        self.unchanged()?;
        Ok(print)
    }

    /// Where people keep this file. The sample and pages made from images have
    /// no place of their own.
    pub fn location(&self) -> Option<&Path> {
        (self._workspace.is_none() && self.image.is_none()).then_some(&self.path)
    }

    pub fn read_range(&self, offset: u64, length: u32) -> Result<Vec<u8>> {
        if self.permissions.is_some() {
            return Err("Use protected page previews.".into());
        }
        if !(1..=1_048_576).contains(&length)
            || offset
                .checked_add(length.into())
                .is_none_or(|end| end > self.bytes)
        {
            return Err("Invalid PDF byte range.".into());
        }
        self.unchanged()?;
        let mut data = vec![0; length as usize];
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileExt;
            let file = match self.file_handle.get() {
                Some(file) => file,
                None => {
                    let opened = File::open(&self.path).map_err(|_| CHANGED)?;
                    self.file_handle.get_or_init(|| opened)
                }
            };
            file.read_exact_at(&mut data, offset).map_err(|_| CHANGED)?;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileExt;
            let file = match self.file_handle.get() {
                Some(file) => file,
                None => {
                    let opened = File::open(&self.path).map_err(|_| CHANGED)?;
                    self.file_handle.get_or_init(|| opened)
                }
            };
            let mut filled = 0;
            while filled < data.len() {
                let n = file
                    .seek_read(&mut data[filled..], offset + filled as u64)
                    .map_err(|_| CHANGED)?;
                if n == 0 {
                    return Err(CHANGED.into());
                }
                filled += n;
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let mut file = File::open(&self.path).map_err(|_| CHANGED)?;
            file.seek(SeekFrom::Start(offset))
                .and_then(|_| file.read_exact(&mut data))
                .map_err(|_| CHANGED)?;
        }
        self.unchanged()?;
        Ok(data)
    }

    pub fn outline(&self) -> Result<Value> {
        self.unchanged()?;
        let data = self.source().read(
            self.qpdf().args(["--json", "--json-key=outlines"]),
            4 << 20,
            &AtomicBool::new(false),
            30,
            "Couldn’t load the outline.",
        )?;
        let mut meta: Value = serde_json::from_slice(&data).map_err(|_| INVALID)?;
        self.unchanged()?;
        Ok(meta["outlines"].take())
    }
}

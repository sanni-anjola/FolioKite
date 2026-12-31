//! Page references stay small. Only qpdf touches full source PDFs.
use super::*;
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub type Inputs = HashMap<u64, Arc<Document>>;

#[derive(Clone, Copy, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Page {
    pub id: u64,
    pub page: u32,
    pub turns: u8,
}

pub fn validate(inputs: &Inputs, pages: &[Page]) -> Result<()> {
    if pages.is_empty() || pages.len() > u32::MAX as usize {
        return Err("Select at least one page.".into());
    }
    let mut checked = HashSet::new();
    for p in pages {
        let d = inputs.get(&p.id).ok_or("This file is no longer open.")?;
        if p.page == 0 || p.page > d.pages || p.turns > 3 {
            return Err("Page number or rotation is out of range.".into());
        }
        if checked.insert(p.id) {
            d.editable()?;
            d.unchanged()?
        }
    }
    Ok(())
}

fn assemble_into(inputs: &Inputs, pages: &[Page], path: &Path, cancel: &AtomicBool) -> Result<()> {
    let first = &inputs[&pages[0].id];
    let mut args = workspace::file().map_err(|_| WRITE_ERROR)?;
    let mut plan = Rotation::default();
    for (i, p) in pages.iter().enumerate() {
        if p.turns != 0 {
            plan.overrides.insert(i as u32 + 1, p.turns);
        }
    }
    let mut cmd = first.qpdf();
    // Place rotations after page selection, indexed by final position.
    // Each run from one source becomes a single range argument. Absolute
    // paths and ranges go into an argument file to avoid command limits.
    for group in pages.chunk_by(|a, b| a.id == b.id) {
        let path = inputs[&group[0].id]
            .path
            .to_str()
            .filter(|s| !s.contains(['\n', '\r']))
            .ok_or("Rename this file before combining it.")?;
        writeln!(args, "{path}").map_err(|_| WRITE_ERROR)?;
        let mut start = 0;
        while start < group.len() {
            let mut end = start;
            while end + 1 < group.len()
                && group[end].page.checked_add(1) == Some(group[end + 1].page)
            {
                end += 1
            }
            if start > 0 {
                write!(args, ",").map_err(|_| WRITE_ERROR)?;
            }
            write!(args, "{}", group[start].page).map_err(|_| WRITE_ERROR)?;
            if end != start {
                write!(args, "-{}", group[end].page).map_err(|_| WRITE_ERROR)?;
            }
            start = end + 1;
        }
        writeln!(args).map_err(|_| WRITE_ERROR)?;
    }
    writeln!(args, "--").map_err(|_| WRITE_ERROR)?;
    for rotate in plan.arguments(pages.len() as u32)? {
        writeln!(args, "{rotate}").map_err(|_| WRITE_ERROR)?;
    }
    let mut arg = OsStr::new("@").to_os_string();
    arg.push(args.path());
    run(
        cmd.args(["--decode-level=none", "--empty", "--pages"])
            .arg(arg)
            .arg(path),
        1024,
        cancel,
        3600,
        WRITE_ERROR,
    )?;
    first.validate_pages(path, pages.len() as u32, cancel)?;
    validate(inputs, pages)
}

pub fn assemble(inputs: &Inputs, pages: &[Page], dest: &Path, cancel: &AtomicBool) -> Result<u64> {
    validate(inputs, pages)?;
    let first = &inputs[&pages[0].id];
    first.export(dest, cancel, |path| {
        assemble_into(inputs, pages, path, cancel)
    })
}

/// Only the native folder picker determines the destination. File names never
/// come from IPC. Preflight every name before creating the first output.
pub struct Batch {
    dpi: u16,
    paths: Vec<PathBuf>,
    done: usize,
    extension: &'static str,
}

impl Batch {
    pub fn new(
        folder: &Path,
        source: &Document,
        count: usize,
        extension: &'static str,
    ) -> Result<Self> {
        if count == 0
            || count > 100_000
            || !matches!(extension, "pdf" | "jpg" | "png")
            || !folder.is_dir()
        {
            return Err("Choose a folder and between 1 and 100,000 outputs.".into());
        }
        let base = Path::new(&source.name)
            .file_stem()
            .and_then(OsStr::to_str)
            .unwrap_or("FolioKite");
        let label = if extension == "pdf" { "part" } else { "page" };
        let width = count.to_string().len().max(4);
        let mut paths = Vec::with_capacity(count);
        for n in 1..=count {
            let name = format!("{base}-{label}-{n:0width$}.{extension}");
            let path = folder.join(&name);
            if path.symlink_metadata().is_ok() {
                return Err(format!(
                    "{name} already exists. Choose another folder. No files were written."
                ));
            }
            paths.push(path);
        }
        Ok(Self {
            paths,
            dpi: 300,
            done: 0,
            extension,
        })
    }
    pub fn with_dpi(mut self, dpi: u16) -> Result<Self> {
        if !(72..=600).contains(&dpi) {
            return Err("Use a resolution from 72 to 600 dpi.".into());
        }
        self.dpi = dpi;
        Ok(self)
    }
    pub fn status(&self) -> String {
        let name = |i: usize| self.paths[i].file_name().unwrap().to_string_lossy();
        match self.done {
            0 => "No files were saved.".into(),
            1 => format!("Saved {}.", name(0)),
            n => format!("Saved {n} files, {} through {}.", name(0), name(n - 1)),
        }
    }
    pub fn image(&mut self, bytes: &[u8], cancel: &AtomicBool) -> Result<()> {
        use image::{ImageFormat, ImageReader};
        let path = self.paths.get(self.done).ok_or(WRITE_ERROR)?;
        let format = match self.extension {
            "jpg" => ImageFormat::Jpeg,
            "png" => ImageFormat::Png,
            _ => return Err(WRITE_ERROR.into()),
        };
        if bytes.len() > 100 << 20 || image::guess_format(bytes).ok() != Some(format) {
            return Err("Invalid image output.".into());
        }
        let (w, h) = ImageReader::with_format(std::io::Cursor::new(bytes), format)
            .into_dimensions()
            .map_err(|_| WRITE_ERROR)?;
        if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 24_000_000 {
            return Err("Lower the image resolution and try again.".into());
        }
        commit(path, cancel, |temp| {
            density::write(temp, bytes, self.extension, self.dpi)
        })?;
        self.done += 1;
        Ok(())
    }
}

pub fn split(
    inputs: &Inputs,
    groups: &[Vec<Page>],
    folder: &Path,
    cancel: &AtomicBool,
    stage: impl Fn(String),
) -> Result<String> {
    for group in groups {
        validate(inputs, group)?;
    }
    let first = groups.first().ok_or("Select pages to split.")?[0];
    let mut batch = Batch::new(folder, &inputs[&first.id], groups.len(), "pdf")?;
    if groups.len() == 1 {
        stage("Saving PDF 1 of 1".into());
        if let Err(e) = assemble(inputs, &groups[0], &batch.paths[0], cancel) {
            return Err(format!("{e} {}", batch.status()));
        }
        batch.done += 1;
        return Ok(batch.status());
    }
    let workers = (thread::available_parallelism().map_or(2, usize::from) / 2)
        .clamp(1, 4)
        .min(groups.len());
    // Stage bounded waves in parallel and publish in order so progress,
    // cancellation, and partial-save reporting stay deterministic.
    for (wave_index, wave) in groups.chunks(workers).enumerate() {
        let base = wave_index * workers;
        stage(format!("Saving PDF {} of {}", base + 1, groups.len()));
        if cancel.load(Ordering::Relaxed) {
            return Err(format!("Cancelled {}", batch.status()));
        }
        let stop = AtomicBool::new(false);
        let staged: Vec<Result<tempfile::NamedTempFile>> = thread::scope(|scope| {
            let jobs: Vec<_> = wave
                .iter()
                .enumerate()
                .map(|(offset, pages)| {
                    let dest = &batch.paths[base + offset];
                    let stop = &stop;
                    scope.spawn(move || {
                        if cancel.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed) {
                            return Err("Cancelled".into());
                        }
                        let res = stage_temp(dest, cancel, |path| {
                            assemble_into(inputs, pages, path, cancel)
                        });
                        if res.is_err() {
                            stop.store(true, Ordering::Relaxed);
                        }
                        res
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|j| j.join().unwrap_or_else(|_| Err(WRITE_ERROR.into())))
                .collect()
        });
        for (offset, item) in staged.into_iter().enumerate() {
            let idx = base + offset;
            if offset > 0 {
                stage(format!("Saving PDF {} of {}", idx + 1, groups.len()));
            }
            let result = item.and_then(|temp| publish_temp(temp, &batch.paths[idx], cancel));
            if let Err(e) = result {
                return Err(format!("{e} {}", batch.status()));
            }
            batch.done += 1;
        }
    }
    Ok(batch.status())
}

fn images_within_limit(meta: &serde_json::Value) -> bool {
    let Some(objects) = meta["qpdf"][1].as_object() else {
        return false;
    };
    for obj in objects.values() {
        let dict = &obj["stream"]["dict"];
        if dict["/Subtype"] == "/Image" {
            let get = |key: &str| {
                let v = &dict[key];
                match v.as_str() {
                    Some(r) => meta["qpdf"][1][format!("obj:{r}")]["value"].as_u64(),
                    None => v.as_u64(),
                }
            };
            let Some(w) = get("/Width") else {
                return false;
            };
            let Some(h) = get("/Height") else {
                return false;
            };
            if w.saturating_mul(h) > 40_000_000 {
                return false;
            }
        }
    }
    true
}

impl Document {
    // PDF.js can silently skip over-limit images. Refuse the page instead.
    pub fn for_render(&self, n: u32, cancel: &AtomicBool) -> Result<Vec<u8>> {
        self.editable()?;
        let fragment = self.preview(n, cancel)?;
        // One look at a whole document saves a look at every page. When its
        // structure is too large for that, check the pages one by one.
        let safe = match self.render_images_safe.get() {
            Some(safe) => *safe,
            None if self.pages > 1 => {
                let read = self.metadata_within(optimize::SMALL, cancel);
                if cancel.load(Ordering::Relaxed) {
                    return Err("Cancelled".into());
                }
                let safe = read.is_ok_and(|meta| images_within_limit(&meta));
                *self.render_images_safe.get_or_init(|| safe)
            }
            None => false,
        };
        if safe {
            return Ok(fragment);
        }
        let mut file = workspace::file().map_err(|_| WRITE_ERROR)?;
        file.write_all(&fragment).map_err(|_| WRITE_ERROR)?;
        let msg = "This page is too complex to export safely.";
        let json = run(
            self.qpdf()
                .args(["--json", "--json-key=qpdf"])
                .arg(file.path()),
            8 << 20,
            cancel,
            90,
            msg,
        )?;
        let meta: serde_json::Value = serde_json::from_slice(&json).map_err(|_| msg)?;
        if !images_within_limit(&meta) {
            return Err(msg.into());
        }
        Ok(fragment)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two empty pages, and a string of this length that nothing uses.
    fn pdf(padding: usize) -> Vec<u8> {
        let mut data = b"%PDF-1.7\n".to_vec();
        let mut table = String::from("xref\n0 6\n0000000000 65535 f \n");
        for (i, body) in [
            "<< /Type /Catalog /Pages 2 0 R /Unused 5 0 R >>".into(),
            "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>".into(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>".into(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>".into(),
            format!("({})", "a".repeat(padding)),
        ]
        .iter()
        .enumerate()
        {
            table += &format!("{:010} 00000 n \n", data.len());
            data.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", i + 1).as_bytes());
        }
        let start = data.len();
        table += &format!("trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n{start}\n%%EOF\n");
        data.extend_from_slice(table.as_bytes());
        data
    }

    #[test]
    fn a_huge_structure_is_not_kept_in_memory() {
        let cancel = AtomicBool::new(false);
        let engine: PathBuf = std::env::var_os("QPDF")
            .unwrap_or_else(|| "qpdf".into())
            .into();
        for (padding, small) in [(10, true), (optimize::SMALL as usize, false)] {
            let doc = Document::sample(engine.clone(), &pdf(padding), &cancel).unwrap();
            for page in 1..=2 {
                assert!(!doc.for_render(page, &cancel).unwrap().is_empty());
                assert_eq!(doc.render_images_safe.get(), Some(&small));
            }
            // Tools can still read it, but only a small one stays.
            assert_eq!(
                doc.metadata(&cancel).unwrap()["pages"][1]["pageposfrom1"],
                2
            );
            assert_eq!(doc.metadata_cache.lock().unwrap().is_some(), small);
        }
    }
}

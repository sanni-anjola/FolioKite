//! M0 engine probes. Use only with generated fixtures and fresh output paths.
use foliokite_core::Profile;
use std::{io, path::Path, process::Command};

pub fn compress(profile: Profile, source: &Path, output: &Path) -> Command {
    match profile {
        Profile::Lossless | Profile::Detail => {
            let mut cmd = Command::new("qpdf");
            cmd.args(["--object-streams=generate", "--compress-streams=y"]);
            if profile == Profile::Detail {
                cmd.args(["--optimize-images", "--jpeg-quality=82"]);
            }
            cmd.arg(source).arg(output);
            cmd
        }
        Profile::Balanced | Profile::Compact => {
            let dpi = if profile == Profile::Balanced {
                150
            } else {
                100
            };
            let mut cmd = Command::new("gs");
            cmd.args([
                "-q",
                "-dSAFER",
                "-dBATCH",
                "-dNOPAUSE",
                "-sDEVICE=pdfwrite",
                "-dAutoRotatePages=/None",
                "-dPassThroughJPEGImages=false",
            ]);
            for kind in ["Color", "Gray"] {
                cmd.args([
                    format!("-dDownsample{kind}Images=true"),
                    format!("-d{kind}ImageDownsampleType=/Bicubic"),
                    format!("-d{kind}ImageResolution={dpi}"),
                    format!("-d{kind}ImageDownsampleThreshold=1.1"),
                    format!("-dAutoFilter{kind}Images=false"),
                    format!("-d{kind}ImageFilter=/DCTEncode"),
                ]);
            }
            cmd.arg("-o").arg(output).arg("-f").arg(source);
            cmd
        }
    }
}

fn run(cmd: &mut Command) -> io::Result<()> {
    let status = cmd.status()?;
    if !status.success() {
        return Err(io::Error::other(format!(
            "{:?} failed: {status}",
            cmd.get_program()
        )));
    }
    Ok(())
}

/// Test English text overlays on upright, image-only Letter pages. Keep one
/// raster in scratch at a time and leave the underlying image streams intact.
pub fn searchable_scan(source: &Path, output: &Path, pages: u32, balanced: bool) -> io::Result<()> {
    let scratch = tempfile::tempdir_in(output.parent().unwrap_or(Path::new(".")))?;
    let raster = scratch.path().join("page");
    let mut assemble = Command::new("qpdf");
    assemble.args(["--empty", "--pages"]);
    for n in 1..=pages {
        let page = n.to_string();
        let layer = scratch.path().join(&page);
        run(Command::new("pdftoppm")
            .args([
                "-gray",
                "-r",
                "240",
                "-singlefile",
                "-f",
                &page,
                "-l",
                &page,
            ])
            .arg(source)
            .arg(&raster))?;
        run(Command::new("tesseract")
            .arg(raster.with_extension("pgm"))
            .arg(&layer)
            .args(["-l", "eng", "--dpi", "240", "-c", "textonly_pdf=1", "pdf"]))?;
        assemble.arg(layer.with_extension("pdf"));
    }
    let overlay = scratch.path().join("overlay.pdf");
    run(assemble.arg("--").arg(&overlay))?;
    // Recognize on original pixels, even if the user requests a smaller PDF.
    let reduced = scratch.path().join("compressed.pdf");
    let base = if balanced {
        run(&mut compress(Profile::Balanced, source, &reduced))?;
        reduced.as_path()
    } else {
        source
    };
    run(Command::new("qpdf")
        .arg(base)
        .arg("--overlay")
        .arg(overlay)
        .arg("--")
        .arg(output))
}

/// Quick feasibility probe for image-only documents with uniform page content.
/// Extrapolate from first, middle and last pages without loading the PDF in Rust.
pub fn forecast_scan(source: &Path) -> io::Result<Vec<(Profile, u64)>> {
    let info = Command::new("qpdf")
        .arg("--show-npages")
        .arg(source)
        .output()?;
    let pages: u32 = String::from_utf8_lossy(&info.stdout)
        .trim()
        .parse()
        .map_err(|_| io::Error::other("invalid page count"))?;
    if !info.status.success() || pages < 3 {
        return Err(io::Error::other("sample needs three or more pages"));
    }
    let selection = format!("1,{},{}", pages / 2 + 1, pages);
    let dir = tempfile::tempdir()?;
    let sample = dir.path().join("sample.pdf");
    run(Command::new("qpdf")
        .args(["--empty", "--pages"])
        .arg(source)
        .arg(selection)
        .arg("--")
        .arg(&sample))?;
    let mut estimates = vec![];
    for profile in [Profile::Detail, Profile::Balanced, Profile::Compact] {
        let trial = dir.path().join("trial.pdf");
        run(&mut compress(profile, &sample, &trial))?;
        let estimate = foliokite_core::estimate_scan(
            source.metadata()?.len(),
            sample.metadata()?.len(),
            trial.metadata()?.len(),
        )
        .ok_or_else(|| io::Error::other("invalid sample"))?;
        estimates.push((profile, estimate));
    }
    Ok(estimates)
}

pub mod document;

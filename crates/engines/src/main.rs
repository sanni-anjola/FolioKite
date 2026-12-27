//! Development harness only. All paths are fixed to the synthetic fixture area.
use foliokite_core::{Candidate, Profile, suggest};
use foliokite_engines::{compress, searchable_scan};
use std::{env, error::Error, io, path::Path};

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let operation = args.next().ok_or("missing operation")?;
    if operation == "suggest" {
        let original = args.next().ok_or("missing original size")?.parse()?;
        let limit = args.next().map(|s| s.parse()).transpose()?;
        let results: Vec<Candidate> = serde_json::from_reader(io::stdin().lock())?;
        println!(
            "{}",
            serde_json::to_string(&suggest(original, &results, limit))?
        );
        return Ok(());
    }
    let name = args.next().ok_or("missing fixture")?;
    if !matches!(name.as_str(), "text" | "scan" | "jpeg" | "large") {
        return Err("unsupported fixture".into());
    }
    let dir = Path::new("tmp/pdfs/m0");
    let source = dir.join(format!("{name}.pdf"));
    if operation == "forecast" && name != "text" {
        let estimates = foliokite_engines::forecast_scan(&source)?;
        println!("{}", serde_json::to_string(&estimates)?);
    } else if matches!(operation.as_str(), "ocr" | "searchable") {
        if name != "scan" {
            return Err("OCR probe requires the three-page scan fixture".into());
        }
        searchable_scan(
            &source,
            &dir.join(format!("scan-{operation}.pdf")),
            3,
            operation == "searchable",
        )?;
    } else {
        let profile: Profile = serde_json::from_value(operation.clone().into())?;
        let output = dir.join(format!("{name}-{operation}.pdf"));
        let mut cmd = compress(profile, &source, &output);
        // Replace the harness on Unix so wait4 measures the converter directly.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            return Err(cmd.exec().into());
        }
        #[cfg(not(unix))]
        if !cmd.status()?.success() {
            return Err("compression failed".into());
        }
    }
    Ok(())
}

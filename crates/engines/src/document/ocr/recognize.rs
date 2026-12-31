use super::*;
use image::{GrayImage, imageops};
use serde::Deserialize;

#[derive(Debug, Serialize, Deserialize)]
pub struct Word {
    pub text: String,
    pub confidence: u8,
    pub line: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Default)]
pub(super) struct Reading {
    pub words: Vec<Word>,
    // Clockwise turns between the displayed page and recognition raster.
    pub extra: u8,
}

/// Words below this confidence are marked in the transcript.
const DOUBTFUL: u8 = 80;
/// Share of doubtful text that makes a page look hard to read. Clean test scans
/// stayed below 0.10. Most badly damaged ones rose above 0.13, but a few with
/// many errors did not, and confidence rarely points out a single misread word.
/// Use this to order pages, never to tell people that a page is correct.
pub(super) const UNCLEAR: f64 = 0.12;

impl Reading {
    /// Share of letters and digits that belong to doubtful words.
    pub fn doubt(&self) -> f64 {
        let size = |w: &Word| {
            w.text
                .chars()
                .filter(|c| c.is_alphanumeric())
                .count()
                .max(1)
        };
        let total: usize = self.words.iter().map(size).sum();
        let doubtful: usize = self
            .words
            .iter()
            .filter(|w| w.confidence < DOUBTFUL)
            .map(size)
            .sum();
        doubtful as f64 / total.max(1) as f64
    }
    fn quality(&self) -> f64 {
        if self.words.is_empty() {
            return 0.;
        }
        let chars: usize = self.words.iter().map(|w| w.text.chars().count()).sum();
        let weighted: usize = self
            .words
            .iter()
            .map(|w| w.confidence as usize * w.text.chars().count())
            .sum();
        weighted as f64 / chars as f64
    }
    fn vertical(&self) -> bool {
        let long: Vec<_> = self
            .words
            .iter()
            .filter(|w| w.text.chars().count() >= 3)
            .collect();
        !long.is_empty()
            && long.iter().filter(|w| w.height > w.width * 1.35).count() * 2 > long.len()
    }
    pub fn map_to_display(&mut self) {
        for w in &mut self.words {
            for _ in 0..self.extra {
                (w.x, w.y, w.width, w.height) = (w.y, 1. - w.x - w.width, w.height, w.width);
            }
        }
    }
}

fn parse(tsv: &[u8], w: u32, h: u32, extra: u8) -> Result<Reading> {
    let s = std::str::from_utf8(tsv).map_err(|_| OCR_ERROR)?;
    if !s.starts_with("level\tpage_num") {
        return Err(OCR_ERROR.into());
    }
    let mut reading = Reading {
        extra,
        ..Default::default()
    };
    let mut line = 0;
    for row in s.lines().skip(1) {
        if row.starts_with("4\t") {
            line += 1;
        }
        if !row.starts_with("5\t") {
            continue;
        }
        let fields: Vec<_> = row.splitn(12, '\t').collect();
        if fields.len() != 12 {
            return Err(OCR_ERROR.into());
        }
        let text = fields[11].trim();
        if text.is_empty() {
            continue;
        }
        let num = |n: usize| fields[n].parse::<u32>().map_err(|_| OCR_ERROR);
        let (x, y, width, height) = (num(6)?, num(7)?, num(8)?, num(9)?);
        if width == 0 || height == 0 || x.saturating_add(width) > w || y.saturating_add(height) > h
        {
            continue;
        }
        let confidence = fields[10]
            .parse::<f32>()
            .map_err(|_| OCR_ERROR)?
            .round()
            .clamp(0., 100.) as u8;
        reading.words.push(Word {
            text: text.into(),
            confidence,
            line,
            x: x as f64 / w as f64,
            y: y as f64 / h as f64,
            width: width as f64 / w as f64,
            height: height as f64 / h as f64,
        });
    }
    Ok(reading)
}

use std::sync::atomic::AtomicU64;

static ATTEMPT_ID: AtomicU64 = AtomicU64::new(1);

impl Recognizer {
    fn attempt(
        &self,
        gray: &GrayImage,
        dpi: u32,
        extra: u8,
        psm: &str,
        cancel: &AtomicBool,
    ) -> Result<Reading> {
        check(cancel)?;
        let (w, h) = gray.dimensions();
        let id = ATTEMPT_ID.fetch_add(1, Ordering::Relaxed);
        let path = self.scratch_dir.join(format!("page-{id}.pgm"));
        let mut file = File::create(&path).map_err(|_| WRITE_ERROR)?;
        write!(file, "P5\n{w} {h}\n255\n")
            .and_then(|_| file.write_all(gray.as_raw()))
            .map_err(|_| WRITE_ERROR)?;
        drop(file);
        let data = run(
            Command::new(&self.engine.binary)
                .env("OMP_THREAD_LIMIT", "1")
                .arg(&path)
                .arg("stdout")
                .arg("--tessdata-dir")
                .arg(&self.engine.data)
                .args([
                    "-l",
                    "eng",
                    "--oem",
                    "1",
                    "--dpi",
                    &dpi.clamp(70, 600).to_string(),
                    "--psm",
                    psm,
                    "-c",
                    "tessedit_create_tsv=1",
                ]),
            4 << 20,
            cancel,
            180,
            OCR_ERROR,
        );
        let _ = fs::remove_file(&path);
        parse(&data?, w, h, extra)
    }
    pub(super) fn read(
        &self,
        mut gray: GrayImage,
        dpi: u32,
        cancel: &AtomicBool,
    ) -> Result<Reading> {
        check(cancel)?;
        let mut histogram = [0usize; 256];
        for &v in gray.as_raw() {
            histogram[v as usize] += 1;
        }
        let quantile = |mut n: usize| {
            for (i, &count) in histogram.iter().enumerate() {
                if n < count {
                    return i as i32;
                }
                n -= count;
            }
            255
        };
        let len = gray.as_raw().len();
        let lo = quantile(len / 1000);
        let hi = quantile(len - 1 - len / 1000);
        // Only adjust the disposable recognition raster. Avoid amplifying
        // small variations in the background of an almost blank page.
        if (12..150).contains(&(hi - lo)) {
            for v in gray.as_mut() {
                *v = ((i32::from(*v) - lo) * 255 / (hi - lo)).clamp(0, 255) as u8;
            }
        }
        // On predominantly white paper with very little mid-tone detail,
        // binarize a temporary copy. This suppresses JPEG speckle and keeps
        // thin strokes. Leave photos, shaded and uneven scans grayscale.
        let paper = histogram[225..].iter().sum::<usize>();
        let midtones = histogram[110..225].iter().sum::<usize>();
        let mut best = if lo < 90 && paper > len * 85 / 100 && midtones < len / 50 {
            let pixels: Vec<u8> = gray
                .as_raw()
                .iter()
                .map(|&v| if v > 170 { 255 } else { 0 })
                .collect();
            let binary = GrayImage::from_raw(gray.width(), gray.height(), pixels).unwrap();
            let reading = self.attempt(&binary, dpi, 0, "3", cancel)?;
            if reading.quality() >= 85. && !reading.vertical() {
                reading
            } else {
                let plain = self.attempt(&gray, dpi, 0, "3", cancel)?;
                if plain.quality() >= reading.quality() {
                    plain
                } else {
                    reading
                }
            }
        } else {
            self.attempt(&gray, dpi, 0, "3", cancel)?
        };
        // Tesseract can recognize a sideways column yet give it horizontal
        // text metrics. Rerun upright so the text matrix follows the scan.
        if best.vertical() {
            let (cw, ccw) = thread::scope(|scope| {
                let a =
                    scope.spawn(|| self.attempt(&imageops::rotate90(&gray), dpi, 1, "3", cancel));
                let b =
                    scope.spawn(|| self.attempt(&imageops::rotate270(&gray), dpi, 3, "3", cancel));
                (
                    a.join().unwrap_or_else(|_| Err(OCR_ERROR.into())),
                    b.join().unwrap_or_else(|_| Err(OCR_ERROR.into())),
                )
            });
            let (cw, ccw) = (cw?, ccw?);
            let better = if cw.quality() >= ccw.quality() {
                cw
            } else {
                ccw
            };
            if !better.words.is_empty() {
                best = better
            }
        } else if best.quality() < 75. && hi - lo >= 12 {
            let alternative = self.attempt(&gray, dpi, 0, "11", cancel)?;
            if alternative.quality() > best.quality() + 3.
                && alternative.words.len() * 2 >= best.words.len()
            {
                best = alternative;
            }
            if best.quality() < 65. {
                let upright = self.attempt(&imageops::rotate180(&gray), dpi, 2, "3", cancel)?;
                if upright.quality() > best.quality() + 8.
                    && upright.words.len() * 2 >= best.words.len()
                {
                    best = upright
                }
            }
        }
        Ok(best)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_few_doubtful_words_do_not_make_a_page_unclear() {
        let page = |doubtful: usize| Reading {
            words: (0..100)
                .map(|i| Word {
                    text: "word".into(),
                    confidence: if i < doubtful { 79 } else { 80 },
                    line: 1,
                    x: 0.,
                    y: 0.,
                    width: 0.1,
                    height: 0.1,
                })
                .collect(),
            extra: 0,
        };
        assert_eq!(page(0).doubt(), 0.);
        assert!(page(9).doubt() > 0. && page(9).doubt() < UNCLEAR);
        assert!(page(13).doubt() >= UNCLEAR);
        assert_eq!(Reading::default().doubt(), 0.);
    }
    #[test]
    fn bounded_boxes_and_display_rotation() {
        let tsv=b"level\tpage_num\n4\t1\n5\t1\t1\t1\t1\t1\t20\t50\t30\t20\t0.0\tNote\n5\t1\t1\t1\t1\t2\t90\t50\t30\t20\t91.0\tOutside";
        let mut reading = parse(tsv, 100, 200, 1).unwrap();
        assert_eq!(reading.words.len(), 1);
        reading.map_to_display();
        let word = &reading.words[0];
        assert_eq!(word.text, "Note");
        assert_eq!((word.line, word.confidence), (1, 0));
        assert_eq!(
            (word.x, word.y, word.width, word.height),
            (0.25, 0.5, 0.1, 0.3)
        );
        assert_eq!(reading.doubt(), 1.);
        assert!(parse(b"bad data", 100, 200, 0).is_err());
        assert!(parse(b"level\tpage_num\n5\t1", 100, 200, 0).is_err());
    }
}

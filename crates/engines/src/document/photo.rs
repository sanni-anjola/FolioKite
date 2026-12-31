//! Produce a single-page PDF per input. The organizer previews and saves these
//! same pages. Image fit affects the placement matrix, never the sample grid.
use super::*;
use flate2::{Compression, write::ZlibEncoder};
use image::{
    ImageDecoder, ImageFormat,
    codecs::{jpeg::JpegDecoder, png::PngDecoder},
    metadata::Orientation,
};
use pdf_writer::{Content, Filter, Finish, Name, Pdf, Rect, Ref};
use serde::Deserialize;
use std::io::Cursor;

const BAD: &str = "Choose a readable, static PNG or an RGB or grayscale JPEG.";
const LARGE: &str =
    "This image exceeds the safe per-image limit. Try an image under 40 MP and 64 MiB.";
#[derive(Clone, Copy, Debug, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Paper {
    #[default]
    Original,
    A4,
    Letter,
}
#[derive(Clone, Copy, Debug, Deserialize, Default)]
pub struct Layout {
    pub paper: Paper,
    pub margin: f32,
}

fn cancelled(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        Err("Cancelled".into())
    } else {
        Ok(())
    }
}

struct Pixels {
    data: Vec<u8>,
    alpha: Option<Vec<u8>>,
    icc: Option<Vec<u8>>,
    gray: bool,
    bits: i32,
    jpeg: bool,
    width: u32,
    height: u32,
    orientation: Orientation,
}

// Check the actual SOF components. JPEG decoders can silently present CMYK
// images as RGB, which would give a pass-through DCT stream the wrong space.
fn jpeg_channels(mut bytes: &[u8]) -> Option<u8> {
    while bytes.first() == Some(&0xff) {
        bytes = &bytes[1..];
        let marker = *bytes.first()?;
        if marker == 0xff {
            continue;
        }
        bytes = &bytes[1..];
        if marker == 0xd8 {
            continue;
        }
        if (0xc0..=0xc2).contains(&marker) && bytes.get(2) == Some(&8) {
            return bytes.get(7).copied();
        }
        if marker == 0xda {
            return None;
        }
        let len = u16::from_be_bytes(bytes.get(..2)?.try_into().ok()?) as usize;
        if len < 2 {
            return None;
        }
        bytes = bytes.get(len..)?;
    }
    None
}

fn read(bytes: Vec<u8>, cancel: &AtomicBool) -> Result<Pixels> {
    let jpeg = match image::guess_format(&bytes) {
        Ok(ImageFormat::Jpeg) => true,
        Ok(ImageFormat::Png) => false,
        _ => return Err(BAD.into()),
    };
    let mut dec: Box<dyn ImageDecoder + '_> = if jpeg {
        if !matches!(jpeg_channels(&bytes), Some(1 | 3)) {
            return Err(BAD.into());
        }
        Box::new(JpegDecoder::new(Cursor::new(&bytes)).map_err(|_| BAD)?)
    } else {
        let d = PngDecoder::new(Cursor::new(&bytes)).map_err(|_| BAD)?;
        if d.is_apng().map_err(|_| BAD)? {
            return Err(BAD.into());
        }
        Box::new(d)
    };
    let (width, height) = dec.dimensions();
    let color = dec.color_type();
    let gray = !color.has_color();
    let bits = i32::from(color.bits_per_pixel()) / i32::from(color.channel_count());
    if width.min(height) == 0
        || width.max(height) > 32000
        || u64::from(width) * u64::from(height) > 40_000_000
        || dec.total_bytes() > 120_000_000
        || !matches!(bits, 8 | 16)
    {
        return Err(LARGE.into());
    }
    let orientation = dec.orientation().map_err(|_| BAD)?;
    let icc = dec.icc_profile().map_err(|_| BAD)?;
    cancelled(cancel)?;
    let mut raw = vec![0; dec.total_bytes() as usize];
    dec.read_image_boxed(&mut raw).map_err(|_| BAD)?;
    cancelled(cancel)?;
    let (data, alpha) = if jpeg {
        drop(raw);
        (bytes, None)
    } else {
        // PDF image samples are big-endian. Keep 16-bit samples at 16 bits.
        if bits == 16 && cfg!(target_endian = "little") {
            for s in raw.as_chunks_mut::<2>().0 {
                s.swap(0, 1)
            }
        }
        let mut pixels = ZlibEncoder::new(Vec::new(), Compression::fast());
        let mut mask = color
            .has_alpha()
            .then(|| ZlibEncoder::new(Vec::new(), Compression::fast()));
        let bpp = usize::from(color.bytes_per_pixel());
        let channel = bits as usize / 8;
        let mut colors = Vec::new();
        let mut opacity = Vec::new();
        for row in raw.chunks_exact(width as usize * bpp) {
            cancelled(cancel)?;
            if let Some(alpha) = &mut mask {
                colors.clear();
                opacity.clear();
                for pixel in row.chunks_exact(bpp) {
                    colors.extend_from_slice(&pixel[..bpp - channel]);
                    opacity.extend_from_slice(&pixel[bpp - channel..]);
                }
                alpha.write_all(&opacity).map_err(|_| WRITE_ERROR)?;
                pixels.write_all(&colors).map_err(|_| WRITE_ERROR)?;
            } else {
                pixels.write_all(row).map_err(|_| WRITE_ERROR)?;
            }
        }
        (
            pixels.finish().map_err(|_| WRITE_ERROR)?,
            mask.map(|m| m.finish())
                .transpose()
                .map_err(|_| WRITE_ERROR)?,
        )
    };
    Ok(Pixels {
        data,
        alpha,
        icc,
        gray,
        bits,
        jpeg,
        width,
        height,
        orientation,
    })
}

fn wrap(p: Pixels, layout: Layout) -> Result<Vec<u8>> {
    use Orientation::*;
    if !(0.0..=50.).contains(&layout.margin) {
        return Err("Use a margin from 0 to 50 mm.".into());
    }
    let (mut w, mut h) = (p.width as f32, p.height as f32);
    if matches!(
        p.orientation,
        Rotate90 | Rotate270 | Rotate90FlipH | Rotate270FlipH
    ) {
        std::mem::swap(&mut w, &mut h)
    }
    let m = layout.margin * 72. / 25.4;
    let (mut a, mut b) = match layout.paper {
        Paper::Original => (w * 72. / 300. + 2. * m, h * 72. / 300. + 2. * m),
        Paper::A4 => (210. * 72. / 25.4, 297. * 72. / 25.4),
        Paper::Letter => (612., 792.),
    };
    if w > h && a < b {
        std::mem::swap(&mut a, &mut b)
    }
    let scale = ((a - 2. * m) / w).min((b - 2. * m) / h);
    let (w, h) = (scale * w, scale * h);
    let (x, y) = ((a - w) / 2., (b - h) / 2.);
    let matrix = match p.orientation {
        NoTransforms => [w, 0., 0., h, x, y],
        Rotate180 => [-w, 0., 0., -h, x + w, y + h],
        Rotate90 => [0., -h, w, 0., x, y + h],
        Rotate270 => [0., h, -w, 0., x + w, y],
        FlipHorizontal => [-w, 0., 0., h, x + w, y],
        FlipVertical => [w, 0., 0., -h, x, y + h],
        Rotate90FlipH => [0., -h, -w, 0., x + w, y + h],
        Rotate270FlipH => [0., h, w, 0., x, y],
    };
    let mut pdf = Pdf::new();
    pdf.set_version(1, 7);
    let [root, tree, page, img, content, mask, profile] = [1, 2, 3, 4, 5, 6, 7].map(Ref::new);
    let name = Name(b"Photo");
    pdf.catalog(root).pages(tree);
    pdf.pages(tree).kids([page]).count(1);
    let mut sheet = pdf.page(page);
    sheet
        .parent(tree)
        .media_box(Rect::new(0., 0., a, b))
        .contents(content);
    sheet.resources().x_objects().pair(name, img);
    sheet.finish();
    let mut picture = pdf.image_xobject(img, &p.data);
    picture.filter(if p.jpeg {
        Filter::DctDecode
    } else {
        Filter::FlateDecode
    });
    picture
        .width(p.width as i32)
        .height(p.height as i32)
        .bits_per_component(p.bits);
    if p.icc.is_some() {
        picture.color_space().icc_based(profile)
    } else if p.gray {
        picture.color_space().device_gray()
    } else {
        picture.color_space().device_rgb()
    }
    if p.alpha.is_some() {
        picture.s_mask(mask);
    }
    picture.finish();
    if let Some(alpha) = p.alpha {
        let mut sm = pdf.image_xobject(mask, &alpha);
        sm.filter(Filter::FlateDecode);
        sm.width(p.width as i32)
            .height(p.height as i32)
            .bits_per_component(p.bits);
        sm.color_space().device_gray();
    }
    if let Some(data) = p.icc {
        pdf.icc_profile(profile, &data)
            .n(if p.gray { 1 } else { 3 });
    }
    let mut c = Content::new();
    c.save_state()
        .transform(matrix)
        .x_object(name)
        .restore_state();
    pdf.stream(content, &c.finish());
    Ok(pdf.finish())
}

impl Document {
    pub fn is_image(&self) -> bool {
        self.image.is_some()
    }
    pub fn source_bytes(&self) -> u64 {
        self.image.as_ref().map_or(self.bytes, |i| i.1)
    }
    pub fn relayout(&self, layout: Layout, cancel: &AtomicBool) -> Result<Self> {
        self.unchanged()?;
        let path = &self.image.as_ref().ok_or(BAD)?.0;
        Self::import(self.engine.clone(), path.clone(), layout, cancel)
    }
    pub fn import(
        engine: PathBuf,
        path: PathBuf,
        layout: Layout,
        cancel: &AtomicBool,
    ) -> Result<Self> {
        let ext = path
            .extension()
            .and_then(OsStr::to_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        if ext == "pdf" {
            return Self::open(engine, path, cancel);
        }
        if !matches!(ext.as_str(), "jpg" | "jpeg" | "png") || !path.is_file() {
            return Err("Choose PDF, JPG or PNG files.".into());
        }
        let meta = path.metadata().map_err(|_| BAD)?;
        let modified = meta.modified().map_err(|_| BAD)?;
        let mut data = Vec::new();
        const LIMIT: u64 = 64 << 20;
        if meta.len() > LIMIT {
            return Err(LARGE.into());
        }
        cancelled(cancel)?;
        File::open(&path)
            .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut data))
            .map_err(|_| BAD)?;
        if data.len() as u64 != meta.len() {
            return Err(CHANGED.into());
        }
        let dir = workspace::directory().map_err(|_| WRITE_ERROR)?;
        let wrapped = dir.path().join("photo.pdf");
        fs::write(&wrapped, wrap(read(data, cancel)?, layout)?).map_err(|_| WRITE_ERROR)?;
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let mut d = Self::from_verified(engine, wrapped, 1, name)?;
        d.image = Some((path, meta.len(), modified));
        d._workspace = Some(dir);
        d.unchanged()?;
        Ok(d)
    }
}

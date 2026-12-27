//! Canvas encoders usually tag the image at 96 dpi. Write the actual render
//! density without decoding or recompressing any pixel data.
use super::*;

pub(super) fn write(path: &Path, bytes: &[u8], extension: &str, dpi: u16) -> Result<()> {
    let mut file = File::create(path).map_err(|_| WRITE_ERROR)?;
    let mut put = |slice: &[u8]| file.write_all(slice).map_err(|_| WRITE_ERROR);
    if extension == "jpg" {
        let d = dpi.to_be_bytes();
        if bytes.get(2..4) == Some(b"\xff\xe0")
            && bytes.get(6..11) == Some(b"JFIF\0")
            && bytes.len() >= 20
        {
            put(&bytes[..13])?;
            put(&[1, d[0], d[1], d[0], d[1]])?;
            put(&bytes[18..])?;
        } else {
            put(b"\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x02\x01")?;
            put(&[d[0], d[1], d[0], d[1], 0, 0])?;
            put(&bytes[2..])?;
        }
    } else {
        let density = (f64::from(dpi) / 0.0254).round() as u32;
        let mut phys = b"pHYs".to_vec();
        phys.extend_from_slice(&density.to_be_bytes());
        phys.extend_from_slice(&density.to_be_bytes());
        phys.push(1);
        let mut chunks = &bytes[8..];
        put(&bytes[..8])?;
        let mut written = false;
        while chunks.len() >= 12 {
            let size = u32::from_be_bytes(chunks[..4].try_into().unwrap()) as usize;
            if size > chunks.len() - 12 {
                return Err(WRITE_ERROR.into());
            }
            let (chunk, rest) = chunks.split_at(size + 12);
            chunks = rest;
            match &chunk[4..8] {
                b"pHYs" => continue,
                b"IDAT" if !written => {
                    put(&9u32.to_be_bytes())?;
                    put(&phys)?;
                    put(&crc32fast::hash(&phys).to_be_bytes())?;
                    written = true;
                }
                b"IEND" if written => {
                    put(chunk)?;
                    return Ok(());
                }
                _ => {}
            }
            put(chunk)?;
        }
        return Err(WRITE_ERROR.into());
    }
    Ok(())
}

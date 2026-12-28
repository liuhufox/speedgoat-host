use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, BufWriter, Write},
    path::Path,
};

// Level 5 little-endian, column vectors. No compression or optional toolboxes.
pub struct Mat(BufWriter<File>);
impl Mat {
    pub fn create(path: &Path) -> io::Result<Self> {
        let mut w = BufWriter::new(File::create(path)?);
        let text = b"MATLAB 5.0 MAT-file, Platform: PCWIN64, Speedgoat Host";
        let mut hdr = [b' '; 128];
        hdr[..text.len()].copy_from_slice(text);
        hdr[116..124].fill(0);
        hdr[124..].copy_from_slice(&[0, 1, b'I', b'M']);
        w.write_all(&hdr)?;
        Ok(Self(w))
    }
    fn pair(&mut self, a: u32, b: u32) -> io::Result<()> {
        self.0.write_all(&a.to_le_bytes())?;
        self.0.write_all(&b.to_le_bytes())
    }
    fn pad(&mut self, n: usize) -> io::Result<()> {
        self.0.write_all(&[0; 8][..(8 - n % 8) % 8])
    }
    fn field(&mut self, name: &str, n: usize, class: u32, ty: u32, bytes: usize) -> io::Result<()> {
        let l = name.len();
        let total = 48 + l.next_multiple_of(8) + bytes.next_multiple_of(8);
        self.pair(
            14,
            u32::try_from(total).map_err(|_| io::ErrorKind::InvalidInput)?,
        )?;
        self.pair(6, 8)?;
        self.pair(class, 0)?;
        self.pair(5, 8)?;
        self.pair(n as u32, 1)?;
        self.pair(1, l as u32)?;
        self.0.write_all(name.as_bytes())?;
        self.pad(l)?;
        self.pair(ty, bytes as u32)
    }
    pub fn words(&mut self, name: &str, x: &[u16]) -> io::Result<()> {
        self.field(name, x.len(), 11, 4, x.len() * 2)?;
        for v in x {
            self.0.write_all(&v.to_le_bytes())?
        }
        self.pad(x.len() * 2)
    }
    pub fn doubles(&mut self, name: &str, x: &[f64]) -> io::Result<()> {
        self.field(name, x.len(), 6, 9, x.len() * 8)?;
        for v in x {
            self.0.write_all(&v.to_le_bytes())?
        }
        Ok(())
    }
    pub fn finish(mut self) -> io::Result<()> {
        self.0.flush()
    }
}

#[derive(Debug, Clone)]
pub struct MatVar {
    #[allow(dead_code)]
    pub rows: usize,
    #[allow(dead_code)]
    pub cols: usize,
    pub data: Vec<f64>,
}

fn read_u32_le(buf: &[u8], off: usize) -> io::Result<u32> {
    let s = buf
        .get(off..off + 4)
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "MAT v5 提前结束"))?;
    Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

/// Reads either a Standard Data Element (8-byte tag + padded data) or a Small Data Element
/// (4-byte compressed tag + up to 4 inline data bytes, total 8 bytes).
fn read_subelement<'a>(buf: &'a [u8], pos: &mut usize) -> io::Result<(u32, &'a [u8])> {
    let w0 = read_u32_le(buf, *pos)?;
    let w1 = read_u32_le(buf, *pos + 4)?;
    if (w0 >> 16) != 0 {
        let len = (w0 >> 16) as usize;
        let dtype = w0 & 0xFFFF;
        if len > 4 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "MAT v5 Small Data Element 长度超过 4 字节",
            ));
        }
        let start = *pos + 4;
        let end = start + len;
        let slice = buf
            .get(start..end)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "MAT v5 子元素越界"))?;
        *pos += 8;
        Ok((dtype, slice))
    } else {
        let dtype = w0;
        let len = w1 as usize;
        let start = *pos + 8;
        let end = start
            .checked_add(len)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "MAT v5 长度溢出"))?;
        let slice = buf
            .get(start..end)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "MAT v5 数据越界"))?;
        *pos = start + len.next_multiple_of(8);
        Ok((dtype, slice))
    }
}

fn decode_numeric(dtype: u32, raw: &[u8]) -> io::Result<Vec<f64>> {
    let check_rem = |sz: usize| -> io::Result<()> {
        if raw.len() % sz != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("MAT v5 数值字节长度 {} 不是元素大小 {} 的整数倍", raw.len(), sz),
            ));
        }
        Ok(())
    };
    match dtype {
        1 => Ok(raw.iter().map(|&b| (b as i8) as f64).collect()),
        2 => Ok(raw.iter().map(|&b| b as f64).collect()),
        3 => {
            check_rem(2)?;
            Ok(raw
                .chunks_exact(2)
                .map(|c| i16::from_le_bytes([c[0], c[1]]) as f64)
                .collect())
        }
        4 => {
            check_rem(2)?;
            Ok(raw
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]) as f64)
                .collect())
        }
        5 => {
            check_rem(4)?;
            Ok(raw
                .chunks_exact(4)
                .map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f64)
                .collect())
        }
        6 => {
            check_rem(4)?;
            Ok(raw
                .chunks_exact(4)
                .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f64)
                .collect())
        }
        7 => {
            check_rem(4)?;
            Ok(raw
                .chunks_exact(4)
                .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f64)
                .collect())
        }
        9 => {
            check_rem(8)?;
            Ok(raw
                .chunks_exact(8)
                .map(|c| f64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]))
                .collect())
        }
        12 => {
            check_rem(8)?;
            Ok(raw
                .chunks_exact(8)
                .map(|c| i64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]) as f64)
                .collect())
        }
        13 => {
            check_rem(8)?;
            Ok(raw
                .chunks_exact(8)
                .map(|c| u64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]) as f64)
                .collect())
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("不支持的 MAT v5 数值类型: {dtype}"),
        )),
    }
}

pub fn read_numeric_vars(path: &Path) -> io::Result<HashMap<String, MatVar>> {
    let bytes = fs::read(path)?;
    if bytes.len() < 128 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "MAT v5 文件头不足 128 字节",
        ));
    }
    if &bytes[126..128] != b"IM" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "仅支持小端序 Level-5 MAT (-v6) 文件",
        ));
    }
    let mut vars = HashMap::new();
    let mut pos = 128usize;
    while pos + 8 <= bytes.len() {
        let dtype = read_u32_le(&bytes, pos)?;
        let len = read_u32_le(&bytes, pos + 4)? as usize;
        pos += 8;
        let padded = len.next_multiple_of(8);
        let end = pos
            .checked_add(len)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "MAT v5 顶层元素长度溢出"))?;
        if end > bytes.len() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "MAT v5 顶层元素截断",
            ));
        }
        let body = &bytes[pos..end];
        pos = (pos + padded).min(bytes.len());
        if dtype == 15 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "检测到压缩的 MAT v5 (miCOMPRESSED)，请使用未压缩 -v6 格式",
            ));
        }
        if dtype != 14 {
            continue;
        }
        let mut p = 0usize;
        let (_fl_ty, fl_raw) = read_subelement(body, &mut p)?;
        if fl_raw.len() < 8 {
            continue;
        }
        let flags0 = u32::from_le_bytes([fl_raw[0], fl_raw[1], fl_raw[2], fl_raw[3]]);
        let mx_class = flags0 & 0xFF;
        let is_complex = (flags0 & 0x0800) != 0;
        let (_dm_ty, dm_raw) = read_subelement(body, &mut p)?;
        if dm_raw.len() < 8 {
            continue;
        }
        let rows = i32::from_le_bytes([dm_raw[0], dm_raw[1], dm_raw[2], dm_raw[3]]).max(0) as usize;
        let cols = i32::from_le_bytes([dm_raw[4], dm_raw[5], dm_raw[6], dm_raw[7]]).max(0) as usize;
        let (_nm_ty, nm_raw) = read_subelement(body, &mut p)?;
        let name = String::from_utf8_lossy(nm_raw)
            .trim_end_matches('\0')
            .to_owned();
        if !(6..=15).contains(&mx_class) || name.is_empty() {
            continue;
        }
        if is_complex {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("变量 {name} 为复数数组，总览仅支持实数波形"),
            ));
        }
        let expected = rows.saturating_mul(cols);
        if p >= body.len() {
            if expected != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    format!("变量 {name} 缺少实部数据"),
                ));
            }
            vars.insert(
                name,
                MatVar {
                    rows,
                    cols,
                    data: Vec::new(),
                },
            );
            continue;
        }
        let (re_ty, re_raw) = read_subelement(body, &mut p)?;
        let data = decode_numeric(re_ty, re_raw)?;
        if data.len() != expected {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "变量 {name} 维度 {rows}×{cols} 与实部元素数 {} 不匹配",
                    data.len()
                ),
            ));
        }
        vars.insert(name, MatVar { rows, cols, data });
    }
    Ok(vars)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_standard_and_small_elements() {
        let dir = crate::test_dir("mat_v5_read");
        let path = dir.join("sample.mat");
        {
            let mut m = Mat::create(&path).unwrap();
            m.words("CH2", &[100, 32768, 65000]).unwrap();
            m.doubles("CH2_YINC", &[0.0005]).unwrap();
            m.finish().unwrap();
        }
        let vars = read_numeric_vars(&path).unwrap();
        assert_eq!(vars["CH2"].data, vec![100.0, 32768.0, 65000.0]);
        assert!((vars["CH2_YINC"].data[0] - 0.0005).abs() < 1e-12);

        // Manually append a MATLAB -v6 miMATRIX using Small Data Element tags (2-char name "ia" + 1 single value)
        let mut buf = fs::read(&path).unwrap();
        let mut elem = Vec::new();
        // Array Flags (standard 8+8)
        elem.extend_from_slice(&6u32.to_le_bytes());
        elem.extend_from_slice(&8u32.to_le_bytes());
        elem.extend_from_slice(&7u32.to_le_bytes()); // mxSINGLE_CLASS
        elem.extend_from_slice(&0u32.to_le_bytes());
        // Dimensions (standard 8+8: 1x1)
        elem.extend_from_slice(&5u32.to_le_bytes());
        elem.extend_from_slice(&8u32.to_le_bytes());
        elem.extend_from_slice(&1i32.to_le_bytes());
        elem.extend_from_slice(&1i32.to_le_bytes());
        // Array Name "ia" (Small Data Element: len=2, dtype=1 miINT8)
        elem.extend_from_slice(&((2u32 << 16) | 1u32).to_le_bytes());
        elem.extend_from_slice(&[b'i', b'a', 0, 0]);
        // Real part: single -3.25f32 (Small Data Element: len=4, dtype=7 miSINGLE)
        elem.extend_from_slice(&((4u32 << 16) | 7u32).to_le_bytes());
        elem.extend_from_slice(&(-3.25f32).to_le_bytes());

        buf.extend_from_slice(&14u32.to_le_bytes());
        buf.extend_from_slice(&(elem.len() as u32).to_le_bytes());
        buf.extend_from_slice(&elem);
        let path2 = dir.join("small.mat");
        fs::write(&path2, &buf).unwrap();

        let vars2 = read_numeric_vars(&path2).unwrap();
        assert_eq!(vars2["ia"].rows, 1);
        assert_eq!(vars2["ia"].cols, 1);
        assert!((vars2["ia"].data[0] - (-3.25)).abs() < 1e-6);
    }
}

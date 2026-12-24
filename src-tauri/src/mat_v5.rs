use std::{
    fs::File,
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

use crate::Res;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{BufWriter, Write},
    path::Path,
    time::Duration,
};
#[derive(Debug, Copy, Clone, Deserialize, Serialize)]
pub struct Config {
    pub baud: u32,
    pub mode: u8,
    pub td: u8,
    pub sd: u8,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            baud: 19200,
            mode: 3,
            td: 2,
            sd: 1,
        }
    }
}
impl Config {
    pub fn valid(&self) -> Res<()> {
        if !matches!(self.baud, 9600 | 14400 | 19200 | 38400 | 57600 | 115200)
            || !matches!(self.mode, 3 | 0)
            || self.td > 4
            || self.sd > 3
        {
            Err("DYN-200 配置无效".into())
        } else {
            Ok(())
        }
    }
    pub fn open(&self, port: &str) -> Res<Box<dyn serialport::SerialPort>> {
        use serialport::*;
        self.valid()?;
        if !port.starts_with("COM") || port[3..].parse::<u16>().is_err() {
            return Err("串口名无效".into());
        }
        let mut s = serialport::new(port, self.baud)
            .data_bits(DataBits::Eight)
            .parity(Parity::None)
            .stop_bits(StopBits::One)
            .flow_control(FlowControl::None)
            .dtr_on_open(false)
            .timeout(Duration::from_millis(4))
            .open()
            .map_err(|e| e.to_string())?;
        s.write_data_terminal_ready(false)
            .map_err(|e| e.to_string())?;
        s.write_request_to_send(false).map_err(|e| e.to_string())?;
        Ok(s)
    }
}
pub fn crc(data: &[u8]) -> u16 {
    let mut c = 0xffff;
    for &b in data {
        c ^= b as u16;
        for _ in 0..8 {
            c = (c >> 1) ^ if c & 1 != 0 { 0xa001 } else { 0 }
        }
    }
    c
}
#[derive(Clone, Debug)]
pub struct Sample {
    pub t: f64,
    pub torque: f64,
    pub rpm: f64,
    pub power: f64,
    raw: Vec<u8>,
}
pub struct Decoder {
    pub cfg: Config,
    buf: VecDeque<u8>,
    pub locked: bool,
    pub losses: usize,
}
impl Decoder {
    pub fn new(cfg: Config) -> Self {
        Self {
            cfg,
            buf: VecDeque::new(),
            locked: false,
            losses: 0,
        }
    }
    pub fn feed(&mut self, data: &[u8], t: f64) -> Vec<Sample> {
        let mut out = Vec::new();
        let n = if self.cfg.mode == 3 { 8 } else { 6 };
        self.buf.extend(data);
        loop {
            let need = if self.locked { n } else { 3 * n };
            if self.buf.len() < need {
                break;
            }
            if !self.buf.make_contiguous()[..need]
                .chunks_exact(n)
                .all(|x| crc(&x[..n - 2]).to_le_bytes() == x[n - 2..])
            {
                self.losses += self.locked as usize;
                self.locked = false;
                self.buf.pop_front();
                continue;
            }
            self.locked = true;
            let x: Vec<_> = self.buf.drain(..n).collect();
            let (a, b) = if n == 8 {
                (
                    i32::from_be_bytes([x[0], x[1], x[2], 0]) >> 8,
                    u32::from_be_bytes([0, x[3], x[4], x[5]]) as i32,
                )
            } else {
                // Mode 0 (6 bytes): bytes 0..2 = unsigned torque magnitude; bit 7 of byte 2 = torque sign;
                // lower 15 bits of bytes 2..4 = unsigned speed magnitude.
                let mut tq = u16::from_be_bytes([x[0], x[1]]) as i32;
                if (x[2] & 0x80) != 0 {
                    tq = -tq;
                }
                let sp = (u16::from_be_bytes([x[2], x[3]]) & 0x7fff) as i32;
                (tq, sp)
            };
            let torque = a as f64 / 10f64.powi(self.cfg.td.into());
            let rpm = b as f64 / 10f64.powi(self.cfg.sd.into());
            out.push(Sample {
                t,
                torque,
                rpm,
                power: torque * rpm * std::f64::consts::TAU / 60.,
                raw: x,
            });
        }
        let dt = (n * 10) as f64 / self.cfg.baud as f64;
        for (i, s) in out.iter_mut().rev().enumerate() {
            s.t -= dt * i as f64
        }
        out
    }
}
#[derive(Default)]
pub struct Recorder {
    ring: VecDeque<Sample>,
    round: Option<(f64, Vec<Sample>)>,
}
impl Recorder {
    pub fn push(&mut self, s: Sample) {
        while self.ring.front().is_some_and(|p| s.t - p.t > 2.) {
            self.ring.pop_front();
        }
        if let Some((_, items)) = &mut self.round {
            items.push(s.clone())
        }
        self.ring.push_back(s)
    }
    pub fn start(&mut self, t: f64) {
        self.round = Some((
            t,
            self.ring
                .iter()
                .filter(|s| s.t >= t - 2.)
                .cloned()
                .collect(),
        ))
    }
    pub fn save(&mut self, dir: &Path, stop: f64, decoder: &Decoder) -> std::io::Result<usize> {
        let (start, samples) = self.round.take().ok_or(std::io::ErrorKind::InvalidInput)?;
        let side = dir.join("附属文件");
        fs::create_dir_all(&side)?;
        let name = format!("{}_扭矩记录", dir.file_name().unwrap().to_string_lossy());
        let mut csv = BufWriter::new(File::create(dir.join(format!("{name}.csv")))?);
        let mut raw = BufWriter::new(File::create(side.join(format!("{name}.raw.bin")))?);
        csv.write_all(
            "\u{feff}样本序号,Speedgoat估算相对时间_s,扭矩_Nm,转速_rpm,计算功率_W,原始帧_hex\r\n"
                .as_bytes(),
        )?;
        let mut count = 0;
        for s in samples
            .iter()
            .filter(|s| s.t >= start - 2. && s.t <= stop + 0.200001)
        {
            let hex: Vec<String> = s.raw.iter().map(|b| format!("{b:02x}")).collect();
            writeln!(
                csv,
                "{},{:.7},{},{},{:.8},{}\r",
                count,
                s.t - start,
                s.torque,
                s.rpm,
                s.power,
                hex.join(" ")
            )?;
            raw.write_all(&s.raw)?;
            count += 1;
        }
        csv.flush()?;
        raw.flush()?;
        fs::write(side.join(format!("{name}.json")),serde_json::to_vec_pretty(&serde_json::json!({"samples":count,"config":decoder.cfg,"crc_losses_since_open":decoder.losses,"duration_s":stop-start,"pre_s":2,"post_s":0.2})).unwrap())?;
        Ok(count)
    }
}
#[cfg(test)]
pub fn frame(torque: f64, rpm: f64) -> Vec<u8> {
    let mut b = ((torque * 100.).round() as i32).to_be_bytes()[1..].to_vec();
    b.extend_from_slice(&((rpm.abs() * 10.).round() as u32).to_be_bytes()[1..]);
    b.extend_from_slice(&crc(&b).to_le_bytes());
    b
}
#[test]
fn lock_recover_and_power() {
    assert_eq!(crc(b"123456789"), 0x4b37);
    for mode in [0, 3] {
        let mut d = Decoder::new(Config {
            mode,
            ..Default::default()
        });
        let mut a = if mode == 3 {
            frame(-1.23, 500.)
        } else {
            vec![0, 123, 0x93, 0x88]
        };
        if mode == 0 {
            a.extend_from_slice(&crc(&a).to_le_bytes())
        }
        assert!(d.feed(&[3, 4, 1, 9], 0.).is_empty());
        assert!(d.feed(&a.repeat(2), 0.).is_empty() && !d.locked);
        let v = d.feed(&a, 1.);
        assert!(d.locked);
        assert_eq!(v.len(), 3);
        assert_eq!(v[0].torque, -1.23);
        assert_eq!(v[0].rpm, 500.);
        assert!((v[0].power + 64.4026494).abs() < 1e-5);
        let mut bad = a.clone();
        bad[0] ^= 1;
        assert!(d.feed(&bad, 2.).is_empty() && !d.locked);
        assert_eq!(d.feed(&a.repeat(3), 3.).len(), 3);
        assert_eq!(d.losses, 1)
    }
}
#[test]
fn separate_rounds() {
    let mut r = Recorder::default();
    let mut d = Decoder::new(Default::default());
    for i in 0..=800 {
        let t = i as f64 / 100.;
        if i == 300 || i == 700 {
            r.start(t)
        }
        for s in d.feed(&frame(1., 600.), t) {
            r.push(s)
        }
        if i == 400 || i == 800 {
            let path = crate::test_dir(&format!("dyn{i}"));
            assert_eq!(r.save(&path, t - 0.2, &d).unwrap(), 301);
            let n = format!("dyn{i}_扭矩记录");
            let b = fs::read(path.join(format!("{n}.csv"))).unwrap();
            assert!(b.starts_with(b"\xef\xbb\xbf"));
            assert_eq!(
                fs::metadata(path.join(format!("附属文件/{n}.raw.bin")))
                    .unwrap()
                    .len(),
                301 * 8
            );
            assert!(path.join(format!("附属文件/{n}.json")).exists());
        }
    }
}

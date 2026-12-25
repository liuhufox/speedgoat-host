use crate::mat_v5::Mat;
use serde::Serialize;
use std::{
    fs,
    io::{self, BufRead, BufReader, Error, ErrorKind, Read, Write},
    net::{SocketAddr, TcpStream},
    path::Path,
    time::{Duration, Instant},
};
#[derive(Serialize, Default)]
pub struct Channel {
    pub id: usize,
    pub yor: f64,
    pub yinc: f64,
    pub xor: f64,
    pub xinc: f64,
    pub zero_code: f64,
    pub mv_a: u32,
    pub points: usize,
    #[serde(skip)]
    pub codes: Vec<u16>,
}
pub fn write(dir: &Path, channels: &[Channel], mock: bool) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let mut m = Mat::create(&dir.join("data.mat"))?;
    for c in channels {
        let k = format!("CH{}", c.id);
        m.words(&k, &c.codes)?;
        for (n, x) in [
            ("YOR", c.yor),
            ("YINC", c.yinc),
            ("XOR", c.xor),
            ("XINC", c.xinc),
            ("ZERO_CODE", c.zero_code),
            ("MV_A", c.mv_a as f64),
        ] {
            m.doubles(&format!("{k}_{n}"), &[x])?
        }
    }
    m.finish()?;
    fs::write(dir.join("meta.json"),serde_json::to_vec_pretty(&serde_json::json!({"instrument":"RTM2054","simulated":mock,"format":"UINT16 LE","channels":channels})).unwrap())
}
fn invalid(s: &str) -> Error {
    Error::new(ErrorKind::InvalidData, s)
}
pub struct Scope {
    io: BufReader<TcpStream>,
    channels: Vec<usize>,
    trig_ch: usize,
    gains: Vec<u32>,
    zeros: Vec<f64>,
    trigger: Option<Instant>,
}
impl Scope {
    pub fn probe(addr: SocketAddr) -> io::Result<String> {
        let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(2))?;
        tcp.set_nodelay(true)?;
        tcp.set_read_timeout(Some(Duration::from_secs(2)))?;
        tcp.set_write_timeout(Some(Duration::from_secs(2)))?;
        let mut io = BufReader::new(tcp);
        writeln!(io.get_mut(), "*IDN?")?;
        let mut a = String::new();
        io.by_ref().take(4096).read_line(&mut a)?;
        let idn = a.trim().to_owned();
        if idn.is_empty() {
            return Err(invalid("示波器无 *IDN? 响应"));
        }
        Ok(idn)
    }
    pub fn connect(addr: SocketAddr, channels: Vec<usize>, gains: Vec<u32>) -> io::Result<Self> {
        if channels.is_empty() || channels.len() > 3 || channels.len() != gains.len() {
            return Err(invalid("示波器须启用 1~3 个通道且与探头档位数量一致"));
        }
        let mut uniq = channels.clone();
        uniq.sort_unstable();
        uniq.dedup();
        if uniq.len() != channels.len() || channels.iter().any(|&c| !(1..=4).contains(&c)) {
            return Err(invalid("示波器通道编号须在 CH1~CH4 且不重复"));
        }
        if gains.iter().any(|x| !matches!(x, 10 | 100)) {
            return Err(invalid("探头档位仅支持 10 或 100 mV/A"));
        }
        let trig_ch = (1..=4)
            .find(|c| !channels.contains(c))
            .ok_or_else(|| invalid("缺少闲置触发通道"))?;
        let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
        tcp.set_nodelay(true)?;
        tcp.set_read_timeout(Some(Duration::from_secs(25)))?;
        tcp.set_write_timeout(Some(Duration::from_secs(3)))?;
        Ok(Self {
            io: BufReader::new(tcp),
            zeros: vec![0.; channels.len()],
            channels,
            trig_ch,
            gains,
            trigger: None,
        })
    }
    fn send(&mut self, s: &str) -> io::Result<()> {
        writeln!(self.io.get_mut(), "{s}")
    }
    fn query(&mut self, s: &str) -> io::Result<String> {
        self.send(s)?;
        let mut a = String::new();
        self.io.by_ref().take(8192).read_line(&mut a)?;
        if !a.ends_with('\n') {
            return Err(invalid("SCPI 响应不完整"));
        }
        Ok(a.trim().into())
    }
    fn number(&mut self, s: &str) -> io::Result<f64> {
        self.query(s)?
            .parse::<f64>()
            .ok()
            .filter(|x| x.is_finite())
            .ok_or_else(|| invalid(s))
    }
    fn block(&mut self, i: usize) -> io::Result<Vec<u16>> {
        self.send(&format!("CHAN{i}:DATA?"))?;
        let mut hdr = [0; 2];
        self.io.read_exact(&mut hdr)?;
        if hdr[0] != b'#' || !(b'1'..=b'9').contains(&hdr[1]) {
            return Err(invalid("IEEE 488.2 块头错误"));
        }
        let mut count = vec![0; (hdr[1] - 48) as usize];
        self.io.read_exact(&mut count)?;
        let n = std::str::from_utf8(&count)
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|n| *n > 0 && *n <= 128_000_000 && n % 2 == 0)
            .ok_or_else(|| invalid("块长度错误"))?;
        let mut words = Vec::with_capacity(n / 2);
        let mut buf = [0u8; 16384];
        while words.len() < n / 2 {
            let chunk = buf.len().min(n - 2 * words.len());
            self.io.read_exact(&mut buf[..chunk])?;
            words.extend(
                buf[..chunk]
                    .chunks_exact(2)
                    .map(|x| u16::from_le_bytes([x[0], x[1]])),
            );
        }
        let mut end = [0];
        self.io.read_exact(&mut end)?;
        if end == [13] {
            self.io.read_exact(&mut end)?
        }
        if end != [10] {
            return Err(invalid("二进制块未终止"));
        }
        Ok(words)
    }
    fn check(&mut self) -> io::Result<()> {
        let s = self.query("SYST:ERR?")?;
        if s.split(',').next().and_then(|v| v.parse::<i32>().ok()) != Some(0) {
            return Err(invalid(&s));
        }
        Ok(())
    }
    pub fn arm(&mut self) -> io::Result<()> {
        if !self.query("*IDN?")?.contains("RTM2054") {
            return Err(invalid("示波器型号不符"));
        }
        for s in [
            "STOP",
            "*CLS",
            "TIM:ROLL:ENAB OFF",
            "ACQ:MODE RTIM",
            "CHAN:TYPE HRES",
            "ACQ:WRAT MSAM",
            "FORM UINT,16",
            "FORM:BORD LSBF",
        ] {
            self.send(s)?;
        }
        for ch in 1..=4 {
            if let Some(pos) = self.channels.iter().position(|&c| c == ch) {
                let mv = self.gains[pos];
                self.send(&format!("CHAN{ch}:STAT ON"))?;
                self.send(&format!("CHAN{ch}:COUP DCL"))?;
                if self.query(&format!("CHAN{ch}:COUP?"))? != "DCL" {
                    return Err(invalid("DCL 耦合回读不符"));
                }
                self.send(&format!("CHAN{ch}:BAND B20"))?;
                self.send(&format!("CHAN{ch}:POL NORM"))?;
                self.send(&format!("PROB{ch}:SET:ATT:UNIT A"))?;
                self.send(&format!("PROB{ch}:SET:ATT:MAN {}", 1000 / mv))?;
                self.send(&format!("CHAN{ch}:SCAL 2.5"))?;
                self.send(&format!("CHAN{ch}:POS 0"))?;
                self.send(&format!("CHAN{ch}:OFFS 0"))?;
                self.send(&format!("CHAN{ch}:SKEW 0"))?;
                self.send(&format!("CHAN{ch}:ZOFF 0"))?;
            } else {
                self.send(&format!("CHAN{ch}:STAT OFF"))?;
                if ch == self.trig_ch {
                    self.send(&format!("PROB{ch}:SET:ATT:UNIT V"))?;
                    self.send(&format!("PROB{ch}:SET:ATT:MAN 1"))?;
                    self.send(&format!("CHAN{ch}:SCAL 5"))?;
                    self.send(&format!("CHAN{ch}:COUP DCL"))?;
                }
            }
        }
        let first_ch = self.channels[0];
        for s in [
            "TIM:SCAL 0.01",
            "TIM:REF 50",
            "TRIG:A:TYPE EDGE",
            &format!("TRIG:A:SOUR CH{first_ch}"),
            "TRIG:A:MODE AUTO",
            "SING",
        ] {
            self.send(s)?;
        }
        self.query("*OPC?")?;
        self.check()?;
        let active = self.channels.clone();
        for (idx, ch) in active.into_iter().enumerate() {
            let a = self.block(ch)?;
            self.zeros[idx] = a.iter().map(|v| *v as f64).sum::<f64>() / a.len() as f64;
        }
        let trig = self.trig_ch;
        for s in [
            "TIM:SCAL 2",
            "TIM:REF 10",
            "TIM:POS 0",
            "TRIG:A:TYPE EDGE",
            &format!("TRIG:A:SOUR CH{trig}"),
            "TRIG:A:EDGE:SLOP POS",
            "TRIG:A:EDGE:COUP DC",
            "TRIG:A:EDGE:FILT:LPAS ON",
            "TRIG:A:HOLD:MODE OFF",
            &format!("TRIG:A:LEV{trig}:VAL 15"),
            "TRIG:A:MODE NORM",
        ] {
            self.send(s)?;
        }
        self.check()?;
        self.send("SING")?;
        std::thread::sleep(Duration::from_millis(2050));
        Ok(())
    }
    pub fn fire(&mut self) -> io::Result<()> {
        self.send("*TRG")?;
        self.trigger = Some(Instant::now());
        Ok(())
    }
    pub fn capture(&mut self, dir: &Path) -> io::Result<()> {
        if let Some(at) = self.trigger {
            std::thread::sleep(Duration::from_millis(18100).saturating_sub(at.elapsed()))
        }
        self.query("*OPC?")?;
        self.send("STOP")?;
        self.send("CHAN:DATA:POIN MAX")?;
        self.send("FORM UINT,16")?;
        self.send("FORM:BORD LSBF")?;
        let mut list = Vec::new();
        let active = self.channels.clone();
        for (idx, id) in active.into_iter().enumerate() {
            let mut get = |k: &str| self.number(&format!("CHAN{id}:DATA:{k}?"));
            let (yor, yinc, xor, xinc) = (get("YOR")?, get("YINC")?, get("XOR")?, get("XINC")?);
            let codes = self.block(id)?;
            list.push(Channel {
                id,
                yor,
                yinc,
                xor,
                xinc,
                zero_code: self.zeros[idx],
                mv_a: self.gains[idx],
                points: codes.len(),
                codes,
            });
        }
        self.check()?;
        write(dir, &list, false)
    }
}
#[test]
fn tcp_5025_mat() {
    use std::net::TcpListener;
    let sock = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = sock.local_addr().unwrap();
    let srv = std::thread::spawn(move || {
        let (s, _) = sock.accept().unwrap();
        let mut log = Vec::new();
        let mut r = BufReader::new(s);
        loop {
            let mut l = String::new();
            if r.read_line(&mut l).unwrap() == 0 {
                break;
            }
            let l = l.trim();
            log.push(l.to_string());
            let w = r.get_mut();
            if l.ends_with(":DATA?") {
                w.write_all(b"#48194").unwrap();
                for n in 0..4097 {
                    w.write_all(&[10, (n % 256) as u8]).unwrap()
                }
                w.write_all(b"\r\n").unwrap();
            } else if l.ends_with('?') {
                writeln!(
                    w,
                    "{}",
                    match l {
                        "*IDN?" => "R&S,RTM2054",
                        "SYST:ERR?" => "0,OK",
                        _ if l.ends_with(":COUP?") => "DCL",
                        _ => "1",
                    }
                )
                .unwrap()
            }
        }
        log
    });
    let mut s = Scope::connect(addr, vec![2, 3, 4], vec![10, 100, 10]).unwrap();
    s.arm().unwrap();
    s.fire().unwrap();
    s.trigger = Some(Instant::now() - Duration::from_secs(20));
    let dir = crate::test_dir("rtm");
    s.capture(&dir).unwrap();
    drop(s);
    let log = srv.join().unwrap();
    for cmd in [
        "TIM:ROLL:ENAB OFF",
        "ACQ:MODE RTIM",
        "CHAN2:COUP DCL",
        "CHAN2:BAND B20",
        "*TRG",
        "FORM UINT,16",
        "FORM:BORD LSBF",
        "CHAN:TYPE HRES",
        "ACQ:WRAT MSAM",
        "TIM:REF 10",
        "TRIG:A:SOUR CH1",
        "TRIG:A:LEV1:VAL 15",
    ] {
        assert!(log.iter().any(|s| s == cmd), "missing SCPI command: {cmd}")
    }
    assert!(!log.iter().any(|s| s.starts_with("CHAN") && s.ends_with(":COUP DC")));
    fs::write(dir.join("commands.txt"), log.join("\n")).unwrap();
    println!("MAT: {}", dir.join("data.mat").display())
}

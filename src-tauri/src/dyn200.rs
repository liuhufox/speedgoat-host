use crate::Res;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    ffi::c_void,
    fs::{self, File},
    io::{self, BufWriter, Read, Write},
    mem,
    path::Path,
    ptr,
};

#[repr(C)]
#[allow(non_snake_case)]
#[derive(Clone, Copy, Default)]
struct COMMTIMEOUTS {
    ReadIntervalTimeout: u32,
    ReadTotalTimeoutMultiplier: u32,
    ReadTotalTimeoutConstant: u32,
    WriteTotalTimeoutMultiplier: u32,
    WriteTotalTimeoutConstant: u32,
}

#[repr(C)]
#[allow(non_snake_case)]
#[derive(Clone, Copy, Default)]
struct COMSTAT {
    _bitfield: u32,
    cbInQue: u32,
    cbOutQue: u32,
}

#[repr(C)]
#[allow(non_snake_case)]
#[derive(Clone, Copy, Default)]
struct DCB {
    DCBlength: u32,
    BaudRate: u32,
    _bitfield: u32,
    wReserved: u16,
    XonLim: u16,
    XoffLim: u16,
    ByteSize: u8,
    Parity: u8,
    StopBits: u8,
    XonChar: i8,
    XoffChar: i8,
    ErrorChar: i8,
    EofChar: i8,
    EvtChar: i8,
    wReserved1: u16,
}

#[repr(C)]
#[allow(non_snake_case)]
#[derive(Clone, Copy, Default)]
struct OVERLAPPED {
    Internal: usize,
    InternalHigh: usize,
    Offset: u32,
    OffsetHigh: u32,
    hEvent: isize,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        lpFileName: *const u16,
        dwDesiredAccess: u32,
        dwShareMode: u32,
        lpSecurityAttributes: *const c_void,
        dwCreationDisposition: u32,
        dwFlagsAndAttributes: u32,
        hTemplateFile: isize,
    ) -> isize;
    fn CreateEventW(
        lpEventAttributes: *const c_void,
        bManualReset: i32,
        bInitialState: i32,
        lpName: *const u16,
    ) -> isize;
    fn ResetEvent(hEvent: isize) -> i32;
    fn SetupComm(hFile: isize, dwInQueue: u32, dwOutQueue: u32) -> i32;
    fn GetCommTimeouts(hFile: isize, lpCommTimeouts: *mut COMMTIMEOUTS) -> i32;
    fn SetCommTimeouts(hFile: isize, lpCommTimeouts: *const COMMTIMEOUTS) -> i32;
    fn SetCommMask(hFile: isize, dwEvtMask: u32) -> i32;
    fn GetCommState(hFile: isize, lpDCB: *mut DCB) -> i32;
    fn SetCommState(hFile: isize, lpDCB: *const DCB) -> i32;
    fn PurgeComm(hFile: isize, dwFlags: u32) -> i32;
    fn ClearCommError(hFile: isize, lpErrors: *mut u32, lpStat: *mut COMSTAT) -> i32;
    fn ReadFile(
        hFile: isize,
        lpBuffer: *mut u8,
        nNumberOfBytesToRead: u32,
        lpNumberOfBytesRead: *mut u32,
        lpOverlapped: *mut OVERLAPPED,
    ) -> i32;
    fn GetOverlappedResult(
        hFile: isize,
        lpOverlapped: *const OVERLAPPED,
        lpNumberOfBytesTransferred: *mut u32,
        bWait: i32,
    ) -> i32;
    fn CancelIoEx(hFile: isize, lpOverlapped: *const OVERLAPPED) -> i32;
    fn CloseHandle(hObject: isize) -> i32;
}

const INVALID_HANDLE_VALUE: isize = -1;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const OPEN_EXISTING: u32 = 3;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const EV_ERR: u32 = 0x0080;
const PURGE_TXABORT: u32 = 0x0001;
const PURGE_RXABORT: u32 = 0x0002;
const PURGE_TXCLEAR: u32 = 0x0004;
const PURGE_RXCLEAR: u32 = 0x0008;
const ERROR_OPERATION_ABORTED: i32 = 995;
const ERROR_IO_INCOMPLETE: i32 = 996;
const ERROR_IO_PENDING: i32 = 997;

pub struct Win32ComPort {
    handle: isize,
    org_timeouts: COMMTIMEOUTS,
    has_org_timeouts: bool,
    ov: OVERLAPPED,
}

unsafe impl Send for Win32ComPort {}

impl Drop for Win32ComPort {
    fn drop(&mut self) {
        unsafe {
            if self.has_org_timeouts {
                let _ = SetCommTimeouts(self.handle, &self.org_timeouts);
            }
            let mut rc = 0u32;
            if GetOverlappedResult(self.handle, &self.ov, &mut rc, 0) == 0 {
                let code = io::Error::last_os_error().raw_os_error();
                if matches!(code, Some(ERROR_IO_PENDING) | Some(ERROR_IO_INCOMPLETE)) {
                    let _ = CancelIoEx(self.handle, &self.ov);
                }
            }
            let _ = PurgeComm(self.handle, PURGE_TXABORT | PURGE_RXABORT);
            if self.ov.hEvent != 0 {
                let _ = CloseHandle(self.ov.hEvent);
            }
            if self.handle != 0 && self.handle != INVALID_HANDLE_VALUE {
                let _ = CloseHandle(self.handle);
            }
        }
    }
}

impl Read for Win32ComPort {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        unsafe {
            let mut flags = 0u32;
            let mut stat = COMSTAT::default();
            if ClearCommError(self.handle, &mut flags, &mut stat) == 0 {
                return Err(io::Error::last_os_error());
            }
            if stat.cbInQue == 0 {
                std::thread::sleep(std::time::Duration::from_millis(5));
                return Err(io::Error::new(io::ErrorKind::TimedOut, "empty"));
            }
            let want = stat.cbInQue.min(buf.len() as u32);
            let _ = ResetEvent(self.ov.hEvent);
            self.ov.Internal = 0;
            self.ov.InternalHigh = 0;
            self.ov.Offset = 0;
            self.ov.OffsetHigh = 0;
            let mut rc = 0u32;
            let ok = ReadFile(self.handle, buf.as_mut_ptr(), want, &mut rc, &mut self.ov);
            if ok == 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() != Some(ERROR_IO_PENDING) {
                    return Err(err);
                }
                if GetOverlappedResult(self.handle, &self.ov, &mut rc, 1) == 0 {
                    let err2 = io::Error::last_os_error();
                    if err2.raw_os_error() == Some(ERROR_OPERATION_ABORTED) {
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "aborted"));
                    }
                    return Err(err2);
                }
            }
            if rc == 0 {
                Err(io::Error::new(io::ErrorKind::TimedOut, "timeout"))
            } else {
                Ok(rc as usize)
            }
        }
    }
}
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
    pub fn open(&self, port: &str) -> Res<Win32ComPort> {
        self.valid()?;
        let num: u16 = port
            .strip_prefix("COM")
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| "串口名无效".to_string())?;
        let dev = if num > 8 {
            format!(r"\\.\{port}")
        } else {
            port.to_owned()
        };
        let mut wide: Vec<u16> = dev.encode_utf16().collect();
        wide.push(0);

        unsafe {
            let handle = CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED,
                0,
            );
            if handle == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error().to_string());
            }
            let h_event = CreateEventW(ptr::null(), 1, 0, ptr::null());
            if h_event == 0 {
                let err = io::Error::last_os_error().to_string();
                let _ = CloseHandle(handle);
                return Err(err);
            }
            let mut port_obj = Win32ComPort {
                handle,
                org_timeouts: COMMTIMEOUTS::default(),
                has_org_timeouts: false,
                ov: OVERLAPPED {
                    hEvent: h_event,
                    ..OVERLAPPED::default()
                },
            };

            let _ = SetupComm(handle, 4096, 4096);
            if GetCommTimeouts(handle, &mut port_obj.org_timeouts) != 0 {
                port_obj.has_org_timeouts = true;
            }
            let timeouts = COMMTIMEOUTS {
                ReadIntervalTimeout: 0,
                ReadTotalTimeoutMultiplier: 0,
                ReadTotalTimeoutConstant: 50,
                WriteTotalTimeoutMultiplier: 0,
                WriteTotalTimeoutConstant: 0,
            };
            if SetCommTimeouts(handle, &timeouts) == 0 {
                return Err(io::Error::last_os_error().to_string());
            }
            let _ = SetCommMask(handle, EV_ERR);

            let mut dcb: DCB = mem::zeroed();
            dcb.DCBlength = mem::size_of::<DCB>() as u32;
            if GetCommState(handle, &mut dcb) == 0 {
                return Err(io::Error::last_os_error().to_string());
            }
            dcb.BaudRate = self.baud;
            dcb.ByteSize = 8;
            dcb.Parity = 0;
            dcb.StopBits = 0;
            // Clear fParity(1), fOutxCtsFlow(2), fOutxDsrFlow(3), fDtrControl(4..5),
            // fOutX(8), fInX(9), fErrorChar(10), fNull(11), fRtsControl(12..13), fAbortOnError(14)
            let clear_mask: u32 = (1 << 1)
                | (1 << 2)
                | (1 << 3)
                | (0b11 << 4)
                | (1 << 8)
                | (1 << 9)
                | (1 << 10)
                | (1 << 11)
                | (0b11 << 12)
                | (1 << 14);
            dcb._bitfield = (dcb._bitfield & !clear_mask) | 1; // fBinary = 1
            dcb.XonChar = 17;
            dcb.XoffChar = 19;
            if SetCommState(handle, &dcb) == 0 {
                return Err(io::Error::last_os_error().to_string());
            }
            let _ = PurgeComm(
                handle,
                PURGE_TXCLEAR | PURGE_TXABORT | PURGE_RXCLEAR | PURGE_RXABORT,
            );
            Ok(port_obj)
        }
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

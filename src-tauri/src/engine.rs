use crate::{
    bridge::Bridge,
    dyn200::{Config, Decoder, Recorder, Sample},
    mock_bench::{guard, replay_save, Bench, Point},
    rtm::Scope,
    Res,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::Emitter;

struct MeterState {
    decoder: Decoder,
    rec: Recorder,
    latest: Option<Sample>,
    fault: Option<String>,
}
struct Meter {
    state: Arc<Mutex<MeterState>>,
    quit: Arc<AtomicBool>,
}
impl Drop for Meter {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::Release)
    }
}
impl Meter {
    fn open(epoch: Instant, port: &str, cfg: Config) -> Res<Self> {
        let mut serial = cfg.open(port)?;
        let state = Arc::new(Mutex::new(MeterState {
            decoder: Decoder::new(cfg),
            rec: Recorder::default(),
            latest: None,
            fault: None,
        }));
        let quit = Arc::new(AtomicBool::new(false));
        let obj = Self {
            state: state.clone(),
            quit: quit.clone(),
        };
        thread::spawn(move || {
            let mut buf = [0u8; 128];
            while !quit.load(Ordering::Acquire) {
                match serial.read(&mut buf) {
                    Ok(n) => {
                        let mut st = state.lock().unwrap();
                        for s in st.decoder.feed(&buf[..n], epoch.elapsed().as_secs_f64()) {
                            st.rec.push(s.clone());
                            st.latest = Some(s)
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                    Err(e) => {
                        state.lock().unwrap().fault = Some(e.to_string());
                        break;
                    }
                }
            }
        });
        Ok(obj)
    }
}
struct Round {
    dir: PathBuf,
    start: Instant,
    stop: Option<Instant>,
    armed_stop: bool,
    bench: Option<Bench>,
    mock_signals: Vec<String>,
    scope: Option<Scope>,
    latest: Point,
    points: Vec<Point>,
    last_sample: Option<Instant>,
}
pub struct Host {
    epoch: Instant,
    bridge: Option<Bridge>,
    meter: Option<Meter>,
    round: Option<Round>,
    gains: [f64; 2],
    sim_params: std::collections::HashMap<usize, Vec<f64>>,
    pub busy: bool,
    last: Option<PathBuf>,
    notice: Option<String>,
}
impl Host {
    pub fn new() -> Self {
        Self {
            epoch: Instant::now(),
            bridge: None,
            meter: None,
            round: None,
            gains: [1., 1.],
            sim_params: std::collections::HashMap::new(),
            busy: false,
            last: None,
            notice: None,
        }
    }
    fn rpc(&mut self, cmd: &str, q: Value) -> Res<Value> {
        self.bridge.as_mut().ok_or("未连接 TargetPC1")?.call(cmd, q)
    }
    pub fn command(&mut self, cmd: &str, q: Value, default: PathBuf) -> Res<Value> {
        if !q.is_object() {
            return Err("请求格式错误".into());
        }
        if self.busy && !matches!(cmd, "stop" | "set_param" | "get_params" | "status") {
            return Err("运行或归档中，禁止执行该操作".into());
        }
        match cmd {
            "connect" => {
                if self.bridge.is_none() {
                    self.bridge = Some(Bridge::connect(false)?)
                }
                self.rpc("status", q)
            }
            "disconnect" => {
                if self.busy || self.round.is_some() {
                    return Err("运行或归档期间禁止断开连接，请先安全停机".into());
                }
                if let Some(b) = &mut self.bridge {
                    let _ = b.shutdown();
                }
                self.bridge = None;
                self.meter = None;
                self.round = None;
                self.busy = false;
                Ok(json!(true))
            }
            "inspect_model" | "build_model" | "load_app" | "status" | "get_params" => {
                self.rpc(cmd, q)
            }
            "set_param" => {
                if q["mock"] == true {
                    let index = q["index"].as_u64().ok_or("缺少参数索引")? as usize;
                    let vals: Vec<f64> = q["value"]
                        .as_array()
                        .ok_or("参数格式错误")?
                        .iter()
                        .map(|x| x.as_f64().filter(|n| n.is_finite()))
                        .collect::<Option<Vec<_>>>()
                        .ok_or("参数包含无效数值")?;
                    if vals.is_empty() {
                        return Err("参数不能为空".into());
                    }
                    self.sim_params.insert(index, vals.clone());
                    let role = q["role"].as_str().unwrap_or("");
                    if role == "pi_p" {
                        let base = q["base"].as_f64().filter(|x| *x > 0.0).unwrap_or(1.0);
                        let norm = (vals[0] / base).clamp(0.05, 20.0);
                        if let Some(b) = self.round.as_mut().and_then(|r| r.bench.as_mut()) {
                            let _ = b.tune(1, norm);
                        }
                        self.gains[0] = norm;
                    } else if role == "pi_i" {
                        let base = q["base"].as_f64().filter(|x| *x > 0.0).unwrap_or(1.0);
                        let norm = (vals[0] / base).clamp(0.0, 20.0);
                        if let Some(b) = self.round.as_mut().and_then(|r| r.bench.as_mut()) {
                            let _ = b.tune(2, norm);
                        }
                        self.gains[1] = norm;
                    }
                    Ok(json!({"verified":true,"value":vals}))
                } else {
                    self.rpc(cmd, q)
                }
            }
            "meter" => {
                self.meter = None;
                if let Some(port) = q["port"].as_str().filter(|s| !s.is_empty()) {
                    self.meter = Some(Meter::open(
                        self.epoch,
                        port,
                        serde_json::from_value(q["cfg"].clone()).map_err(|e| e.to_string())?,
                    )?)
                }
                Ok(json!(true))
            }
            "start" => {
                let mock = q["mock"] == true;
                if mock && self.bridge.is_some() {
                    return Err("请先断开目标机".into());
                }
                let root = q["folder"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or(default);
                let dir = root.join(chrono::Local::now().format("%Y%m%d_%H%M%S_%3f").to_string());
                fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                let mut scope = None;
                if !mock {
                    self.rpc("configure_scopes", q.clone())?;
                    if q["scope"] == true {
                        let addr_str = q["scope_addr"]
                            .as_str()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or("192.168.8.2:5025");
                        let addr: std::net::SocketAddr = addr_str
                            .parse()
                            .map_err(|_| format!("示波器地址格式无效：{addr_str}"))?;
                        let channels: Vec<usize> = if q.get("scope_channels").is_some() {
                            serde_json::from_value(q["scope_channels"].clone())
                                .map_err(|e| e.to_string())?
                        } else {
                            vec![2, 3, 4]
                        };
                        let gains: Vec<u32> =
                            serde_json::from_value(q["gain"].clone()).map_err(|e| e.to_string())?;
                        let mut s = Scope::connect(addr, channels, gains)
                            .map_err(|e| e.to_string())?;
                        s.arm().map_err(|e| e.to_string())?;
                        scope = Some(s)
                    }
                    if let Some(m) = &self.meter {
                        let st = m.state.lock().unwrap();
                        if st.fault.is_some()
                            || !st.decoder.locked
                            || st
                                .latest
                                .as_ref()
                                .is_none_or(|s| self.epoch.elapsed().as_secs_f64() - s.t > 0.3)
                        {
                            return Err("转矩仪未同步".into());
                        }
                    }
                    self.rpc("start_run", json!({}))?;
                }
                let start = Instant::now();
                if let Some(s) = &mut scope {
                    if let Err(e) = s.fire() {
                        self.notice = Some(format!("目标已启动，*TRG 失败 · {e}"));
                        scope = None;
                    }
                }
                if !mock {
                    if let Some(m) = &self.meter {
                        m.state
                            .lock()
                            .unwrap()
                            .rec
                            .start(start.duration_since(self.epoch).as_secs_f64())
                    }
                }
                let mock_signals: Vec<String> = q["signals"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                self.round = Some(Round {
                    dir: dir.clone(),
                    start,
                    stop: None,
                    armed_stop: false,
                    bench: mock.then(|| Bench::new(self.gains)),
                    mock_signals,
                    scope,
                    latest: Point::default(),
                    points: vec![],
                    last_sample: None,
                });
                self.busy = true;
                Ok(json!(dir))
            }
            "stop" => {
                let confirmed = q["confirmed"] == true;
                let arm = q["arm"] == true;
                let cancel_arm = q["cancel_arm"] == true;
                if self.round.is_some() {
                    let (is_stopping, cur_rpm, cur_tail, is_bench) = {
                        let r = self.round.as_ref().unwrap();
                        (
                            r.stop.is_some(),
                            r.bench.as_ref().map(|b| b.rpm).or(r.latest.rpm),
                            r.latest.tail,
                            r.bench.is_some(),
                        )
                    };
                    if is_stopping {
                        return Err("正在归档".into());
                    }
                    if cancel_arm {
                        self.round.as_mut().unwrap().armed_stop = false;
                        return Ok(json!({"armed": false}));
                    }
                    if arm && guard(cur_rpm, cur_tail, false).is_err() {
                        self.round.as_mut().unwrap().armed_stop = true;
                        return Ok(json!({"armed": true}));
                    }
                    if is_bench {
                        guard(cur_rpm, false, confirmed)?
                    } else {
                        self.rpc("stop_run", json!({"confirmed":confirmed}))?;
                    }
                    let r = self.round.as_mut().unwrap();
                    r.armed_stop = false;
                    r.stop = Some(Instant::now());
                    Ok(json!({"stopped": true, "had_round": true}))
                } else if self.bridge.is_some() {
                    self.rpc("stop_run", json!({"confirmed":confirmed}))?;
                    self.busy = false;
                    Ok(json!({"stopped": true, "had_round": false}))
                } else {
                    Err("无运行中的批次".into())
                }
            }
            "retry_export" => {
                let path = self.last.as_ref().ok_or("缺少批次")?.clone();
                self.rpc("export_run", json!({"dir":path}))
            }
            "replay" => {
                let dir = q["dir"]
                    .as_str()
                    .map(PathBuf::from)
                    .or_else(|| self.last.clone())
                    .ok_or("暂无归档")?;
                let data: Vec<Point> = serde_json::from_slice(
                    &fs::read(dir.join("replay.json")).map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;
                Ok(json!(data))
            }
            _ => Err("未知指令".into()),
        }
    }
    fn pump(&mut self, app: &tauri::AppHandle) -> Option<Round> {
        if let Some(e) = self.notice.take() {
            let _ = app.emit("fault", e);
        }
        let mut next = vec![];
        if let Some(b) = &mut self.bridge {
            while let Some(msg) = b.poll() {
                if msg["event"] == "fault" {
                    let _ = app.emit("fault", &msg["error"]);
                    if let Some(r) = &mut self.round {
                        r.latest.rpm = None
                    }
                }
                if let Some(r) = &mut self.round {
                    if msg["event"] == "stopped" {
                        r.stop.get_or_insert_with(Instant::now);
                    }
                    if msg["event"] == "sample" {
                        r.latest.rpm = msg["rpm"].as_f64();
                        r.latest.tail = msg["tail"]==true;
                        r.latest.qpc_s = msg["qpc_s"].as_f64();
                        r.last_sample = Some(Instant::now());
                        r.latest.extra = msg["values"]
                            .as_array()
                            .map(|a| a.iter().map(|v| v.as_f64()).collect())
                            .unwrap_or_default();
                    }
                }
            }
        }
        if let Some(m) = &self.meter {
            if let Some(e) = m.state.lock().unwrap().fault.take() {
                let _ = app.emit("fault", format!("DYN-200 · {e}"));
            }
        }
        let r = self.round.as_mut()?;
        let end = r
            .stop
            .unwrap_or_else(Instant::now)
            .duration_since(r.start)
            .as_secs_f64();
        while r.stop.is_none() && (r.points.len() as f64) * 0.01 <= end {
            let pt = if let Some(b) = &mut r.bench {
                let mut p = b.step();
                if !r.mock_signals.is_empty() {
                    let t = p.t;
                    p.extra = r
                        .mock_signals
                        .iter()
                        .enumerate()
                        .map(|(idx, sig)| {
                            let low = sig.to_lowercase();
                            let v = if low.contains("rpm_cmd") || low.contains("n_ref") {
                                p.target
                            } else if low.contains("rpm_fb") || low.contains("n_meas") {
                                p.rpm.unwrap_or(0.0)
                            } else if low.contains("torque") {
                                p.torque
                            } else if low.contains("power") {
                                p.power
                            } else if low.ends_with("ia") || low.contains("_ia") {
                                p.phase[0]
                            } else if low.ends_with("ib") || low.contains("_ib") {
                                p.phase[1]
                            } else if low.ends_with("ic") || low.contains("_ic") {
                                p.phase[2]
                            } else if low.contains("iq") {
                                p.torque * 1.85
                            } else if low.contains("id") {
                                0.08 * (t * 12.0).sin()
                            } else if low.contains("vec_sum") {
                                3.9
                            } else {
                                (t * (2.5 + idx as f64 * 0.7)).sin() * (1.0 + p.torque * 0.3)
                            };
                            Some(v)
                        })
                        .collect();
                }
                if b.tick >= 1350 {
                    r.stop = Some(Instant::now())
                }
                p
            } else {
                let mut p = r.latest.clone();
                p.t = r.points.len() as f64 / 100.;
                if r.last_sample
                    .is_none_or(|v| v.elapsed() > Duration::from_millis(200))
                {
                    p.rpm = None;
                    p.tail = false;
                    p.extra.fill(None);
                }
                p.meter_valid = false;
                if let Some(m) = &self.meter {
                    let st = m.state.lock().unwrap();
                    if let Some(s) = st
                        .latest
                        .as_ref()
                        .filter(|s| self.epoch.elapsed().as_secs_f64() - s.t < 0.1)
                    {
                        p.torque = s.torque;
                        p.meter_valid=true;
                        p.power = s.power;
                        p.shaft = s.rpm
                    }
                }
                p
            };
            next.push(pt.clone());
            r.points.push(pt.clone());
            if r.armed_stop && r.stop.is_none() {
                if let Some(rpm_val) = pt.rpm.filter(|v| v.is_finite() && v.abs() <= 100.) {
                    if r.bench.is_some() {
                        r.armed_stop = false;
                        r.stop = Some(Instant::now());
                        let _ = app.emit("armed_triggered", rpm_val);
                    } else if let Some(b) = &mut self.bridge {
                        match b.call("stop_run", json!({"confirmed": false})) {
                            Ok(_) => {
                                r.armed_stop = false;
                                r.stop = Some(Instant::now());
                                let _ = app.emit("armed_triggered", rpm_val);
                            }
                            Err(e) => {
                                // 保留 armed_stop 状态以便下一拍重试，并通知前端
                                let _ = app.emit("fault", format!("预约停机下发失败，继续重试 · {e}"));
                            }
                        }
                    }
                }
            }
        }
        if !next.is_empty() {
            let _ = app.emit("samples", next);
        }
        if r.stop
            .is_some_and(|s| s.elapsed() >= Duration::from_millis(205))
        {
            let _ = app.emit("saving", true);
            return self.round.take();
        }
        None
    }
    fn archive(&mut self, r: &mut Round) -> Vec<String> {
        self.last = Some(r.dir.clone());
        let mut errors = vec![];
        if let Some(b) = &mut r.bench {
            if let Err(e) = b.finish(&r.dir, &r.points) {
                errors.push(e)
            }
        } else {
            if let Some(m) = &self.meter {
                let mut st = m.state.lock().unwrap();
                let MeterState { rec, decoder, .. } = &mut *st;
                if let Err(e) = rec.save(
                    &r.dir,
                    r.stop.unwrap().duration_since(self.epoch).as_secs_f64(),
                    decoder,
                ) {
                    errors.push(e.to_string())
                }
            }
            if let Err(e) = replay_save(&r.dir, &r.points) {
                errors.push(e)
            }
            if let Err(e) = self.rpc("export_run", json!({"dir":r.dir})) {
                errors.push(e)
            }
            if let Some(s) = &mut r.scope {
                if let Err(e) = s.capture(&r.dir) {
                    errors.push(e.to_string())
                }
            }
        }
        self.busy = false;
        errors
    }
}
pub type Shared = Arc<Mutex<Host>>;
pub fn start(host: Shared, app: tauri::AppHandle) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(5));
        let mut state = host.lock().unwrap();
        if let Some(mut round) = state.pump(&app) {
            let errors = state.archive(&mut round);
            let _ = app.emit("saved", json!({"dir":round.dir,"errors":errors}));
        }
    });
}

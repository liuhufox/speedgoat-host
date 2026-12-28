use crate::{
    bridge::Bridge,
    dyn200::{Config, Decoder, Recorder, Sample},
    rtm::{Scope, ScopeZeroLive},
    types::{guard, Point},
    Res,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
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
    worker: Option<thread::JoinHandle<()>>,
}

impl Drop for Meter {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::Release);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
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
        let st_bg = state.clone();
        let quit_bg = quit.clone();
        let handle = thread::spawn(move || {
            let mut buf = [0u8; 128];
            while !quit_bg.load(Ordering::Acquire) {
                match serial.read(&mut buf) {
                    Ok(n) => {
                        let mut st = st_bg.lock().unwrap();
                        for s in st.decoder.feed(&buf[..n], epoch.elapsed().as_secs_f64()) {
                            st.rec.push(s.clone());
                            st.latest = Some(s)
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                    Err(e) => {
                        st_bg.lock().unwrap().fault = Some(e.to_string());
                        break;
                    }
                }
            }
        });
        Ok(Self {
            state,
            quit,
            worker: Some(handle),
        })
    }
}

const ZERO_PERIOD: Duration = Duration::from_millis(350);
type ZeroReadings = Vec<(usize, Option<f64>)>;

struct ZeroWorker {
    latest: Arc<Mutex<Option<Res<ZeroReadings>>>>,
    stop: mpsc::Sender<()>,
    worker: Option<thread::JoinHandle<()>>,
}

impl ZeroWorker {
    fn start(mut scope: ScopeZeroLive) -> Self {
        let latest = Arc::new(Mutex::new(None));
        let state = latest.clone();
        let (stop, quit) = mpsc::channel();
        let worker = thread::spawn(move || {
            loop {
                let tick = Instant::now();
                let result = scope.read_means_ma().map_err(|e| e.to_string());
                let failed = result.is_err();
                *state.lock().unwrap() = Some(result);
                if failed || !matches!(
                    quit.recv_timeout(ZERO_PERIOD.saturating_sub(tick.elapsed())),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    break;
                }
            }
            scope.stop();
        });
        Self { latest, stop, worker: Some(worker) }
    }
}

impl Drop for ZeroWorker {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(h) = self.worker.take() {
            let _ = h.join(); // Release :5025 before another probe or capture.
        }
    }
}

struct Round {
    dir: Option<PathBuf>,
    start: Instant,
    stop: Option<Instant>,
    armed_stop: bool,
    save_sg: bool,
    save_dyn: bool,
    save_scope: bool,
    scope: Option<Scope>,
    scope_error: Option<String>,
    latest: Point,
    points: Vec<Point>,
    last_sample: Option<Instant>,
}

fn is_allowed_running_gain(block: &str, name: &str, scalar_only: bool) -> bool {
    let b = block.to_ascii_lowercase();
    let n = name.to_ascii_lowercase();
    let leaf = b.rsplit('/').next().unwrap_or(&b);
    // 严禁运行中触碰底层硬件、测速、保护、状态机工况配方、电流给定生成或编译期电机/母线常量
    if b.starts_with("hardware/")
        || b.contains("state_machine")
        || b.contains("protect")
        || b.contains("encoder")
        || b.contains("speed_meas")
        || b.contains("speed_calc")
        || b.contains("telemetry")
        || b.contains("/id_ref")
        || b.contains("/iq_ref")
        || b.contains("/ref_match")
        || n.starts_with("exp_")
        || leaf.starts_with("exp_")
        || leaf.starts_with("cfg_")
        || leaf.starts_with("v_to_i_scale")
        || matches!(
            n.as_str(),
            "i_max" | "n_wrong_dir_trip_rpm" | "ts_i" | "ts_spd" | "vdc" | "rs" | "ld" | "lq" | "psif" | "p" | "id_set" | "g_iq_ref" | "spd_u_lim"
        )
        || matches!(
            leaf,
            "i_max" | "n_wrong_dir_trip_rpm" | "ts_i" | "ts_spd" | "vdc" | "rs" | "ld" | "lq" | "psif" | "p" | "id_set" | "g_iq_ref" | "spd_u_lim"
        )
    {
        return false;
    }
    if leaf == "pi_speed" && matches!(n.as_str(), "p" | "i") {
        return true;
    }
    if leaf.starts_with("ctrl_param") {
        return true;
    }
    if matches!(
        leaf,
        "kp_spd"
            | "ki_spd"
            | "motion_ff_enable"
            | "kp_id"
            | "ki_id"
            | "kp_iq"
            | "ki_iq"
            | "kd_mpcc"
            | "kq_mpcc"
            | "kff_mpcc"
            | "umax_ratio"
            | "ki_d"
            | "ki_q"
            | "ui_ratio"
    ) {
        return true;
    }
    // 兼容师弟师妹在 CONTROL/SPEED_LOOP 或 CONTROL/CURRENT_LOOP 内自建任意算法（SMC/MPTC/PI）的标量 Constant/Gain 参数
    scalar_only
        && (b.starts_with("control/speed_loop/") || b.starts_with("control/current_loop/"))
        && matches!(n.as_str(), "value" | "gain" | "p" | "i" | "d")
}

pub struct Host {
    epoch: Instant,
    bridge: Option<Bridge>,
    meter: Option<Meter>,
    meter_cfg: Option<(String, Config)>,
    round: Option<Round>,
    pub busy: bool,
    last: Option<PathBuf>,
    notice: Option<String>,
    info: Option<String>,
    last_meter_emit: Instant,
    app: Option<tauri::AppHandle>,
    zero_live: Option<ZeroWorker>,
    last_zero_emit: Instant,
}

impl Host {
    pub fn new() -> Self {
        Self {
            epoch: Instant::now(),
            bridge: None,
            meter: None,
            meter_cfg: None,
            round: None,
            busy: false,
            last: None,
            notice: None,
            info: None,
            last_meter_emit: Instant::now(),
            app: None,
            zero_live: None,
            last_zero_emit: Instant::now(),
        }
    }

    pub fn build_overview_cache(&mut self, dir_in: &std::path::Path, out_file: &std::path::Path) -> Res<()> {
        if self.busy || self.bridge.is_none() {
            return Err("后台 MATLAB 守护进程未空闲".into());
        }
        self.rpc(
            "build_overview_cache",
            json!({
                "dir_in": dir_in.to_string_lossy(),
                "out_file": out_file.to_string_lossy()
            }),
        )?;
        Ok(())
    }

    fn stop_zero_live(&mut self) {
        self.zero_live = None;
    }

    fn scope_stage(&self, payload: Value) {
        if let Some(app) = &self.app {
            let _ = app.emit("scope_stage", payload);
        }
    }

    fn pump_zero(&mut self, app: &tauri::AppHandle) {
        let Some(worker) = &self.zero_live else { return };
        if self.last_zero_emit.elapsed() < ZERO_PERIOD {
            return;
        }
        let sample = worker.latest.lock().unwrap().take();
        let Some(sample) = sample else { return };
        self.last_zero_emit = Instant::now();
        let payload = match sample {
            Ok(values) => {
                let readings: Vec<_> = values.into_iter()
                    .map(|(ch, ma)| json!({"ch": ch, "ma": ma})).collect();
                json!({"active": true, "readings": readings})
            }
            Err(error) => {
                self.stop_zero_live();
                json!({"active": false, "error": error})
            }
        };
        let _ = app.emit("scope_zero_live", payload);
    }

    pub fn shutdown_all(&mut self) {
        self.stop_zero_live();
        self.meter = None;
        self.meter_cfg = None;
        if let Some(mut b) = self.bridge.take() {
            let _ = b.shutdown();
        }
    }

    fn meter_is_locked(&self) -> bool {
        let Some(m) = &self.meter else {
            return false;
        };
        let st = m.state.lock().unwrap();
        st.fault.is_none()
            && st.decoder.locked
            && st
                .latest
                .as_ref()
                .is_some_and(|s| self.epoch.elapsed().as_secs_f64() - s.t <= 2.0)
    }

    fn try_wait_meter_ready(&self, wait: Duration) -> bool {
        if self.meter.is_none() {
            return false;
        }
        let t0 = Instant::now();
        while t0.elapsed() < wait {
            if self.meter_is_locked() {
                return true;
            }
            thread::sleep(Duration::from_millis(30));
        }
        self.meter_is_locked()
    }

    fn rpc(&mut self, cmd: &str, q: Value) -> Res<Value> {
        self.bridge
            .as_mut()
            .ok_or("未连接 TargetPC1")?
            .call(cmd, q)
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
                    self.bridge = Some(Bridge::connect()?);
                }
                match self.rpc("status", q) {
                    Ok(v) => Ok(v),
                    Err(e) => {
                        if let Some(mut b) = self.bridge.take() {
                            let _ = b.shutdown();
                        }
                        Err(e)
                    }
                }
            }
            "disconnect" => {
                if self.busy || self.round.is_some() {
                    return Err("运行或归档期间禁止断开连接，请先安全停机".into());
                }
                if let Some(b) = &mut self.bridge {
                    let _ = b.shutdown();
                }
                self.bridge = None;
                self.round = None;
                self.busy = false;
                Ok(json!(true))
            }
            "inspect_model" | "build_model" | "load_app" | "status" | "get_params" | "set_stop_time" => {
                self.rpc(cmd, q)
            }
            "set_param" => {
                if self.busy {
                    let blk = q["block"].as_str().unwrap_or("");
                    let pname = q["name"].as_str().unwrap_or("");
                    let is_scalar = q["value"].as_array().is_some_and(|a| a.len() == 1);
                    if q["allow_running_gain"] != true || !is_allowed_running_gain(blk, pname, is_scalar) {
                        return Err(format!(
                            "后端防呆拦截：运行中仅允许修改控制器增益，禁止修改 {blk}/{pname}"
                        ));
                    }
                }
                self.rpc(cmd, q)
            }
            "scope_zero_start" | "scope_zero_stop" => {
                if self.round.is_some() {
                    return Err("实验期间禁止实时调零".into());
                }
                self.stop_zero_live();
                if cmd == "scope_zero_start" {
                    let addr = q["addr"].as_str().unwrap_or("").trim().parse()
                        .map_err(|_| "示波器地址格式无效")?;
                    let channels = serde_json::from_value(q["scope_channels"].clone())
                        .map_err(|e| e.to_string())?;
                    let gains = serde_json::from_value(q["gain"].clone())
                        .map_err(|e| e.to_string())?;
                    let live = ScopeZeroLive::start(addr, channels, gains).map_err(|e| e.to_string())?;
                    self.last_zero_emit = Instant::now();
                    self.zero_live = Some(ZeroWorker::start(live));
                }
                Ok(json!({"ok": true}))
            }
            "probe_scope" => {
                self.stop_zero_live();
                let addr_str = q["addr"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("192.168.8.2:5025");
                let addr: std::net::SocketAddr = addr_str
                    .parse()
                    .map_err(|_| format!("示波器地址格式无效：{addr_str}"))?;
                let idn = Scope::probe(addr).map_err(|e| format!("无法连接示波器 ({addr_str})：{e}"))?;
                Ok(json!({ "idn": idn }))
            }
            "meter" => {
                self.meter = None;
                self.meter_cfg = None;
                if let Some(port) = q["port"].as_str().filter(|s| !s.is_empty()) {
                    let cfg: Config =
                        serde_json::from_value(q["cfg"].clone()).map_err(|e| e.to_string())?;
                    self.meter = Some(Meter::open(self.epoch, port, cfg)?);
                    self.meter_cfg = Some((port.to_owned(), cfg));
                }
                Ok(json!(true))
            }
            "start" => {
                self.stop_zero_live();
                let save_sg = q["save_sg"] == true;
                let save_dyn = q["save_dyn"] == true;
                let save_scope = q["save_scope"] == true;

                let effective_save_dyn = if save_dyn {
                    if self.try_wait_meter_ready(Duration::from_millis(600)) {
                        true
                    } else {
                        if self.meter.is_some() {
                            self.info = Some(
                                "提示：DYN-200 串口当前无传感器数据（24V 未上电或空载），本轮自动跳过扭矩存盘并直接运行"
                                    .into(),
                            );
                        }
                        false
                    }
                } else {
                    false
                };

                let mut cfg_q = q.clone();
                cfg_q["record_files"] = json!(save_sg);
                self.rpc("configure_scopes", cfg_q)?;

                let mut scope = None;
                if save_scope {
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
                    let mut s =
                        Scope::connect(addr, channels, gains).map_err(|e| e.to_string())?;
                    self.scope_stage(json!({"stage":"arming","text":"示波器：正在配置通道并测静态零点…"}));
                    let zeros = s.arm().map_err(|e| e.to_string())?;
                    let summary = zeros.iter().map(|(ch, ma)| format!("CH{ch} {ma:+.1} mA"))
                        .collect::<Vec<_>>().join(" / ");
                    let warn = zeros.iter().any(|(_, ma)| ma.abs() > 200.);
                    let hint = if warn { " · 零漂超过 200 mA，请检查探头调零" } else { "" };
                    self.scope_stage(json!({"stage":"armed", "zeros":zeros, "warn":warn,
                        "text": format!("示波器：静态零点 {summary}{hint}")}));
                    scope = Some(s);
                }

                let need_dir = save_sg || (effective_save_dyn && self.meter.is_some()) || save_scope;
                let dir = if need_dir {
                    let root = q["custom_save_dir"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .map(PathBuf::from)
                        .or_else(|| {
                            q["model_dir"]
                                .as_str()
                                .filter(|s| !s.trim().is_empty())
                                .map(|m| PathBuf::from(m).join("file_scopes"))
                        })
                        .unwrap_or_else(|| default.join("file_scopes"));
                    let raw_tag = q["model_name"].as_str().unwrap_or("run");
                    let model_tag: String = raw_tag
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                        .take(48)
                        .collect();
                    let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
                    let base_name = if model_tag.is_empty() {
                        stamp
                    } else {
                        format!("{stamp}_{model_tag}")
                    };
                    let mut d = root.join(&base_name);
                    let mut suffix = 2u32;
                    while d.exists() {
                        d = root.join(format!("{base_name}_{suffix}"));
                        suffix += 1;
                    }
                    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
                    Some(d)
                } else {
                    None
                };

                let start_rpc_q = if let Some(st) = q
                    .get("stop_time")
                    .and_then(|v| v.as_f64())
                    .filter(|v| v.is_finite() && *v > 0.0)
                {
                    json!({ "stop_time": st })
                } else {
                    json!({})
                };
                self.rpc("start_run", start_rpc_q)?;
                let start = Instant::now();
                let mut scope_error = None;
                if let Some(s) = &mut scope {
                    if let Err(e) = s.fire() {
                        let msg = format!("目标已启动，示波器 *TRG 失败 · {e}");
                        self.notice = Some(msg.clone());
                        scope_error = Some(msg);
                        scope = None;
                        self.scope_stage(json!({"stage":"error","text":"示波器：录波触发失败","warn":true}));
                    } else {
                        self.scope_stage(json!({"stage":"recording","text":"示波器：已触发录波 (20 s)"}));
                    }
                }
                if effective_save_dyn {
                    if let Some(m) = &self.meter {
                        m.state
                            .lock()
                            .unwrap()
                            .rec
                            .start(start.duration_since(self.epoch).as_secs_f64())
                    }
                }

                self.round = Some(Round {
                    dir: dir.clone(),
                    start,
                    stop: None,
                    armed_stop: false,
                    save_sg,
                    save_dyn: effective_save_dyn,
                    save_scope,
                    scope,
                    scope_error,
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
                    let (is_stopping, cur_rpm, cur_tail) = {
                        let r = self.round.as_ref().unwrap();
                        (r.stop.is_some(), r.latest.rpm, r.latest.tail)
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
                    guard(cur_rpm, cur_tail, confirmed)?;
                    self.rpc("stop_run", json!({"confirmed": confirmed}))?;
                    let r = self.round.as_mut().unwrap();
                    r.armed_stop = false;
                    r.stop = Some(Instant::now());
                    Ok(json!({"stopped": true, "had_round": true}))
                } else if self.bridge.is_some() {
                    self.rpc("stop_run", json!({"confirmed": confirmed}))?;
                    self.busy = false;
                    Ok(json!({"stopped": true, "had_round": false}))
                } else {
                    Err("无运行中的批次".into())
                }
            }
            "retry_export" => {
                let path = self.last.as_ref().ok_or("缺少批次")?.clone();
                self.rpc("export_run", json!({"dir": path}))
            }
            _ => Err("未知指令".into()),
        }
    }

    fn pump(&mut self, app: &tauri::AppHandle) -> Option<Round> {
        self.pump_zero(app);
        if let Some(e) = self.notice.take() {
            let _ = app.emit("fault", e);
        }
        if let Some(m) = self.info.take() {
            let _ = app.emit("info", m);
        }
        let mut next = vec![];
        let mut link_lost = false;
        if let Some(b) = &mut self.bridge {
            while let Some(msg) = b.poll() {
                if msg["event"] == "fault" {
                    let err_s = msg["error"].as_str().unwrap_or("");
                    let _ = app.emit("fault", err_s);
                    if err_s.contains("已断开") {
                        link_lost = true;
                    }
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
                        r.latest.tail = msg["tail"] == true;
                        r.latest.qpc_s = msg["qpc_s"].as_f64();
                        r.latest.exec_t = msg["exec_t"].as_f64();
                        r.latest.stop_t = msg["stop_t"].as_f64();
                        r.last_sample = Some(Instant::now());
                        r.latest.extra = msg["values"]
                            .as_array()
                            .map(|a| a.iter().map(|v| v.as_f64()).collect())
                            .unwrap_or_default();
                    }
                }
            }
        }
        if link_lost {
            self.bridge = None;
            self.round = None;
            self.busy = false;
            return None;
        }
        let meter_fault = self
            .meter
            .as_ref()
            .and_then(|m| m.state.lock().unwrap().fault.take());
        if let Some(e) = meter_fault {
            self.meter = None;
            self.meter_cfg = None;
            let _ = app.emit("meter_lost", true);
            let _ = app.emit("fault", format!("DYN-200 连接已断开 · {e}"));
        } else if let Some(m) = &self.meter {
            let st = m.state.lock().unwrap();
            // 未运行实验时也每 100 ms 向 HUD 推送 DYN-200 实时读数，连上串口即刻可见
            if self.round.is_none() && self.last_meter_emit.elapsed() >= Duration::from_millis(100)
            {
                self.last_meter_emit = Instant::now();
                if let Some(s) = st
                    .latest
                    .as_ref()
                    .filter(|s| self.epoch.elapsed().as_secs_f64() - s.t < 2.0)
                {
                    let _ = app.emit(
                        "meter_live",
                        json!({"torque": s.torque, "valid": true}),
                    );
                }
            }
        }

        let r = self.round.as_mut()?;
        let end = r
            .stop
            .unwrap_or_else(Instant::now)
            .duration_since(r.start)
            .as_secs_f64();
        while r.stop.is_none() && (r.points.len() as f64) * 0.015 <= end {
            let mut p = r.latest.clone();
            p.t = r.points.len() as f64 * 0.015;
            if r.last_sample
                .is_none_or(|v| v.elapsed() > Duration::from_millis(250))
            {
                p.rpm = None;
                p.tail = false;
                p.exec_t = None;
                p.stop_t = None;
                p.extra.fill(None);
            }
            p.meter_valid = false;
            if let Some(m) = &self.meter {
                let st = m.state.lock().unwrap();
                if let Some(s) = st
                    .latest
                    .as_ref()
                    .filter(|s| self.epoch.elapsed().as_secs_f64() - s.t < 2.0)
                {
                    p.torque = s.torque;
                    p.meter_valid = true;
                }
            }
            next.push(p.clone());
            r.points.push(p.clone());

            if r.armed_stop && r.stop.is_none() {
                if let Some(rpm_val) = p.rpm.filter(|v| v.is_finite() && v.abs() <= 100.) {
                    if let Some(b) = &mut self.bridge {
                        match b.call("stop_run", json!({"confirmed": false})) {
                            Ok(_) => {
                                r.armed_stop = false;
                                r.stop = Some(Instant::now());
                                let _ = app.emit("armed_triggered", rpm_val);
                            }
                            Err(e) => {
                                let _ = app.emit(
                                    "fault",
                                    format!("预约停机下发失败，继续重试 · {e}"),
                                );
                            }
                        }
                    }
                }
            }
        }
        if !next.is_empty() {
            let _ = app.emit("samples", next);
        }
        let need_tail_wait = r.save_dyn && self.meter.is_some();
        let wait_ms = if need_tail_wait { 205 } else { 20 };
        if r.stop
            .is_some_and(|s| s.elapsed() >= Duration::from_millis(wait_ms))
        {
            if r.dir.is_some() {
                let _ = app.emit("saving", true);
            }
            return self.round.take();
        }
        None
    }

    fn archive(&mut self, r: &mut Round) -> (Option<PathBuf>, Vec<String>) {
        let mut errors = vec![];
        if let Some(dir) = r.dir.clone() {
            self.last = Some(dir.clone());
            if r.save_dyn {
                if let Some(m) = &self.meter {
                    let mut st = m.state.lock().unwrap();
                    let MeterState { rec, decoder, .. } = &mut *st;
                    if let Err(e) = rec.save(
                        &dir,
                        r.stop.unwrap().duration_since(self.epoch).as_secs_f64(),
                        decoder,
                    ) {
                        errors.push(e.to_string())
                    }
                }
            }
            if r.save_sg {
                if let Err(e) = self.rpc("export_run", json!({"dir": dir})) {
                    errors.push(e)
                }
            }
            if r.save_scope {
                if let Some(err) = r.scope_error.take() {
                    errors.push(err);
                }
                if let Some(s) = &mut r.scope {
                    match s.capture(&dir, |text| {
                        let stage = if text.contains("等待") { "waiting" } else { "reading" };
                        self.scope_stage(json!({"stage":stage, "text":text}));
                    }) {
                        Ok(clips) => {
                            let warnings = clips.iter().filter(|(_, ratio)| *ratio > 1e-5)
                                .map(|(ch, ratio)| format!("CH{ch} {:.4}%", ratio * 100.))
                                .collect::<Vec<_>>();
                            if warnings.is_empty() {
                                self.scope_stage(json!({"stage":"done", "text":"示波器：波形已保存", "clips":clips}));
                            } else {
                                self.scope_stage(json!({"stage":"clip_warn", "warn":true, "clips":clips,
                                    "text":format!("示波器：检测到削顶 {} · data.mat 已保存", warnings.join(" / "))}));
                            }
                        }
                        Err(e) => {
                            self.scope_stage(json!({"stage":"error","text":format!("示波器：录波归档失败 · {e}"),"warn":true}));
                            errors.push(e.to_string());
                        }
                    }
                }
            }
            self.busy = false;
            (Some(dir), errors)
        } else {
            self.busy = false;
            (None, errors)
        }
    }
}

pub type Shared = Arc<Mutex<Host>>;

#[cfg(test)]
#[test]
fn zero_session_handover() {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        // Process only one connection at a time, like a single-client instrument.
        let mut sessions = vec![];
        for socket in listener.incoming().take(6) {
            let mut stream = socket.unwrap();
            let mut commands = vec![];
            for line in BufReader::new(stream.try_clone().unwrap()).lines() {
                let cmd = line.unwrap();
                match cmd.as_str() {
                    "*IDN?" => writeln!(stream, "R&S,RTM2054").unwrap(),
                    "CHAN2:COUP?" => writeln!(stream, "DCL").unwrap(),
                    "SYST:ERR?" => writeln!(stream, "0,OK").unwrap(),
                    "MEAS1:RES? MEAN" => writeln!(stream, "0.0125").unwrap(),
                    _ => {}
                }
                commands.push(cmd);
            }
            sessions.push(commands);
        }
        sessions
    });
    let mut host = Host::new();
    let cfg = json!({"addr":addr,"scope_channels":[2],"gain":[100]});
    let command = |h: &mut Host, name| h.command(name, cfg.clone(), PathBuf::new());
    host.busy = true;
    assert!(command(&mut host, "scope_zero_start").is_err());
    assert!(command(&mut host, "scope_zero_stop").is_err());
    host.busy = false;
    command(&mut host, "scope_zero_start").unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let result = host.zero_live.as_ref().unwrap().latest.lock().unwrap().take();
        if let Some(values) = result {
            assert_eq!(values.unwrap(), [(2, Some(12.5))]);
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    command(&mut host, "scope_zero_start").unwrap();
    command(&mut host, "probe_scope").unwrap();
    assert!(host.zero_live.is_none());
    command(&mut host, "scope_zero_start").unwrap();
    assert!(command(&mut host, "start").is_err()); // No TargetPC1 bridge.
    assert!(host.zero_live.is_none());
    command(&mut host, "scope_zero_start").unwrap();
    command(&mut host, "scope_zero_stop").unwrap();
    assert!(host.zero_live.is_none());
    command(&mut host, "scope_zero_start").unwrap();
    host.shutdown_all();
    assert!(host.zero_live.is_none());
    for (i, log) in server.join().unwrap().iter().enumerate() {
        if i == 2 {
            assert_eq!(log, &["*IDN?"]);
        } else {
            assert_eq!(log.last().unwrap(), "STOP");
        }
    }
}

#[cfg(test)]
#[test]
fn running_gain_allows_custom_student_algo_blocks_safety() {
    assert!(is_allowed_running_gain("CONTROL/CURRENT_LOOP/kp_id", "Value", true));
    assert!(is_allowed_running_gain("CONTROL/CURRENT_LOOP/ki_iq", "Value", true));
    assert!(is_allowed_running_gain("CONTROL/CURRENT_LOOP/SMC/c_smc", "Value", true));
    assert!(is_allowed_running_gain("CONTROL/SPEED_LOOP/k_mptc", "Gain", true));
    assert!(!is_allowed_running_gain("CONTROL/CURRENT_LOOP/SMC/c_smc", "Value", false));
    assert!(!is_allowed_running_gain("CONTROL/STATE_MACHINE/EXP_SPEED_RPM", "Value", true));
    assert!(!is_allowed_running_gain("CONTROL/CURRENT_LOOP/Vdc", "Value", true));
    assert!(!is_allowed_running_gain("HARDWARE/PROTECT/I_MAX", "Value", true));
}

#[cfg(test)]
#[test]
#[ignore]
fn live_bench_e2e_verify() {
    let tmp = std::env::temp_dir().join("sg-live-verify");
    let mut host = Host::new();

    // 阶段 A：DYN-200 COM8 连续 5 轮开合压测（传感器上电时锁帧解码，总线静默时验证持续读取零错误 31）
    let cfg = json!({"baud": 19200, "mode": 3, "td": 2});
    for cycle in 1..=5 {
        host.command("meter", json!({"port": "COM8", "cfg": cfg}), tmp.clone())
            .unwrap_or_else(|e| panic!("DYN-200 cycle {cycle} open failed: {e}"));
        let t0 = Instant::now();
        let mut got = None;
        while t0.elapsed() < Duration::from_millis(350) {
            if let Some(m) = &host.meter {
                let st = m.state.lock().unwrap();
                if let Some(f) = &st.fault {
                    panic!("DYN-200 cycle {cycle} read fault: {f}");
                }
                if st.decoder.locked {
                    if let Some(s) = &st.latest {
                        got = Some(s.torque);
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(20));
        }
        if let Some(tq) = got {
            println!("LIVE_DYN200_CYCLE_{cycle}=OK_LOCKED torque={tq:.2}Nm");
        } else {
            println!("LIVE_DYN200_CYCLE_{cycle}=OK_OPEN_ZERO_FAULT (RS485 bus silent)");
        }
        host.command("meter", json!({"port": "", "cfg": cfg}), tmp.clone())
            .expect("DYN-200 disconnect failed");
        thread::sleep(Duration::from_millis(100));
    }

    // 阶段 B：保持 DYN-200 在线，验证三设备独立性 + Speedgoat TargetPC1 控制面全链路（严禁 start_run）
    host.command("meter", json!({"port": "COM8", "cfg": cfg}), tmp.clone())
        .expect("DYN-200 cycle 6 open failed");
    thread::sleep(Duration::from_millis(150));
    if let Some(m) = &host.meter {
        let st_m = m.state.lock().unwrap();
        assert!(st_m.fault.is_none(), "DYN-200 cycle 6 fault: {:?}", st_m.fault);
    }

    let st = host
        .command("connect", json!({}), tmp.clone())
        .expect("TargetPC1 connect #1 failed");
    println!("LIVE_SG_CONNECT_1={st}");
    let mdl_path = r"C:\Users\18313\Desktop\Speedgoat_Kit\normal_demo\normal_demo.slx";
    let ir = host
        .command("inspect_model", json!({"path": mdl_path}), tmp.clone())
        .expect("inspect_model failed");
    println!("LIVE_SG_INSPECT=ok loaded={}", ir["loaded"]);
    let lr = host
        .command("load_app", json!({}), tmp.clone())
        .expect("load_app failed");
    println!("LIVE_SG_LOAD_APP={lr}");
    assert_eq!(lr["loaded"], true);
    assert_eq!(lr["target_app"], "normal_demo");
    let pr = host
        .command("get_params", json!({"indices": [1, 2, 3, 4, 5, 6]}), tmp.clone())
        .expect("get_params failed");
    println!("LIVE_SG_GET_PARAMS={pr}");
    let v1 = pr["values"][0].clone();
    let sp = host
        .command("set_param", json!({"index": 1, "value": v1}), tmp.clone())
        .expect("set_param round-trip failed");
    assert_eq!(sp["verified"], true);
    println!("LIVE_SG_SET_PARAM={sp}");
    let tr = host
        .command("set_stop_time", json!({"stop_time": 25.1}), tmp.clone())
        .expect("set_stop_time failed");
    println!("LIVE_SG_SET_STOP_TIME={tr}");
    let sr = host
        .rpc(
            "configure_scopes",
            json!({
                "record_files": true,
                "speed": "HARDWARE/BRIDGE/TELEMETRY_UNPACK/n_meas",
                "tail": "",
                "signals": ["HARDWARE/BRIDGE/TELEMETRY_UNPACK/n_meas", "HARDWARE/BRIDGE/TELEMETRY_UNPACK/iq_meas"]
            }),
        )
        .expect("configure_scopes (record_files=true) failed");
    println!("LIVE_SG_CONFIG_SCOPES={sr}");
    let sr_off = host
        .rpc(
            "configure_scopes",
            json!({
                "record_files": false,
                "speed": "HARDWARE/BRIDGE/TELEMETRY_UNPACK/n_meas",
                "tail": "",
                "signals": ["HARDWARE/BRIDGE/TELEMETRY_UNPACK/n_meas", "HARDWARE/BRIDGE/TELEMETRY_UNPACK/iq_meas"]
            }),
        )
        .expect("configure_scopes (record_files=false) failed");
    println!("LIVE_SG_CLEAR_SCOPES={sr_off}");
    host.command("disconnect", json!({}), tmp.clone())
        .expect("TargetPC1 disconnect #1 failed");
    println!("LIVE_SG_DISCONNECT_1=OK");

    // 验证断开 TargetPC1 后 DYN-200 仍然独立在线且零错误
    {
        let m = host
            .meter
            .as_ref()
            .expect("DYN-200 was unexpectedly dropped on TargetPC1 disconnect");
        let st_m = m.state.lock().unwrap();
        assert!(st_m.fault.is_none(), "DYN-200 faulted: {:?}", st_m.fault);
        println!("LIVE_DYN200_INDEPENDENT_AFTER_SG_DISCONNECT=OK locked={}", st_m.decoder.locked);
    }
    host.command("meter", json!({"port": "", "cfg": cfg}), tmp.clone())
        .expect("DYN-200 final disconnect failed");

    // 阶段 C：TargetPC1 已加载 normal_demo (stopped 状态) 二次重连测试
    let st2 = host
        .command("connect", json!({}), tmp.clone())
        .expect("TargetPC1 connect #2 failed");
    println!("LIVE_SG_CONNECT_2={st2}");
    assert_eq!(st2["target_app"], "normal_demo");
    let ir2 = host
        .command("inspect_model", json!({"path": mdl_path}), tmp.clone())
        .expect("inspect_model #2 failed");
    assert_eq!(ir2["loaded"], true);
    let pr2 = host
        .command("get_params", json!({"indices": [1, 2]}), tmp.clone())
        .expect("get_params #2 failed");
    println!("LIVE_SG_GET_PARAMS_2={pr2}");
    host.command("disconnect", json!({}), tmp.clone())
        .expect("TargetPC1 disconnect #2 failed");
    println!("LIVE_SG_DISCONNECT_2=OK");
    println!("ALL_LIVE_BENCH_TESTS_PASSED=TRUE");
}

#[cfg(test)]
#[test]
#[ignore]
fn live_bench_full_run_verify() {
    let tmp = std::env::temp_dir().join("sg-live-full-run");
    let mut host = Host::new();

    // 1. 自动查找首个 USB 串口（兼容 COM8 / COM10）
    let mut ports = serialport::available_ports().expect("enumerate ports failed");
    ports.retain(|p| matches!(p.port_type, serialport::SerialPortType::UsbPort(_)));
    let dyn_port = ports
        .first()
        .expect("未检测到任何 USB 串口，请确认 DYN-200 USB 线已插好")
        .port_name
        .clone();
    println!("LIVE_RUN_DYN_PORT={dyn_port}");

    let cfg = json!({"baud": 19200, "mode": 3, "td": 2});
    host.command("meter", json!({"port": dyn_port, "cfg": cfg}), tmp.clone())
        .expect("DYN-200 open failed");
    let t_lock = Instant::now();
    let mut dyn_locked = false;
    while t_lock.elapsed() < Duration::from_millis(800) {
        if let Some(m) = &host.meter {
            let st = m.state.lock().unwrap();
            if let Some(f) = &st.fault {
                panic!("DYN-200 fault: {f}");
            }
            if st.decoder.locked {
                dyn_locked = true;
                if let Some(s) = &st.latest {
                    println!(
                        "LIVE_RUN_DYN_LOCKED torque={:.2}Nm",
                        s.torque
                    );
                }
                break;
            }
        }
        thread::sleep(Duration::from_millis(30));
    }
    println!("LIVE_RUN_DYN_OPEN_OK port={dyn_port} locked={dyn_locked}");

    // 2. 连接 TargetPC1 并加载 normal_demo 默认空载配方 [200, 500, 0]
    let st = host
        .command("connect", json!({}), tmp.clone())
        .expect("TargetPC1 connect failed");
    println!("LIVE_RUN_SG_CONNECT={st}");
    let mdl_dir = r"C:\Users\18313\Desktop\Speedgoat_Kit\normal_demo";
    let mdl_path = r"C:\Users\18313\Desktop\Speedgoat_Kit\normal_demo\normal_demo.slx";
    host.command("inspect_model", json!({"path": mdl_path}), tmp.clone())
        .expect("inspect_model failed");
    let lr = host
        .command("load_app", json!({}), tmp.clone())
        .expect("load_app failed");
    println!("LIVE_RUN_SG_LOAD={lr}");
    assert_eq!(lr["loaded"], true);

    // 3. 启动真实实验（同时勾选 Speedgoat 10kHz + DYN-200 保存）
    let dir_val = host
        .command(
            "start",
            json!({
                "model_dir": mdl_dir,
                "model_name": "normal_demo",
                "custom_save_dir": null,
                "save_sg": true,
                "save_dyn": true,
                "save_scope": false,
                "speed": "HARDWARE/BRIDGE/TELEMETRY_UNPACK/n_meas",
                "tail": "",
                "signals": [
                    "HARDWARE/BRIDGE/TELEMETRY_UNPACK/n_meas",
                    "HARDWARE/BRIDGE/TELEMETRY_UNPACK/id_meas",
                    "HARDWARE/BRIDGE/TELEMETRY_UNPACK/iq_meas"
                ],
                "stop_time": 25.0667
            }),
            tmp.clone(),
        )
        .expect("start experiment failed");
    println!("LIVE_RUN_STARTED dir={dir_val}");

    // 4. 轮询实时遥测直到目标机自然跑完配方停机（绝不在 >100 rpm 强停）
    let t_run = Instant::now();
    let mut last_print = Instant::now();
    let mut max_rpm = 0.0_f64;
    let mut last_rpm = 0.0_f64;
    let mut sample_events = 0usize;
    let mut stopped = false;
    while t_run.elapsed() < Duration::from_secs(42) {
        if let Some(b) = &mut host.bridge {
            while let Some(msg) = b.poll() {
                if msg["event"] == "stopped" {
                    stopped = true;
                    println!("LIVE_RUN_STOPPED_EVENT={msg}");
                } else if msg["event"] == "fault" {
                    panic!("TargetPC1 fault during run: {msg}");
                } else if msg["event"] == "sample" {
                    sample_events += 1;
                    if let Some(rpm) = msg["rpm"].as_f64().filter(|v| v.is_finite()) {
                        last_rpm = rpm;
                        if rpm.abs() > max_rpm {
                            max_rpm = rpm.abs();
                        }
                    }
                    if last_print.elapsed() >= Duration::from_secs(2) {
                        last_print = Instant::now();
                        let tq = host
                            .meter
                            .as_ref()
                            .and_then(|m| m.state.lock().unwrap().latest.clone())
                            .map(|s| s.torque)
                            .unwrap_or(f64::NAN);
                        println!(
                            "LIVE_RUN_TICK t={:.1}s exec_t={:?} n_meas={:.1}rpm dyn_tq={:.2}Nm",
                            t_run.elapsed().as_secs_f64(),
                            msg["exec_t"].as_f64(),
                            last_rpm,
                            tq
                        );
                    }
                }
            }
        }
        if stopped {
            break;
        }
        thread::sleep(Duration::from_millis(15));
    }
    assert!(
        stopped,
        "Run did not self-stop within 42s (last_rpm={last_rpm:.1})"
    );

    // 5. 尾段等待 250 ms 并归档导出 Speedgoat + DYN-200
    if let Some(r) = host.round.as_mut() {
        r.stop = Some(Instant::now());
    }
    thread::sleep(Duration::from_millis(250));
    let mut round = host.round.take().expect("missing active round");
    let (saved_dir, errors) = host.archive(&mut round);
    println!("LIVE_RUN_ARCHIVE dir={saved_dir:?} errors={errors:?}");
    assert!(errors.is_empty(), "Archive errors: {errors:?}");
    let out_dir = saved_dir.expect("expected saved directory");
    let irq_mat = out_dir.join("irq_10k.mat");
    assert!(irq_mat.exists(), "missing irq_10k.mat");
    let irq_len = fs::metadata(&irq_mat).unwrap().len();
    assert!(irq_len > 100_000, "irq_10k.mat too small: {irq_len}");

    let folder_name = out_dir.file_name().unwrap().to_string_lossy();
    let dyn_csv = out_dir.join(format!("{folder_name}_扭矩记录.csv"));
    let csv_lines = if dyn_locked {
        assert!(dyn_csv.exists(), "missing DYN-200 CSV: {}", dyn_csv.display());
        let n = fs::read_to_string(&dyn_csv).unwrap().lines().count();
        assert!(n > 50, "DYN-200 CSV too few rows: {n}");
        n
    } else {
        0
    };
    println!(
        "LIVE_RUN_VERIFIED max_rpm={max_rpm:.1} samples={sample_events} irq_bytes={irq_len} dyn_locked={dyn_locked} dyn_csv_lines={csv_lines} dir={}",
        out_dir.display()
    );

    host.command("disconnect", json!({}), tmp.clone())
        .expect("disconnect failed");
    host.command("meter", json!({"port": "", "cfg": cfg}), tmp.clone())
        .expect("meter close failed");
    thread::sleep(Duration::from_millis(120));
    // 验证实车实验结束后再次开关 COM8 依然零错误 31
    host.command("meter", json!({"port": dyn_port, "cfg": cfg}), tmp.clone())
        .expect("DYN-200 post-run reopen failed");
    thread::sleep(Duration::from_millis(120));
    host.command("meter", json!({"port": "", "cfg": cfg}), tmp.clone())
        .expect("DYN-200 post-run close failed");
    println!("LIVE_FULL_RUN_ALL_PASSED=TRUE");
}

pub fn start(host: Shared, app: tauri::AppHandle) {
    host.lock().unwrap().app = Some(app.clone());
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(5));
        let mut state = host.lock().unwrap();
        if let Some(mut round) = state.pump(&app) {
            let (dir, errors) = state.archive(&mut round);
            let _ = app.emit(
                "saved",
                json!({"dir": dir, "saved_any": dir.is_some(), "errors": errors}),
            );
        }
    });
}

use crate::Res;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs,
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    os::windows::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};
const MATLAB: &str = r"C:\Program Files\Polyspace\R2019a\bin\matlab.exe";
const DRIVER: [(&str, &str); 6] = [
    (
        "sg_daemon.m",
        include_str!("../../matlab_driver/sg_daemon.m"),
    ),
    (
        "sg_mock_target.m",
        include_str!("../../matlab_driver/sg_mock_target.m"),
    ),
    (
        "sg_parse_model_meta.m",
        include_str!("../../matlab_driver/sg_parse_model_meta.m"),
    ),
    (
        "sg_configure.m",
        include_str!("../../matlab_driver/sg_configure.m"),
    ),
    (
        "sg_scope_export.m",
        include_str!("../../matlab_driver/sg_scope_export.m"),
    ),
    (
        "sg_unpack_irq.m",
        include_str!("../../matlab_driver/sg_unpack_irq.m"),
    ),
];
pub struct Bridge {
    child: Child,
    socket: TcpStream,
    token: String,
    events: Receiver<Value>,
    pending: VecDeque<Value>,
    id: u64,
}
fn session() -> Res<String> {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(h: usize, buf: *mut u8, len: u32, flags: u32) -> i32;
    }
    let mut bytes = [0u8; 24];
    // The system provider writes exactly the supplied buffer length.
    if unsafe { BCryptGenRandom(0, bytes.as_mut_ptr(), bytes.len() as u32, 2) } != 0 {
        return Err("会话初始化失败".into());
    }
    Ok(bytes.iter().map(|x| format!("{x:02x}")).collect())
}
impl Bridge {
    pub fn connect(mock: bool) -> Res<Self> {
        let token = session()?;
        let dir = std::env::temp_dir().join(format!(
            "SGHost-{}-{}",
            std::process::id(),
            chrono::Local::now().timestamp_millis()
        ));
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        for (name, body) in DRIVER {
            fs::write(dir.join(name), body).map_err(|e| e.to_string())?
        }
        let port = TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .map_err(|e| e.to_string())?
            .port();
        let call = format!(
            "cd('{}');sg_daemon({},'{}')",
            dir.to_string_lossy().replace('\'', "''"),
            port,
            if mock { "mock" } else { "real" }
        );
        let log = fs::File::create(dir.join("daemon.log")).map_err(|e| e.to_string())?;
        let mut child = Command::new(MATLAB)
            .args(["-wait", "-batch", &call])
            .current_dir(&dir)
            .env("SG_SESSION", &token)
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stderr(log.try_clone().map_err(|e| e.to_string())?)
            .stdout(log)
            .spawn()
            .map_err(|e| e.to_string())?;
        let start = Instant::now();
        let socket = loop {
            if let Ok(s) = TcpStream::connect_timeout(
                &([127, 0, 0, 1], port).into(),
                Duration::from_millis(200),
            ) {
                break s;
            }
            if child.try_wait().map_err(|e| e.to_string())?.is_some()
                || start.elapsed().as_secs() > 100
            {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("R2019a 启动失败 · {}\\daemon.log", dir.display()));
            }
            thread::sleep(Duration::from_millis(100));
        };
        socket.set_nodelay(true).map_err(|e| e.to_string())?;
        let rx = socket.try_clone().map_err(|e| e.to_string())?;
        let (tx, events) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(rx).lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    if v["event"] != "alive" && tx.send(v).is_err() {
                        break;
                    }
                }
            }
            let _ = tx.send(json!({"event":"fault","error":"R2019a 连接已断开"}));
        });
        let mut b = Self {
            child,
            socket,
            token,
            events,
            pending: VecDeque::new(),
            id: 0,
        };
        b.call("ping", json!({}))?;
        Ok(b)
    }
    pub fn poll(&mut self) -> Option<Value> {
        self.pending
            .pop_front()
            .or_else(|| self.events.try_recv().ok())
    }
    pub fn call(&mut self, cmd: &str, mut q: Value) -> Res<Value> {
        self.id += 1;
        q["token"] = json!(self.token);
        q["id"] = json!(self.id);
        q["cmd"] = json!(cmd);
        writeln!(self.socket, "{q}").map_err(|e| e.to_string())?;
        let deadline = Instant::now()
            + Duration::from_secs(match cmd {
                "build_model" => 1200,
                "export_run" | "load_app" => 240,
                _ => 40,
            });
        loop {
            let v = self
                .events
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .map_err(|_| format!("{cmd} 无应答，请核对目标机状态"))?;
            if v["id"] == self.id {
                if v["ok"] == true {
                    return Ok(v);
                }
                return Err(v["error"].as_str().unwrap_or("R2019a 命令失败").to_owned());
            }
            if v.get("event").is_some() {
                self.pending.push_back(v)
            }
        }
    }
    pub fn shutdown(&mut self) -> Res<()> {
        let _ = self.call("shutdown", json!({}));
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if self.child.try_wait().map_err(|e| e.to_string())?.is_some() {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        Ok(())
    }
}
impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

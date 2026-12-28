#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod bridge;
mod dyn200;
mod engine;
mod mat_v5;
mod model;
mod overview;
mod rtm;
mod types;

use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{Emitter, Manager, State};

type Res<T> = Result<T, String>;

#[tauri::command]
fn trace(stage: String) {
    if std::env::args().any(|s| s == "--smoke-test") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(std::env::temp_dir().join("sg-smoke.log"))
        {
            let _ = writeln!(f, "{} {}", std::process::id(), stage);
        }
    }
}

#[tauri::command]
fn inspect(path: String) -> Res<model::Model> {
    model::read(&PathBuf::from(path))
}

#[tauri::command]
fn update_init_var(
    path: String,
    name: String,
    value: String,
    host: State<'_, engine::Shared>,
) -> Res<model::Model> {
    if host.lock().map_err(|_| "状态锁不可用")?.busy {
        return Err("运行或归档期间严禁修改 init.m 编译配置，请先安全停机".into());
    }
    model::update_init_var(&PathBuf::from(path), &name, &value)
}

#[tauri::command]
fn scan_models(root: Option<String>) -> Vec<model::ModelItem> {
    model::scan(root.as_deref().map(Path::new))
}

#[tauri::command]
fn set_window_theme(window: tauri::WebviewWindow, dark: bool) -> Res<()> {
    window
        .set_theme(Some(if dark {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        }))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn win_action(window: tauri::WebviewWindow, act: String) -> Res<bool> {
    match act.as_str() {
        "drag" => {
            window.start_dragging().map_err(|e| e.to_string())?;
            Ok(true)
        }
        "min" => {
            window.minimize().map_err(|e| e.to_string())?;
            Ok(true)
        }
        "max" => {
            let is_max = window.is_maximized().unwrap_or(false);
            if is_max {
                window.unmaximize().map_err(|e| e.to_string())?;
            } else {
                window.maximize().map_err(|e| e.to_string())?;
            }
            Ok(!is_max)
        }
        "is_max" => Ok(window.is_maximized().unwrap_or(false)),
        "close" => {
            window.close().map_err(|e| e.to_string())?;
            Ok(true)
        }
        _ => Err("未知窗口指令".into()),
    }
}

#[tauri::command]
fn open_folder(path: String) -> Res<()> {
    let target = PathBuf::from(path.trim());
    if path.trim().is_empty() {
        return Err("目录路径为空".into());
    }
    if !target.exists() {
        std::fs::create_dir_all(&target).map_err(|e| format!("无法创建目录：{e}"))?;
    }
    std::process::Command::new("explorer.exe")
        .arg(&target)
        .spawn()
        .map_err(|e| format!("无法打开资源管理器：{e}"))?;
    Ok(())
}

#[tauri::command]
fn ports() -> Res<Vec<String>> {
    let mut list = serialport::available_ports().map_err(|e| e.to_string())?;
    list.retain(|p| !matches!(p.port_type, serialport::SerialPortType::BluetoothPort));
    list.sort_by_key(|p| match &p.port_type {
        serialport::SerialPortType::UsbPort(_) => (0u8, p.port_name.clone()),
        serialport::SerialPortType::PciPort => (1u8, p.port_name.clone()),
        _ => (2u8, p.port_name.clone()),
    });
    Ok(list.into_iter().map(|s| s.port_name).collect())
}

#[tauri::command]
fn ready(window: tauri::WebviewWindow) -> Res<Value> {
    trace("ready".into());
    let args: Vec<String> = std::env::args().collect();
    let smoke = args.iter().any(|s| s == "--smoke-test");
    let preview_model = args
        .windows(2)
        .find(|w| w[0] == "--preview-model")
        .map(|w| w[1].clone());
    let preview_overview = args
        .windows(2)
        .find(|w| w[0] == "--preview-overview")
        .map(|w| w[1].clone());
    if smoke {
        let app = window.app_handle().clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(2800));
            app.exit(0)
        });
    } else {
        window.show().map_err(|e| e.to_string())?
    }
    Ok(json!({
        "smoke": smoke,
        "preview_model": preview_model,
        "preview_overview": preview_overview
    }))
}

#[tauri::command]
async fn load_run_overview(
    dir: String,
    t_min: Option<f64>,
    t_max: Option<f64>,
    host: State<'_, engine::Shared>,
) -> Res<Value> {
    let state = host.inner().clone();
    let dir_path = PathBuf::from(dir.trim());
    tauri::async_runtime::spawn_blocking(move || {
        overview::load_overview(&dir_path, t_min, t_max, 1800, |d_in, out_mat| {
            let mut guard = state.lock().map_err(|_| "状态锁不可用".to_string())?;
            guard.build_overview_cache(d_in, out_mat)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn save_overview_png(path: String, png_base64: String) -> Res<String> {
    let target = PathBuf::from(path.trim());
    if path.trim().is_empty() {
        return Err("PNG 输出路径为空".into());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建输出目录：{e}"))?;
    }
    let bytes = overview::decode_base64(&png_base64)?;
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("无效的 PNG 图像数据".into());
    }
    let tmp = target.with_extension("png.tmp");
    std::fs::write(&tmp, &bytes).map_err(|e| format!("写入 PNG 失败：{e}"))?;
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("保存 PNG 失败：{e}")
    })?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
async fn control(
    cmd: String,
    q: Value,
    host: State<'_, engine::Shared>,
    app: tauri::AppHandle,
) -> Res<Value> {
    let state = host.inner().clone();
    let default = app
        .path()
        .document_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("Speedgoat");
    tauri::async_runtime::spawn_blocking(move || {
        state
            .lock()
            .map_err(|_| "连接状态不可用")?
            .command(&cmd, q, default)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn main() {
    if std::env::args().any(|s| s == "--smoke-test") {
        std::panic::set_hook(Box::new(|e| trace(e.to_string())));
    }
    trace("main".into());
    let shared = Arc::new(Mutex::new(engine::Host::new()));
    tauri::Builder::default()
        .manage(shared.clone())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            inspect,
            update_init_var,
            scan_models,
            ports,
            set_window_theme,
            win_action,
            open_folder,
            load_run_overview,
            save_overview_png,
            control,
            ready,
            trace
        ])
        .on_page_load(|_, payload| trace(format!("{:?}", payload.event())))
        .setup(move |app| {
            trace("setup".into());
            let window = tauri::WebviewWindowBuilder::from_config(
                app.handle(),
                &app.config().app.windows[0],
            )
            .and_then(|b| b.theme(Some(tauri::Theme::Dark)).build());
            if let Err(e) = window {
                trace(format!("WebView2: {e}"));
                if !std::env::args().any(|s| s == "--smoke-test") {
                    let _ = std::fs::write(
                        std::env::temp_dir().join("SpeedgoatHost-startup.log"),
                        e.to_string(),
                    );
                }
                app.handle().exit(2);
                return Ok(());
            }
            engine::start(shared, app.handle().clone());
            Ok(())
        })
        .on_window_event(|win, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let state = win.state::<engine::Shared>();
                match state.try_lock() {
                    Ok(mut s) if !s.busy => {
                        s.shutdown_all();
                    }
                    _ => {
                        api.prevent_close();
                        let _ = win.emit("fault", "运行或归档中，已阻止关闭");
                    }
                };
            }
            tauri::WindowEvent::DragDrop(ev) => match ev {
                tauri::DragDropEvent::Enter { .. } | tauri::DragDropEvent::Over { .. } => {
                    let _ = win.emit("drag-state", true);
                }
                tauri::DragDropEvent::Leave => {
                    let _ = win.emit("drag-state", false);
                }
                tauri::DragDropEvent::Drop { paths, .. } => {
                    let _ = win.emit("drag-state", false);
                    for p in paths {
                        if p.extension()
                            .and_then(|s| s.to_str())
                            .is_some_and(|e| e.eq_ignore_ascii_case("slx"))
                        {
                            let _ = win.emit("file-drop", p.to_string_lossy().to_string());
                            break;
                        } else if p.is_dir() {
                            let found = model::scan(Some(p));
                            if let Some(first) = found.first() {
                                let _ = win.emit("file-drop", first.path.clone());
                                break;
                            }
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("启动失败")
}

#[cfg(test)]
fn test_dir(s: &str) -> PathBuf {
    let p = std::env::var_os("SG_TEST_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("SpeedgoatHost-tests"))
        .join(s);
    std::fs::create_dir_all(&p).unwrap();
    p
}

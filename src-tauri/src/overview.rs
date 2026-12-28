use crate::{mat_v5, Res};
use serde_json::{json, Value};
use std::{
    collections::{hash_map::DefaultHasher, HashMap},
    fs,
    hash::{Hash, Hasher},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
};

const MATLAB_EXE: &str = r"C:\Program Files\Polyspace\R2019a\bin\matlab.exe";
const OVERVIEW_M_SRC: &str = include_str!("../../matlab_driver/sg_make_overview_mat.m");
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Peak-preserving min-max bucket envelope decimation.
/// When the points within `[t_min, t_max]` fit within `max_buckets * 2`, returns 100% raw samples.
pub fn decimate_minmax(
    t: &[f64],
    y: &[f64],
    t_min: Option<f64>,
    t_max: Option<f64>,
    max_buckets: usize,
) -> (Vec<f64>, Vec<f64>, usize) {
    let n = t.len().min(y.len());
    if n == 0 {
        return (Vec::new(), Vec::new(), 0);
    }
    let lo = match t_min {
        Some(v) => t[..n].partition_point(|&x| x < v),
        None => 0,
    };
    let hi = match t_max {
        Some(v) => t[..n].partition_point(|&x| x <= v),
        None => n,
    };
    if lo >= hi {
        return (Vec::new(), Vec::new(), 0);
    }
    let ts = &t[lo..hi];
    let ys = &y[lo..hi];
    let m = ts.len();
    let buckets = max_buckets.max(64);
    if m <= buckets * 2 {
        let mut ot = Vec::with_capacity(m);
        let mut oy = Vec::with_capacity(m);
        for i in 0..m {
            if ts[i].is_finite() && ys[i].is_finite() {
                ot.push(ts[i]);
                oy.push(ys[i]);
            }
        }
        return (ot, oy, m);
    }
    let mut ot = Vec::with_capacity(buckets * 2 + 2);
    let mut oy = Vec::with_capacity(buckets * 2 + 2);
    for b in 0..buckets {
        let s = b * m / buckets;
        let e = ((b + 1) * m / buckets).min(m);
        if s >= e {
            continue;
        }
        let mut min_i = None;
        let mut max_i = None;
        let mut min_v = f64::INFINITY;
        let mut max_v = f64::NEG_INFINITY;
        for i in s..e {
            let v = ys[i];
            if !ts[i].is_finite() || !v.is_finite() {
                continue;
            }
            if v < min_v {
                min_v = v;
                min_i = Some(i);
            }
            if v > max_v {
                max_v = v;
                max_i = Some(i);
            }
        }
        match (min_i, max_i) {
            (Some(a), Some(c)) if a == c => {
                ot.push(ts[a]);
                oy.push(ys[a]);
            }
            (Some(a), Some(c)) if a < c => {
                ot.push(ts[a]);
                oy.push(ys[a]);
                ot.push(ts[c]);
                oy.push(ys[c]);
            }
            (Some(a), Some(c)) => {
                ot.push(ts[c]);
                oy.push(ys[c]);
                ot.push(ts[a]);
                oy.push(ys[a]);
            }
            _ => {}
        }
    }
    (ot, oy, m)
}

fn list_sg_source_mats(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(dir) else { return out };
    for ent in rd.flatten() {
        let p = ent.path();
        if !p.is_file() {
            continue;
        }
        let nm = ent.file_name().to_string_lossy().to_lowercase();
        if nm == "irq_10k.mat" || (nm.starts_with("scope") && nm.ends_with(".mat")) {
            out.push(p);
        }
    }
    out.sort();
    out
}

fn cache_path_for(dir: &Path, mats: &[PathBuf]) -> PathBuf {
    let mut h = DefaultHasher::new();
    "sg_ov_cache_v2".hash(&mut h);
    dir.to_string_lossy().to_lowercase().hash(&mut h);
    for p in mats {
        if let Some(nm) = p.file_name() {
            nm.to_string_lossy().to_lowercase().hash(&mut h);
        }
        if let Ok(meta) = fs::metadata(p) {
            meta.len().hash(&mut h);
            if let Ok(mt) = meta.modified() {
                if let Ok(dur) = mt.duration_since(std::time::UNIX_EPOCH) {
                    dur.as_secs().hash(&mut h);
                }
            }
        }
    }
    std::env::temp_dir()
        .join("SGHost-overview-cache")
        .join(format!("ov_{:016x}.mat", h.finish()))
}

fn ensure_sg_overview_mat<F>(dir: &Path, bridge_cache_fn: F) -> Res<Option<PathBuf>>
where
    F: FnOnce(&Path, &Path) -> Result<(), String>,
{
    let direct = dir.join("附属文件").join("overview_sg.mat");
    if direct.is_file() {
        return Ok(Some(direct));
    }
    let mats = list_sg_source_mats(dir);
    if mats.is_empty() {
        return Ok(None);
    }
    let cached = cache_path_for(dir, &mats);
    if cached.is_file() {
        return Ok(Some(cached));
    }
    if let Some(parent) = cached.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建总览缓存目录：{e}"))?;
    }
    if bridge_cache_fn(dir, &cached).is_ok() && cached.is_file() {
        return Ok(Some(cached));
    }
    // Headless MATLAB R2019a -batch fallback (strictly zero popup, never writes into dir).
    let helper_dir = std::env::temp_dir().join("SGHost-overview-helper");
    fs::create_dir_all(&helper_dir).map_err(|e| format!("无法创建辅助脚本目录：{e}"))?;
    let helper_m = helper_dir.join("sg_make_overview_mat.m");
    fs::write(&helper_m, OVERVIEW_M_SRC).map_err(|e| format!("无法写入辅助脚本：{e}"))?;

    let esc = |p: &Path| p.to_string_lossy().replace('\'', "''");
    let expr = format!(
        "addpath('{}'); sg_make_overview_mat('{}', '{}');",
        esc(&helper_dir),
        esc(dir),
        esc(&cached)
    );
    let out = Command::new(MATLAB_EXE)
        .creation_flags(CREATE_NO_WINDOW)
        .args(["-batch", &expr])
        .output()
        .map_err(|e| format!("无法启动无窗口 R2019a 解析历史 .mat：{e}"))?;
    if !out.status.success() || !cached.is_file() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        return Err(format!(
            "解析历史 Speedgoat .mat 失败：{}{}",
            stderr.trim(),
            if stderr.trim().is_empty() {
                stdout.trim()
            } else {
                ""
            }
        ));
    }
    Ok(Some(cached))
}

fn find_dyn_csv(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let mut fallback = None;
    for ent in entries.flatten() {
        let p = ent.path();
        if !p.is_file() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().to_string();
        if !name.to_lowercase().ends_with(".csv") {
            continue;
        }
        if name.contains("扭矩记录") {
            return Some(p);
        }
        if fallback.is_none() {
            fallback = Some(p);
        }
    }
    fallback
}

fn read_dyn_csv(path: &Path) -> Res<(Vec<f64>, Vec<f64>)> {
    let text = fs::read_to_string(path).map_err(|e| format!("读取 DYN-200 CSV 失败：{e}"))?;
    let mut lines = text.lines();
    let header = lines
        .next()
        .ok_or_else(|| "DYN-200 CSV 为空".to_string())?
        .trim_start_matches('\u{feff}');
    let cols: Vec<&str> = header.split(',').map(|s| s.trim()).collect();
    let t_col = cols
        .iter()
        .position(|c| c.contains("时间") || c.eq_ignore_ascii_case("t"))
        .unwrap_or(1);
    let tq_col = cols
        .iter()
        .position(|c| c.contains("扭矩") || c.to_lowercase().contains("torque"))
        .unwrap_or(2);
    let mut all_t = Vec::new();
    let mut all_y = Vec::new();
    for line in lines {
        let parts: Vec<&str> = line.split(',').collect();
        if parts.len() <= t_col.max(tq_col) {
            continue;
        }
        if let (Ok(tv), Ok(yv)) = (
            parts[t_col].trim().parse::<f64>(),
            parts[tq_col].trim().parse::<f64>(),
        ) {
            if tv.is_finite() && yv.is_finite() {
                all_t.push(tv);
                all_y.push(yv);
            }
        }
    }
    // Prefer t >= 0 aligned with Speedgoat start; fallback to full record if all timestamps < 0.
    let mut t_pos = Vec::with_capacity(all_t.len());
    let mut y_pos = Vec::with_capacity(all_y.len());
    for i in 0..all_t.len() {
        if all_t[i] >= 0.0 {
            t_pos.push(all_t[i]);
            y_pos.push(all_y[i]);
        }
    }
    if t_pos.len() >= 2 {
        Ok((t_pos, y_pos))
    } else {
        Ok((all_t, all_y))
    }
}

fn read_rtm_scope(
    dir: &Path,
    t_min: Option<f64>,
    t_max: Option<f64>,
    max_buckets: usize,
) -> Res<Option<Value>> {
    let mat_path = dir.join("data.mat");
    if !mat_path.is_file() {
        return Ok(None);
    }
    let vars = mat_v5::read_numeric_vars(&mat_path)
        .map_err(|e| format!("读取示波器 data.mat 失败：{e}"))?;
    let meta: Option<Value> = fs::read_to_string(dir.join("meta.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let phase_slots = ["a", "b", "c"];
    let mut traces = Vec::new();
    let mut total_pts = 0usize;
    let mut ch_notes = Vec::new();
    let mut t_lo_all = f64::INFINITY;
    let mut t_hi_all = f64::NEG_INFINITY;

    for ch in 1..=4 {
        let k = format!("CH{ch}");
        let Some(codes) = vars.get(&k) else { continue };
        let req_scalar = |suffix: &str| -> Res<f64> {
            vars.get(&format!("{k}_{suffix}"))
                .and_then(|v| v.data.first().copied())
                .filter(|v| v.is_finite())
                .ok_or_else(|| format!("示波器 data.mat 缺少有效校准字段 {k}_{suffix}"))
        };
        let yinc = req_scalar("YINC")?;
        let xor = req_scalar("XOR")?;
        let xinc = req_scalar("XINC")?;
        let zero_code = req_scalar("ZERO_CODE")?;
        let n = codes.data.len();
        if n == 0 || xinc <= 0.0 {
            continue;
        }
        total_pts = total_pts.max(n);
        let eff_t_min = t_min.or(Some(0.0));
        let lo = match eff_t_min {
            Some(v) => ((v - xor) / xinc).floor().max(0.0) as usize,
            None => 0,
        }
        .min(n);
        let hi = match t_max {
            Some(v) => (((v - xor) / xinc).ceil() as isize + 1).max(0) as usize,
            None => n,
        }
        .min(n);
        let mut ts = Vec::new();
        let mut ys = Vec::new();
        if lo < hi {
            let m = hi - lo;
            ts.reserve(m.min(max_buckets * 2 + 2));
            ys.reserve(m.min(max_buckets * 2 + 2));
            if m <= max_buckets * 2 {
                for i in lo..hi {
                    ts.push(xor + (i as f64) * xinc);
                    ys.push((codes.data[i] - zero_code) * yinc);
                }
            } else {
                let buckets = max_buckets.max(64);
                for b in 0..buckets {
                    let s = lo + b * m / buckets;
                    let e = (lo + (b + 1) * m / buckets).min(hi);
                    if s >= e {
                        continue;
                    }
                    let mut min_i = s;
                    let mut max_i = s;
                    let mut min_v = codes.data[s];
                    let mut max_v = codes.data[s];
                    for i in (s + 1)..e {
                        let v = codes.data[i];
                        if v < min_v {
                            min_v = v;
                            min_i = i;
                        }
                        if v > max_v {
                            max_v = v;
                            max_i = i;
                        }
                    }
                    if min_i == max_i {
                        ts.push(xor + (min_i as f64) * xinc);
                        ys.push((min_v - zero_code) * yinc);
                    } else if min_i < max_i {
                        ts.push(xor + (min_i as f64) * xinc);
                        ys.push((min_v - zero_code) * yinc);
                        ts.push(xor + (max_i as f64) * xinc);
                        ys.push((max_v - zero_code) * yinc);
                    } else {
                        ts.push(xor + (max_i as f64) * xinc);
                        ys.push((max_v - zero_code) * yinc);
                        ts.push(xor + (min_i as f64) * xinc);
                        ys.push((min_v - zero_code) * yinc);
                    }
                }
            }
        }
        if let (Some(&first), Some(&last)) = (ts.first(), ts.last()) {
            t_lo_all = t_lo_all.min(first);
            t_hi_all = t_hi_all.max(last);
        }
        let slot = phase_slots[traces.len().min(phase_slots.len() - 1)];
        if let Some(zma) = meta
            .as_ref()
            .and_then(|m| m["channels"].as_array())
            .and_then(|arr| arr.iter().find(|c| c["id"].as_u64() == Some(ch as u64)))
            .and_then(|c| c["zero_ma"].as_f64())
            .filter(|v| v.is_finite())
        {
            ch_notes.push(format!("CH{ch} 零点 {zma:+.1} mA"));
        }
        traces.push(json!({
            "label": format!("CH{ch}"),
            "role": "phase3",
            "phase": slot,
            "dash": false,
            "t": ts,
            "y": ys
        }));
    }
    if traces.is_empty() {
        return Ok(None);
    }
    let has_any_pts = traces
        .iter()
        .any(|tr| tr["t"].as_array().is_some_and(|a| !a.is_empty()));
    let subtitle = if !has_any_pts && (t_min.is_some() || t_max.is_some()) {
        "所选时间窗内无示波器采样".to_string()
    } else {
        ch_notes.join(" · ")
    };
    Ok(Some(json!({
        "panel": {
            "id": "rtm_scope",
            "title_zh": "示波器高频相电流 · RTM2054",
            "title_en": "Oscilloscope Phase Currents · RTM2054",
            "unit": "A",
            "source": "RTM",
            "subtitle": subtitle,
            "raw_points": total_pts,
            "traces": traces
        },
        "t_min": t_lo_all,
        "t_max": t_hi_all,
        "points": total_pts
    })))
}

fn trace_from_var(
    t: &[f64],
    vars: &HashMap<String, mat_v5::MatVar>,
    key: &str,
    label: &str,
    role: &str,
    phase: &str,
    dash: bool,
    t_min: Option<f64>,
    t_max: Option<f64>,
    max_buckets: usize,
) -> Option<Value> {
    let v = vars.get(key)?;
    if v.data.is_empty() {
        return None;
    }
    let (dt, dy, _) = decimate_minmax(t, &v.data, t_min, t_max, max_buckets);
    if dt.is_empty() {
        return None;
    }
    Some(json!({
        "label": label,
        "role": role,
        "phase": phase,
        "dash": dash,
        "t": dt,
        "y": dy
    }))
}

pub fn load_overview<F>(
    dir: &Path,
    t_min: Option<f64>,
    t_max: Option<f64>,
    max_buckets: usize,
    bridge_cache_fn: F,
) -> Res<Value>
where
    F: FnOnce(&Path, &Path) -> Result<(), String>,
{
    if !dir.is_dir() {
        return Err(format!("实验目录不存在：{}", dir.display()));
    }
    let folder_name = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| dir.to_string_lossy().to_string());

    let mut panels: Vec<Value> = Vec::new();
    let mut sources: Vec<Value> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut global_t_min = f64::INFINITY;
    let mut global_t_max = f64::NEG_INFINITY;

    // 1. Speedgoat 10 kHz IRQ / File Scope (fault-isolated)
    let sg_mat_opt = match ensure_sg_overview_mat(dir, bridge_cache_fn) {
        Ok(v) => v,
        Err(e) => {
            warnings.push(format!("SG 读取失败：{e}"));
            None
        }
    };
    if let Some(sg_mat) = sg_mat_opt {
        match mat_v5::read_numeric_vars(&sg_mat) {
            Err(e) => warnings.push(format!("SG 总览缓存解析失败：{e}")),
            Ok(vars) => if let Some(t_var) = vars.get("t_s") {
            let t = &t_var.data;
            if let (Some(&first), Some(&last)) = (t.first(), t.last()) {
                global_t_min = global_t_min.min(first);
                global_t_max = global_t_max.max(last);
            }
            let kind = vars
                .get("kind")
                .and_then(|v| v.data.first().copied())
                .unwrap_or(1.0)
                .round() as i32;
            let num_phases = vars
                .get("num_phases")
                .and_then(|v| v.data.first().copied())
                .unwrap_or(6.0)
                .round() as i32;
            let is_3ph = num_phases == 3;
            let raw_pts = t.len();
            sources.push(json!({
                "id": "SG",
                "label": if kind == 1 {
                    if is_3ph {
                        format!("SG 10 kHz (三相) · {raw_pts} 点")
                    } else {
                        format!("SG 10 kHz · {raw_pts} 点")
                    }
                } else {
                    format!("SG Scope · {raw_pts} 点")
                },
                "points": raw_pts
            }));

            if kind == 1 {
                // (1) Speed tracking
                let mut spd_traces = Vec::new();
                if let Some(tr) = trace_from_var(
                    t, &vars, "n_meas", "n_meas", "meas", "", false, t_min, t_max, max_buckets,
                ) {
                    spd_traces.push(tr);
                }
                if let (Some(tr_t), Some(tr_y)) = (vars.get("t_nref_s"), vars.get("n_ref")) {
                    let (dt, dy, _) =
                        decimate_minmax(&tr_t.data, &tr_y.data, t_min, t_max, max_buckets);
                    if !dt.is_empty() {
                        spd_traces.push(json!({
                            "label": "n_ref",
                            "role": "ref",
                            "phase": "",
                            "dash": true,
                            "t": dt,
                            "y": dy
                        }));
                    }
                }
                if !spd_traces.is_empty() {
                    panels.push(json!({
                        "id": "sg_speed",
                        "title_zh": "转速跟踪",
                        "title_en": "Speed Tracking",
                        "unit": "r/min",
                        "source": "SG",
                        "raw_points": raw_pts,
                        "traces": spd_traces
                    }));
                }

                // (2) q-axis current
                let iq_traces: Vec<Value> = [
                    ("iq_meas", "iq", "meas", false),
                    ("iq_ref", "iq_ref", "ref", true),
                ]
                .into_iter()
                .filter_map(|(k, lbl, role, dash)| {
                    trace_from_var(t, &vars, k, lbl, role, "", dash, t_min, t_max, max_buckets)
                })
                .collect();
                if !iq_traces.is_empty() {
                    panels.push(json!({
                        "id": "sg_iq",
                        "title_zh": "q 轴电流跟踪",
                        "title_en": "q-Axis Current Tracking",
                        "unit": "A",
                        "source": "SG",
                        "raw_points": raw_pts,
                        "traces": iq_traces
                    }));
                }

                // (3) d-axis current
                let id_traces: Vec<Value> = [
                    ("id_meas", "id", "meas", false),
                    ("id_ref", "id_ref", "ref", true),
                ]
                .into_iter()
                .filter_map(|(k, lbl, role, dash)| {
                    trace_from_var(t, &vars, k, lbl, role, "", dash, t_min, t_max, max_buckets)
                })
                .collect();
                if !id_traces.is_empty() {
                    panels.push(json!({
                        "id": "sg_id",
                        "title_zh": "d 轴电流跟踪",
                        "title_en": "d-Axis Current Tracking",
                        "unit": "A",
                        "source": "SG",
                        "raw_points": raw_pts,
                        "traces": id_traces
                    }));
                }

                // (4) x-y harmonic currents (6-phase only)
                if !is_3ph {
                    let xy_traces: Vec<Value> = [("ix", "ix", "meas", false), ("iy", "iy", "ref", true)]
                        .into_iter()
                        .filter_map(|(k, lbl, role, dash)| {
                            trace_from_var(t, &vars, k, lbl, role, "", dash, t_min, t_max, max_buckets)
                        })
                        .collect();
                    if !xy_traces.is_empty() {
                        panels.push(json!({
                            "id": "sg_xy",
                            "title_zh": "x-y 谐波子空间电流",
                            "title_en": "x-y Harmonic Currents",
                            "unit": "A",
                            "source": "SG",
                            "raw_points": raw_pts,
                            "traces": xy_traces
                        }));
                    }
                }

                // (5) Stator phase currents (3-phase ABC solid or 6-phase ABC solid + UVW dashed)
                let ph_specs: &[(&str, &str, &str, &str, bool)] = if is_3ph {
                    &[
                        ("ia", "ia", "phase3", "a", false),
                        ("ib", "ib", "phase3", "b", false),
                        ("ic", "ic", "phase3", "c", false),
                    ]
                } else {
                    &[
                        ("ia", "ia", "phase6", "a", false),
                        ("ib", "ib", "phase6", "b", false),
                        ("ic", "ic", "phase6", "c", false),
                        ("iu", "iu", "phase6", "u", true),
                        ("iv", "iv", "phase6", "v", true),
                        ("iw", "iw", "phase6", "w", true),
                    ]
                };
                let ph_traces: Vec<Value> = ph_specs
                    .iter()
                    .filter_map(|&(k, lbl, role, ph, dash)| {
                        trace_from_var(
                            t, &vars, k, lbl, role, ph, dash, t_min, t_max, max_buckets,
                        )
                    })
                    .collect();
                if !ph_traces.is_empty() {
                    panels.push(json!({
                        "id": "sg_phase",
                        "title_zh": if is_3ph { "三相定子相电流 (ABC 实线)" } else { "六相定子相电流 (ABC 实线 · UVW 虚线)" },
                        "title_en": if is_3ph { "Three-Phase Stator Currents (ABC Solid)" } else { "Six-Phase Stator Currents (ABC Solid · UVW Dashed)" },
                        "unit": "A",
                        "source": "SG",
                        "raw_points": raw_pts,
                        "traces": ph_traces
                    }));
                }

                // (6) PWM duty ratios (3-leg or 6-leg)
                let duty_specs: &[(&str, &str, &str, &str, bool)] = if is_3ph {
                    &[
                        ("duty_a", "duty_a", "phase3", "a", false),
                        ("duty_b", "duty_b", "phase3", "b", false),
                        ("duty_c", "duty_c", "phase3", "c", false),
                    ]
                } else {
                    &[
                        ("duty_a", "duty_a", "phase6", "a", false),
                        ("duty_b", "duty_b", "phase6", "b", false),
                        ("duty_c", "duty_c", "phase6", "c", false),
                        ("duty_u", "duty_u", "phase6", "u", true),
                        ("duty_v", "duty_v", "phase6", "v", true),
                        ("duty_w", "duty_w", "phase6", "w", true),
                    ]
                };
                let duty_traces: Vec<Value> = duty_specs
                    .iter()
                    .filter_map(|&(k, lbl, role, ph, dash)| {
                        trace_from_var(
                            t, &vars, k, lbl, role, ph, dash, t_min, t_max, max_buckets,
                        )
                    })
                    .collect();
                if !duty_traces.is_empty() {
                    panels.push(json!({
                        "id": "sg_duty",
                        "title_zh": if is_3ph { "三桥臂 PWM 占空比 (ABC 实线)" } else { "六桥臂 PWM 占空比 (ABC 实线 · UVW 虚线)" },
                        "title_en": if is_3ph { "Three-Leg PWM Duty Ratios (ABC Solid)" } else { "Six-Leg PWM Duty Ratios (ABC Solid · UVW Dashed)" },
                        "unit": "",
                        "source": "SG",
                        "raw_points": raw_pts,
                        "traces": duty_traces
                    }));
                }
            } else {
                // Non-IRQ custom Simulink model: display each recorded signal cleanly
                let mut names: Vec<String> = vars
                    .keys()
                    .filter(|k| k.as_str() != "t_s" && k.as_str() != "kind")
                    .cloned()
                    .collect();
                names.sort();
                for nm in names.into_iter().take(8) {
                    if let Some(tr) = trace_from_var(
                        t, &vars, &nm, &nm, "meas", "", false, t_min, t_max, max_buckets,
                    ) {
                        panels.push(json!({
                            "id": format!("sg_{nm}"),
                            "title_zh": nm,
                            "title_en": nm,
                            "unit": "",
                            "source": "SG",
                            "raw_points": raw_pts,
                            "traces": [tr]
                        }));
                    }
                }
            }
        }
        }
    }

    // 2. DYN-200 Torque CSV (fault-isolated)
    if let Some(csv_path) = find_dyn_csv(dir) {
        match read_dyn_csv(&csv_path) {
            Err(e) => warnings.push(e),
            Ok((dt_raw, dy_raw)) if !dt_raw.is_empty() => {
                let raw_pts = dt_raw.len();
                if let (Some(&first), Some(&last)) = (dt_raw.first(), dt_raw.last()) {
                    global_t_min = global_t_min.min(first);
                    global_t_max = global_t_max.max(last);
                }
                let mean = dy_raw.iter().sum::<f64>() / raw_pts as f64;
                let max_v = dy_raw.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                let min_v = dy_raw.iter().copied().fold(f64::INFINITY, f64::min);
                let (dt, dy, _) = decimate_minmax(&dt_raw, &dy_raw, t_min, t_max, max_buckets);
                sources.push(json!({
                    "id": "DYN",
                    "label": format!("DYN-200 · {raw_pts} 帧"),
                    "points": raw_pts
                }));
                panels.push(json!({
                    "id": "dyn_torque",
                    "title_zh": "轴端实测扭矩 · DYN-200",
                    "title_en": "Measured Shaft Torque · DYN-200",
                    "unit": "N·m",
                    "source": "DYN",
                    "subtitle": format!("均值 {mean:.2} N·m · 范围 [{min_v:.2}, {max_v:.2}] N·m"),
                    "raw_points": raw_pts,
                    "traces": [{
                        "label": "T_shaft",
                        "role": "meas",
                        "phase": "",
                        "dash": false,
                        "t": dt,
                        "y": dy
                    }]
                }));
            }
            Ok(_) => {}
        }
    }

    // 3. RTM2054 Oscilloscope data.mat (fault-isolated)
    match read_rtm_scope(dir, t_min, t_max, max_buckets) {
        Err(e) => warnings.push(e),
        Ok(Some(rtm)) => {
            if let Some(lo) = rtm["t_min"].as_f64().filter(|v| v.is_finite()) {
                global_t_min = global_t_min.min(lo);
            }
            if let Some(hi) = rtm["t_max"].as_f64().filter(|v| v.is_finite()) {
                global_t_max = global_t_max.max(hi);
            }
            let pts = rtm["points"].as_u64().unwrap_or(0);
            sources.push(json!({
                "id": "RTM",
                "label": format!("RTM2054 · {pts} 点/路"),
                "points": pts
            }));
            panels.push(rtm["panel"].clone());
        }
        Ok(None) => {}
    }

    if panels.is_empty() {
        let extra = if warnings.is_empty() {
            String::new()
        } else {
            format!("（{}）", warnings.join("；"))
        };
        return Err(format!(
            "在所选目录中未检测到可绘制的实验数据{extra}：{}",
            dir.display()
        ));
    }

    // Assign sequential panel tags (a), (b), (c)...
    for (idx, p) in panels.iter_mut().enumerate() {
        let ch = (b'a' + (idx as u8 % 26)) as char;
        p["tag"] = json!(format!("({ch})"));
    }

    Ok(json!({
        "dir": dir.to_string_lossy(),
        "name": folder_name,
        "t_min": if global_t_min.is_finite() { global_t_min } else { 0.0 },
        "t_max": if global_t_max.is_finite() { global_t_max } else { 1.0 },
        "zoomed": t_min.is_some() || t_max.is_some(),
        "sources": sources,
        "warnings": warnings,
        "panels": panels
    }))
}

pub fn decode_base64(input: &str) -> Res<Vec<u8>> {
    let clean = input
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(input);
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for b in clean.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\n' | b'\r' | b' ' => continue,
            _ => return Err("Base64 PNG 数据含非法字符".into()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minmax_preserves_spikes_and_raw_zoom() {
        let n = 10_000usize;
        let t: Vec<f64> = (0..n).map(|i| i as f64 * 0.0001).collect();
        let mut y: Vec<f64> = (0..n).map(|i| (i as f64 * 0.02).sin()).collect();
        y[4321] = 18.5;
        y[7654] = -16.2;

        let (dt, dy, raw_m) = decimate_minmax(&t, &y, None, None, 500);
        assert_eq!(raw_m, n);
        assert!(dt.len() <= 1002);
        assert!(dy.iter().any(|&v| (v - 18.5).abs() < 1e-9));
        assert!(dy.iter().any(|&v| (v + 16.2).abs() < 1e-9));

        // Zoomed slice of 200 points returns 100% raw samples
        let (zt, zy, zm) = decimate_minmax(&t, &y, Some(0.43), Some(0.45), 500);
        assert_eq!(zm, 201);
        assert_eq!(zt.len(), 201);
        assert_eq!(zy.len(), 201);
    }

    #[test]
    fn base64_png_roundtrip() {
        let raw = decode_base64("data:image/png;base64,iVBORw0KGgo=").unwrap();
        assert_eq!(&raw[..8], b"\x89PNG\r\n\x1a\n");
    }

    #[test]
    fn load_overview_dyn_and_rtm_only() {
        let dir = crate::test_dir("overview_multi");
        fs::write(
            dir.join("20261228_100000_test_扭矩记录.csv"),
            "样本序号,Speedgoat估算相对时间_s,扭矩_Nm,转速_rpm,计算功率_W,原始帧_hex\n0,-0.5,0.10,0,0,00\n1,0.0,0.12,500,6.28,00\n2,0.5,2.05,500,107.3,00\n3,1.0,2.01,500,105.2,00\n",
        )
        .unwrap();
        let mut m = mat_v5::Mat::create(&dir.join("data.mat")).unwrap();
        m.words("CH2", &[32768, 33768, 31768, 32768]).unwrap();
        m.doubles("CH2_YINC", &[0.001]).unwrap();
        m.doubles("CH2_XOR", &[0.0]).unwrap();
        m.doubles("CH2_XINC", &[0.001]).unwrap();
        m.doubles("CH2_ZERO_CODE", &[32768.0]).unwrap();
        m.finish().unwrap();

        let ov = load_overview(&dir, None, None, 1000, |_, _| Err("no bridge".into())).unwrap();
        let panels = ov["panels"].as_array().unwrap();
        assert_eq!(panels.len(), 2);
        assert_eq!(panels[0]["id"], "dyn_torque");
        assert_eq!(panels[1]["id"], "rtm_scope");
        let ch2_y = panels[1]["traces"][0]["y"].as_array().unwrap();
        assert!((ch2_y[1].as_f64().unwrap() - 1.0).abs() < 1e-9);
        assert!((ch2_y[2].as_f64().unwrap() + 1.0).abs() < 1e-9);

        // H2 regression: out-of-range zoom returns empty RTM trace instead of falling back to full waveform
        let ov_oob = load_overview(&dir, Some(20.0), Some(21.0), 1000, |_, _| Err("no".into())).unwrap();
        let rtm_oob = ov_oob["panels"].as_array().unwrap().iter().find(|p| p["id"] == "rtm_scope").unwrap();
        assert!(rtm_oob["traces"][0]["t"].as_array().unwrap().is_empty());
    }

    #[test]
    fn load_overview_three_phase_omits_xy_and_uvw() {
        let dir = crate::test_dir("overview_3ph");
        let aux = dir.join("附属文件");
        fs::create_dir_all(&aux).unwrap();
        let mut m = mat_v5::Mat::create(&aux.join("overview_sg.mat")).unwrap();
        m.doubles("kind", &[1.0]).unwrap();
        m.doubles("num_phases", &[3.0]).unwrap();
        m.doubles("t_s", &[0.0, 0.001, 0.002]).unwrap();
        for nm in ["n_meas", "id_meas", "id_ref", "iq_meas", "iq_ref", "ix", "iy", "ia", "ib", "ic", "iu", "iv", "iw", "duty_a", "duty_b", "duty_c", "duty_u", "duty_v", "duty_w"] {
            m.doubles(nm, &[0.0, 1.0, 0.0]).unwrap();
        }
        m.finish().unwrap();

        let ov = load_overview(&dir, None, None, 1000, |_, _| Err("no".into())).unwrap();
        let panels = ov["panels"].as_array().unwrap();
        let ids: Vec<&str> = panels.iter().map(|p| p["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["sg_speed", "sg_iq", "sg_id", "sg_phase", "sg_duty"]);
        assert_eq!(panels[3]["traces"].as_array().unwrap().len(), 3);
        assert_eq!(panels[4]["traces"].as_array().unwrap().len(), 3);
    }
}

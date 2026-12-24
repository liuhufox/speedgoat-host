use crate::Res;
use serde::Serialize;
use std::{fs, path::Path};

#[derive(Default, Serialize, Debug)]
pub struct Entry {
    pub id: usize,
    pub block: String,
    pub name: String,
    pub kind: String,
    pub rows: usize,
    pub cols: usize,
    pub port: usize,
    pub dtype: String,
    pub symbol: String,
}
#[derive(Serialize)]
pub struct Model {
    pub name: String,
    pub signals: Vec<Entry>,
    pub params: Vec<Entry>,
    pub irq: bool,
    pub init: Vec<(String, String)>,
}

#[derive(Serialize, Debug, Clone)]
pub struct ModelItem {
    pub label: String,
    pub name: String,
    pub path: String,
    pub has_meta: bool,
    pub irq: bool,
}

fn walk_slx(base: &Path, dir: &Path, depth: usize, out: &mut Vec<ModelItem>) {
    if depth > 5 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            let folder = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if matches!(folder, "file_scopes" | "slprj" | ".git" | "pwm_adc_sync") {
                continue;
            }
            walk_slx(base, &p, depth + 1, out);
        } else if p.extension().and_then(|s| s.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("slx")) {
            let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let parent = p.parent().unwrap_or(dir);
            let has_meta = parent.join(format!("{stem}bio.m")).is_file()
                && parent.join(format!("{stem}pt.m")).is_file();
            let irq = parent.join("pwm_adc_sync/mpcc_ft_irq_log_schema.m").is_file();
            let rel = parent
                .strip_prefix(base)
                .ok()
                .map(|r| r.to_string_lossy().replace('\\', " / "))
                .filter(|s| !s.is_empty());
            let label = match rel {
                Some(r) => format!("{r} · {stem}"),
                None => stem.to_owned(),
            };
            out.push(ModelItem {
                label,
                name: stem.to_owned(),
                path: p.to_string_lossy().into_owned(),
                has_meta,
                irq,
            });
        }
    }
}

pub fn scan(root: Option<&Path>) -> Vec<ModelItem> {
    let mut roots = Vec::new();
    if let Some(r) = root {
        if r.is_dir() {
            roots.push(r.to_path_buf());
        }
    } else if let Some(home) = std::env::var_os("USERPROFILE") {
        let desktop = Path::new(&home).join("Desktop");
        if let Ok(entries) = fs::read_dir(&desktop) {
            for entry in entries.flatten() {
                let candidate = entry.path().join("10_Models/speedgoat");
                if candidate.is_dir() {
                    roots.push(candidate);
                }
            }
        }
    }
    let mut items = Vec::new();
    for r in roots {
        walk_slx(&r, &r, 0, &mut items);
    }
    items.sort_by(|a, b| b.has_meta.cmp(&a.has_meta).then_with(|| a.label.cmp(&b.label)));
    items
}

fn decode(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some((a, b)) = rest.split_once("&#") {
        out.push_str(a);
        if let Some((n, tail)) = b.split_once(';') {
            let code = if let Some(h) = n.strip_prefix('x') {
                u32::from_str_radix(h, 16)
            } else {
                n.parse()
            };
            if let Some(c) = code.ok().and_then(char::from_u32) {
                out.push(c);
                rest = tail;
                continue;
            }
        }
        out.push_str("&#");
        rest = b;
    }
    out.push_str(rest);
    out.replace("''", "'").replace("&amp;", "&")
}
fn parse(path: &Path, tag: &str) -> Res<Vec<Entry>> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut out = Vec::new();
    let mut len = None;
    for l in String::from_utf8_lossy(&bytes).lines() {
        let Some((key, v)) = l.trim().split_once('=') else {
            continue;
        };
        let v = v.trim().trim_end_matches(';').trim().trim_matches('\'');
        if key.trim() == "len" {
            len = v.parse::<usize>().ok();
            continue;
        }
        let Some((i, f)) = key
            .strip_prefix(tag)
            .and_then(|s| s.strip_prefix('('))
            .and_then(|s| s.split_once(")."))
        else {
            continue;
        };
        let Ok(id) = i.parse::<usize>() else { continue };
        if !(1..=500000).contains(&id) {
            return Err("表索引越界".into());
        }
        if id > out.len() {
            out.resize_with(id, Entry::default)
        }
        let e = &mut out[id - 1];
        e.id = id;
        match f.trim() {
            "blockname" | "blkName" => e.block = decode(v),
            "paramname" | "sigName" => e.name = decode(v),
            "class" => e.kind = v.into(),
            "portIdx" => e.port = v.parse().map_err(|_| "端口错误")?,
            "nrows" => e.rows = v.parse().map_err(|_| "行数错误")?,
            "ncols" => e.cols = v.parse().map_err(|_| "列数错误")?,
            "dim" => {
                let mut d = v
                    .trim_matches(['[', ']'])
                    .split([',', ' '])
                    .filter_map(|s| s.parse::<usize>().ok());
                e.rows = d.next().unwrap_or(1);
                e.cols = d.product();
            }
            "symbol" | "sigAddress" => e.symbol = v.into(),
            "dtname" => e.dtype = v.into(),
            _ => {}
        }
    }
    if out.is_empty()
        || len.is_some_and(|n| n != out.len())
        || out
            .iter()
            .any(|e| e.id == 0 || e.rows == 0 || e.cols == 0 || (tag == "pt" && e.name.is_empty()))
    {
        return Err(format!("{tag} 元数据不完整"));
    }
    Ok(out)
}
pub fn read(file: &Path) -> Res<Model> {
    let dir = file.parent().ok_or("模型目录无效")?;
    let name = file
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("模型名无效")?
        .to_owned();
    let init = fs::read(dir.join("init.m")).unwrap_or_default();
    let init = String::from_utf8_lossy(&init)
        .lines()
        .filter_map(|l| {
            let (k, v) = l.split('%').next()?.split_once('=')?;
            let k = k.trim();
            if k.is_empty()
                || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                || v.starts_with('=')
            {
                return None;
            }
            Some((k.to_owned(), v.trim().trim_end_matches(';').to_owned()))
        })
        .collect();
    Ok(Model {
        signals: parse(&dir.join(format!("{name}bio.m")), "bio")?,
        params: parse(&dir.join(format!("{name}pt.m")), "pt")?,
        name,
        init,
        irq: dir.join("pwm_adc_sync/mpcc_ft_irq_log_schema.m").is_file(),
    })
}
#[test]
fn ft_readonly() {
    let mut path = std::env::var_os("SG_FT").map(std::path::PathBuf::from);
    if path.is_none() {
        let desktop =
            std::path::PathBuf::from(std::env::var_os("USERPROFILE").unwrap()).join("Desktop");
        path = fs::read_dir(desktop)
            .unwrap()
            .flatten()
            .map(|x| {
                x.path()
                    .join("10_Models/speedgoat/CCS-MPCC/Proposed_RESO/FT")
            })
            .find(|p| p.is_dir());
    }
    let Some(path) = path else {
        if std::env::var_os("CI").is_some() {
            eprintln!("External model unavailable");
            return;
        }
        panic!("SG_FT missing")
    };
    let file = path.join("pmsm_speedgoat_dual_3phase_MPCC_FT_reso.slx");
    let t = std::time::Instant::now();
    let m = read(&file).unwrap();
    let dt = t.elapsed();
    println!(
        "FT {:?}: {} signals {} params",
        dt,
        m.signals.len(),
        m.params.len()
    );
    assert_eq!((m.signals.len(), m.params.len()), (377, 321));
    assert!(m.signals.iter().all(|e| !e.block.is_empty()));
    assert!(m.signals.iter().any(|e| e.block.contains("软保护")));
    for n in ["P", "I"] {
        assert!(m
            .params
            .iter()
            .any(|e| e.block == "PMSM Control/SPEED_LOOP/pi_speed"
                && e.name == n
                && e.kind == "scalar"))
    }
    assert!(m.params.iter().any(|e| e.block
        == "PMSM Control/FAST_CONTROL_ISR/CURRENT_LOOP/ctrl_param_reso"
        && e.kind == "vector"
        && (e.rows, e.cols) == (1, 8)));
    assert!(m.params.iter().any(|e| e.block.is_empty() && e.name == "p"));
    assert!(m.params.iter().any(|e| e.kind == "col-mat"));
    assert!(dt.as_millis() < 50)
}

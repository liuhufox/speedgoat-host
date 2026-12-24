use crate::Res;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::Read,
    path::Path,
};

#[derive(Default, Serialize, Debug, Clone)]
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
    pub default_val: Vec<f64>,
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
        } else if p
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("slx"))
        {
            let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let parent = p.parent().unwrap_or(dir);
            let has_meta = parent.join(format!("{stem}bio.m")).is_file()
                && parent.join(format!("{stem}pt.m")).is_file();
            let irq = parent
                .join("pwm_adc_sync/mpcc_ft_irq_log_schema.m")
                .is_file();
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
    } else {
        if let Ok(exe) = std::env::current_exe() {
            for anc in exe.ancestors().take(5) {
                let tm = anc.join("test_models");
                if tm.is_dir() && !roots.contains(&tm) {
                    roots.push(tm);
                }
            }
        }
        if let Some(home) = std::env::var_os("USERPROFILE") {
            let desktop = Path::new(&home).join("Desktop");
            if let Ok(entries) = fs::read_dir(&desktop) {
                for entry in entries.flatten() {
                    let candidate = entry.path().join("10_Models/speedgoat");
                    if candidate.is_dir() && !roots.contains(&candidate) {
                        roots.push(candidate);
                    }
                }
            }
        }
    }
    let mut items = Vec::new();
    for r in roots {
        walk_slx(&r, &r, 0, &mut items);
    }
    let mut seen = std::collections::HashSet::new();
    items.retain(|it| seen.insert(it.path.to_lowercase()));
    items.sort_by(|a, b| {
        let a_demo = a.name.contains("host_demo");
        let b_demo = b.name.contains("host_demo");
        b_demo
            .cmp(&a_demo)
            .then_with(|| b.has_meta.cmp(&a.has_meta))
            .then_with(|| a.label.cmp(&b.label))
    });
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
    out.replace("''", "'")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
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

// ---------- 轻量 MATLAB 数值表达式求值器（用于提取 init.m 与 .slx 默认值） ----------
struct Parser<'a> {
    s: &'a [u8],
    i: usize,
    vars: &'a HashMap<String, Vec<f64>>,
}
impl<'a> Parser<'a> {
    fn skip(&mut self) {
        while self.i < self.s.len() && self.s[self.i].is_ascii_whitespace() {
            self.i += 1;
        }
    }
    fn expr(&mut self) -> Option<f64> {
        let mut v = self.term()?;
        loop {
            self.skip();
            if self.i >= self.s.len() {
                break;
            }
            match self.s[self.i] {
                b'+' => {
                    self.i += 1;
                    v += self.term()?;
                }
                b'-' => {
                    self.i += 1;
                    v -= self.term()?;
                }
                _ => break,
            }
        }
        Some(v)
    }
    fn term(&mut self) -> Option<f64> {
        let mut v = self.unary()?;
        loop {
            self.skip();
            if self.i >= self.s.len() {
                break;
            }
            match self.s[self.i] {
                b'*' => {
                    self.i += 1;
                    v *= self.unary()?;
                }
                b'/' => {
                    self.i += 1;
                    let d = self.unary()?;
                    if d == 0.0 {
                        return None;
                    }
                    v /= d;
                }
                _ => break,
            }
        }
        Some(v)
    }
    fn unary(&mut self) -> Option<f64> {
        self.skip();
        if self.i < self.s.len() && self.s[self.i] == b'-' {
            self.i += 1;
            return Some(-self.unary()?);
        }
        if self.i < self.s.len() && self.s[self.i] == b'+' {
            self.i += 1;
            return self.unary();
        }
        self.atom()
    }
    fn atom(&mut self) -> Option<f64> {
        self.skip();
        if self.i >= self.s.len() {
            return None;
        }
        if self.s[self.i] == b'(' {
            self.i += 1;
            let v = self.expr()?;
            self.skip();
            if self.i < self.s.len() && self.s[self.i] == b')' {
                self.i += 1;
                return Some(v);
            }
            return None;
        }
        let start = self.i;
        if self.s[self.i].is_ascii_digit() || self.s[self.i] == b'.' {
            while self.i < self.s.len()
                && (self.s[self.i].is_ascii_digit() || self.s[self.i] == b'.')
            {
                self.i += 1;
            }
            if self.i < self.s.len() && (self.s[self.i] == b'e' || self.s[self.i] == b'E') {
                self.i += 1;
                if self.i < self.s.len() && (self.s[self.i] == b'+' || self.s[self.i] == b'-') {
                    self.i += 1;
                }
                while self.i < self.s.len() && self.s[self.i].is_ascii_digit() {
                    self.i += 1;
                }
            }
            let txt = std::str::from_utf8(&self.s[start..self.i]).ok()?;
            return txt.parse::<f64>().ok().filter(|v| v.is_finite());
        }
        if self.s[self.i].is_ascii_alphabetic() || self.s[self.i] == b'_' {
            while self.i < self.s.len()
                && (self.s[self.i].is_ascii_alphanumeric() || self.s[self.i] == b'_')
            {
                self.i += 1;
            }
            let name = std::str::from_utf8(&self.s[start..self.i]).ok()?;
            if name == "pi" {
                return Some(std::f64::consts::PI);
            }
            let vals = self.vars.get(name)?;
            if vals.len() == 1 {
                return Some(vals[0]);
            }
            return None;
        }
        None
    }
}

fn eval_scalar(s: &str, vars: &HashMap<String, Vec<f64>>) -> Option<f64> {
    let mut p = Parser {
        s: s.as_bytes(),
        i: 0,
        vars,
    };
    let v = p.expr()?;
    p.skip();
    if p.i == p.s.len() && v.is_finite() {
        Some(v)
    } else {
        None
    }
}

fn eval_matlab_value(raw: &str, vars: &HashMap<String, Vec<f64>>) -> Option<Vec<f64>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(v) = eval_scalar(trimmed, vars) {
        return Some(vec![v]);
    }
    if trimmed.starts_with('[') && trimmed.ends_with(']') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut grid: Vec<Vec<f64>> = Vec::new();
        for row_str in inner.split(';') {
            let row_str = row_str.trim();
            if row_str.is_empty() {
                continue;
            }
            let mut row = Vec::new();
            for tok in row_str.split(|c: char| c == ',' || c.is_ascii_whitespace()) {
                let tok = tok.trim();
                if tok.is_empty() {
                    continue;
                }
                if let Some(v) = eval_scalar(tok, vars) {
                    row.push(v);
                } else if let Some(vec_v) = vars.get(tok) {
                    row.extend(vec_v);
                } else {
                    return None;
                }
            }
            if !row.is_empty() {
                grid.push(row);
            }
        }
        if grid.len() == 1 {
            return Some(grid.remove(0));
        }
        if grid.len() > 1 {
            let cols = grid[0].len();
            if cols > 0 && grid.iter().all(|r| r.len() == cols) {
                // MATLAB 列主序（column-major）展平，确保二维矩阵与 getparam/reshape 顺序 100% 一致
                let mut col_major = Vec::with_capacity(grid.len() * cols);
                for c in 0..cols {
                    for r in &grid {
                        col_major.push(r[c]);
                    }
                }
                return Some(col_major);
            }
        }
    }
    None
}

fn extract_slx_xml_params(slx_path: &Path) -> HashMap<(String, String), String> {
    let mut map = HashMap::new();
    let Ok(file) = File::open(slx_path) else {
        return map;
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return map;
    };
    const MAX_XML_BYTES: u64 = 16 * 1024 * 1024;
    for idx in 0..archive.len() {
        let Ok(entry) = archive.by_index(idx) else {
            continue;
        };
        let Ok(name) = entry.name() else {
            continue;
        };
        let name = name.into_owned();
        if !(name == "simulink/blockdiagram.xml"
            || (name.starts_with("simulink/systems/") && name.ends_with(".xml")))
        {
            continue;
        }
        if entry.size() > MAX_XML_BYTES {
            continue;
        }
        let mut xml = String::new();
        if entry.take(MAX_XML_BYTES).read_to_string(&mut xml).is_err() {
            continue;
        }
        let mut cur_block: Option<String> = None;
        for line in xml.lines() {
            let t = line.trim();
            if t.starts_with("<Block ") {
                if let Some(pos) = t.find("Name=\"") {
                    let rest = &t[pos + 6..];
                    if let Some(end) = rest.find('"') {
                        cur_block = Some(decode(&rest[..end]));
                    }
                }
            } else if t.starts_with("</Block>") {
                cur_block = None;
            } else if let Some(blk) = &cur_block {
                if let Some(rest) = t.strip_prefix("<P Name=\"") {
                    if let Some((pname, after)) = rest.split_once("\">") {
                        if let Some((pval, _)) = after.split_once("</P>") {
                            map.entry((blk.clone(), pname.to_owned()))
                                .or_insert_with(|| decode(pval));
                        }
                    }
                }
            }
        }
    }
    map
}

pub fn read(file: &Path) -> Res<Model> {
    let dir = file.parent().ok_or("模型目录无效")?;
    let name = file
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("模型名无效")?
        .to_owned();
    let init_bytes = fs::read(dir.join("init.m")).unwrap_or_default();
    let mut init = Vec::new();
    let mut vars: HashMap<String, Vec<f64>> = HashMap::new();
    for l in String::from_utf8_lossy(&init_bytes).lines() {
        let Some((k, v)) = l.split('%').next().and_then(|s| s.split_once('=')) else {
            continue;
        };
        let k = k.trim();
        if k.is_empty()
            || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || v.starts_with('=')
        {
            continue;
        }
        let val_str = v.trim().trim_end_matches(';').trim().to_owned();
        if let Some(nums) = eval_matlab_value(&val_str, &vars) {
            vars.insert(k.to_owned(), nums);
        }
        init.push((k.to_owned(), val_str));
    }

    let signals = parse(&dir.join(format!("{name}bio.m")), "bio")?;
    let mut params = parse(&dir.join(format!("{name}pt.m")), "pt")?;
    let xml_params = extract_slx_xml_params(file);

    for p in &mut params {
        let expected = p.rows * p.cols;
        let candidate = if p.block.is_empty() {
            vars.get(&p.name).cloned()
        } else {
            let leaf = p.block.rsplit('/').next().unwrap_or(&p.block).to_owned();
            xml_params
                .get(&(leaf, p.name.clone()))
                .and_then(|raw| eval_matlab_value(raw, &vars))
        };
        if let Some(vals) = candidate {
            if vals.len() == expected {
                p.default_val = vals;
            }
        }
    }

    Ok(Model {
        signals,
        params,
        name,
        init,
        irq: dir
            .join("pwm_adc_sync/mpcc_ft_irq_log_schema.m")
            .is_file(),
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
    let filled = m.params.iter().filter(|e| !e.default_val.is_empty()).count();
    println!(
        "FT {:?}: {} signals {} params ({} with real defaults)",
        dt,
        m.signals.len(),
        m.params.len(),
        filled
    );
    assert_eq!((m.signals.len(), m.params.len()), (377, 321));
    assert!(m.signals.iter().all(|e| !e.block.is_empty()));
    assert!(m.signals.iter().any(|e| e.block.contains("软保护")));

    let pi_p = m
        .params
        .iter()
        .find(|e| e.block == "PMSM Control/SPEED_LOOP/pi_speed" && e.name == "P")
        .unwrap();
    let pi_i = m
        .params
        .iter()
        .find(|e| e.block == "PMSM Control/SPEED_LOOP/pi_speed" && e.name == "I")
        .unwrap();
    assert_eq!(pi_p.default_val, vec![1.8]);
    assert_eq!(pi_i.default_val, vec![5.0]);

    let reso = m
        .params
        .iter()
        .find(|e| e.block == "PMSM Control/FAST_CONTROL_ISR/CURRENT_LOOP/ctrl_param_reso")
        .unwrap();
    assert_eq!(reso.kind, "vector");
    assert_eq!((reso.rows, reso.cols), (1, 8));
    assert_eq!(reso.default_val, vec![1.0, 800.0, 30.0, 55.0, 1.0, 0.0, 0.35, 0.25]);

    let motor = m
        .params
        .iter()
        .find(|e| e.block == "PMSM Control/FAST_CONTROL_ISR/CURRENT_LOOP/motor_param")
        .unwrap();
    assert_eq!(motor.default_val, vec![0.23, 0.00189, 0.002, 0.0264, 0.0001]);

    let pole = m
        .params
        .iter()
        .find(|e| e.block.is_empty() && e.name == "p")
        .unwrap();
    assert_eq!(pole.default_val, vec![5.0]);
    assert!(m.params.iter().any(|e| e.kind == "col-mat"));
    assert!(dt.as_millis() < 250);
}

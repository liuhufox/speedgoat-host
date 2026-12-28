use crate::Res;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::Read,
    path::Path,
    time::SystemTime,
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
    pub test_point: bool,
}

#[derive(Default, Serialize, Debug, Clone)]
pub struct HostLists {
    pub gains: Vec<String>,
    pub recipe: Vec<String>,
    pub build: Vec<String>,
    pub obs: Vec<String>,
}

#[derive(Serialize)]
pub struct Model {
    pub name: String,
    pub signals: Vec<Entry>,
    pub params: Vec<Entry>,
    pub irq: bool,
    pub has_mldatx: bool,
    pub needs_rebuild: bool,
    pub stop_time: Option<f64>,
    pub init: Vec<(String, String)>,
    pub init_comments: HashMap<String, String>,
    pub host_lists: HostLists,
}

#[derive(Serialize, Debug, Clone)]
pub struct ModelItem {
    pub label: String,
    pub name: String,
    pub path: String,
    pub has_meta: bool,
    pub irq: bool,
}

fn has_irq_schema(dir: &Path) -> bool {
    dir.join("pwm_adc_sync/mpcc_irq_log_schema.m").is_file()
        || dir.join("pwm_adc_sync/mpcc_ft_irq_log_schema.m").is_file()
}

fn resolve_meta_dir(dir: &Path, stem: &str) -> std::path::PathBuf {
    let sub = dir.join("slrt_build");
    if sub.join(format!("{stem}bio.m")).is_file()
        || sub.join(format!("{stem}pt.m")).is_file()
        || sub.join(format!("{stem}.mldatx")).is_file()
    {
        return sub;
    }
    dir.to_path_buf()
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
            if matches!(
                folder,
                "file_scopes"
                    | "slprj"
                    | ".git"
                    | "pwm_adc_sync"
                    | "fpga_io397"
                    | "rs485_sfun"
                    | "slrt_build"
                    | "assets"
            ) {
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
            let meta_dir = resolve_meta_dir(parent, stem);
            let has_meta = meta_dir.join(format!("{stem}bio.m")).is_file()
                && meta_dir.join(format!("{stem}pt.m")).is_file();
            let irq = has_irq_schema(parent);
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
                    let ep = entry.path();
                    if !ep.is_dir() {
                        continue;
                    }
                    let candidate = ep.join("10_Models/speedgoat");
                    if candidate.is_dir() && !roots.contains(&candidate) {
                        roots.push(candidate);
                    }
                    if (ep.join("normal_demo").is_dir()
                        || ep.join("ft_demo").is_dir()
                        || ep.join("three_phase_demo").is_dir())
                        && !roots.contains(&ep)
                    {
                        roots.push(ep);
                    }
                }
            }
        }
    }
    let mut items = Vec::new();
    for r in roots {
        walk_slx(&r, &r, 0, &mut items);
    }
    let mut seen = HashSet::new();
    items.retain(|it| seen.insert(it.path.to_lowercase()));
    items.sort_by(|a, b| {
        let rank = |name: &str| {
            if name.eq_ignore_ascii_case("normal_demo") {
                0
            } else if name.eq_ignore_ascii_case("ft_demo") {
                1
            } else if name.eq_ignore_ascii_case("three_phase_demo") {
                2
            } else if name.eq_ignore_ascii_case("test_demo") {
                3
            } else if name.contains("host_demo") {
                3
            } else {
                4
            }
        };
        rank(&a.name)
            .cmp(&rank(&b.name))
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

fn parse_test_points(xml_path: &Path) -> HashSet<String> {
    let mut pts = HashSet::new();
    let Ok(bytes) = fs::read(xml_path) else {
        return pts;
    };
    let text = String::from_utf8_lossy(&bytes);
    for chunk in text.split("<signal>").skip(1) {
        let Some(body) = chunk.split("</signal>").next() else {
            continue;
        };
        if !body.contains("<sigTestPoint>true</sigTestPoint>") {
            continue;
        }
        if let Some(rest) = body.split("<xpcsigName>").nth(1) {
            if let Some(val) = rest.split("</xpcsigName>").next() {
                let val = decode(val.trim());
                if !val.is_empty() {
                    pts.insert(val);
                    continue;
                }
            }
        }
        if let Some(rest) = body.split("<sigLabel>").nth(1) {
            if let Some(val) = rest.split("</sigLabel>").next() {
                let val = decode(val.trim());
                if !val.is_empty() {
                    pts.insert(val);
                }
            }
        }
    }
    pts
}

// ---------- 轻量 MATLAB 数值表达式求值器 ----------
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

fn parse_cell_strings(text: &str, var_name: &str) -> Vec<String> {
    let mut joined = String::new();
    let mut collecting = false;
    for raw_line in text.lines() {
        let line = raw_line.split('%').next().unwrap_or("").trim();
        if !collecting {
            if let Some((lhs, rhs)) = line.split_once('=') {
                if lhs.trim() == var_name && !rhs.starts_with('=') {
                    collecting = true;
                    joined.push_str(rhs.trim_end_matches("..."));
                    if rhs.contains('}') {
                        break;
                    }
                }
            }
        } else {
            joined.push(' ');
            joined.push_str(line.trim_end_matches("..."));
            if line.contains('}') {
                break;
            }
        }
    }
    let mut out = Vec::new();
    let bytes = joined.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\'' {
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != b'\'' {
                i += 1;
            }
            if i <= bytes.len() {
                let s = joined[start..i].trim();
                if !s.is_empty() {
                    out.push(s.to_owned());
                }
            }
        }
        i += 1;
    }
    out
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

fn extract_slx_stop_time(slx_path: &Path) -> Option<String> {
    let file = File::open(slx_path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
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
            || (name.starts_with("simulink/configSet") && name.ends_with(".xml")))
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
        for line in xml.lines() {
            let t = line.trim();
            if let Some(rest) = t.strip_prefix("<P Name=\"StopTime\">") {
                if let Some((val, _)) = rest.split_once("</P>") {
                    let s = decode(val.trim());
                    if !s.is_empty() {
                        return Some(s);
                    }
                }
            }
        }
    }
    None
}

fn compute_recipe_stop_time(vars: &HashMap<String, Vec<f64>>) -> Option<f64> {
    let speeds = vars.get("EXP_SPEED_RPM")?;
    let repeats = vars.get("EXP_REPEAT_COUNT")?;
    let torques = vars.get("EXP_TORQUE_PCT")?;
    let n = speeds.len();
    if n == 0 || repeats.len() != n || torques.len() != n {
        return None;
    }
    let stage = vars.get("EXP_STAGE_HOLD_S");
    let t_noload = vars
        .get("T_NOLOAD_HOLD")
        .and_then(|v| v.first().copied())
        .unwrap_or(6.0);
    let t_load = vars
        .get("T_LOAD_HOLD")
        .and_then(|v| v.first().copied())
        .unwrap_or(8.0);
    let t_unload = vars
        .get("T_UNLOAD_HOLD")
        .and_then(|v| v.first().copied())
        .unwrap_or(2.0);
    let accel = vars.get("EXP_ACCEL_RPMPS");
    let decel = vars.get("EXP_DECEL_RPMPS");
    let motion_tbl = vars.get("EXP_MOTION_TABLE");
    let prep_ev = vars.get("EXP_PREP_EVENTS_S");
    let timing = vars.get("EXP_TIMING_S");

    let t_prep = vars
        .get("T_PREP_END")
        .and_then(|v| v.first().copied())
        .or_else(|| prep_ev.and_then(|v| v.get(5).copied()))
        .unwrap_or(2.0);
    let zero_hold = vars
        .get("EXP_ZERO_HOLD_S")
        .and_then(|v| v.first().copied())
        .or_else(|| timing.and_then(|v| v.get(1).copied()))
        .unwrap_or(1.0);
    let gap_rep = vars
        .get("EXP_GAP_REPEAT_S")
        .and_then(|v| v.first().copied())
        .or_else(|| timing.and_then(|v| v.get(2).copied()))
        .unwrap_or(2.0);
    let gap_spd = vars
        .get("EXP_GAP_SPEED_S")
        .and_then(|v| v.first().copied())
        .or_else(|| timing.and_then(|v| v.get(3).copied()))
        .unwrap_or(3.0);
    let ts_i = vars
        .get("Ts_i")
        .and_then(|v| v.first().copied())
        .filter(|v| *v > 0.0)
        .unwrap_or(1e-4);

    let mut t_small = 0.0f64;
    let mut t_gaps = 0.0f64;
    let mut enabled = 0usize;
    for i in 0..n {
        let rep = repeats[i];
        if rep <= 0.0 || !rep.is_finite() {
            continue;
        }
        enabled += 1;
        t_gaps += (rep - 1.0).max(0.0) * (zero_hold + gap_rep - t_prep);
        let a = accel
            .and_then(|v| v.get(i).copied())
            .or_else(|| motion_tbl.and_then(|v| v.get(i).copied()))
            .filter(|v| *v > 0.0)?;
        let d = decel
            .and_then(|v| v.get(i).copied())
            .or_else(|| motion_tbl.and_then(|v| v.get(n + i).copied()))
            .filter(|v| *v > 0.0)?;
        let motion_t = speeds[i] / a + speeds[i] / d;
        let (h0, h1, h2) = if let Some(st) = stage.filter(|v| v.len() >= 3 * n) {
            (st[i], st[n + i], st[2 * n + i])
        } else {
            (t_noload, t_load, t_unload)
        };
        let hold_t = if torques[i] > 1e-9 { h0 + h1 + h2 } else { h0 };
        t_small += rep * (t_prep + motion_t + hold_t);
    }
    if enabled == 0 {
        return None;
    }
    t_gaps += (enabled.saturating_sub(1) as f64) * (zero_hold + gap_spd - t_prep);
    let t_batch = t_small + t_gaps + zero_hold;
    let t_stop = (t_batch / ts_i).ceil() * ts_i;
    if t_stop.is_finite() && t_stop > 0.0 && t_stop < 1e8 {
        Some(t_stop)
    } else {
        None
    }
}

fn mtime(p: &Path) -> Option<SystemTime> {
    fs::metadata(p).ok().and_then(|m| m.modified().ok())
}

pub fn read(file: &Path) -> Res<Model> {
    let dir = file.parent().ok_or("模型目录无效")?;
    let name = file
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("模型名无效")?
        .to_owned();
    let init_path = dir.join("init.m");
    let init_bytes = fs::read(&init_path).unwrap_or_default();
    let init_text = String::from_utf8_lossy(&init_bytes);

    let mut init = Vec::new();
    let mut init_comments: HashMap<String, String> = HashMap::new();
    let mut vars: HashMap<String, Vec<f64>> = HashMap::new();
    let mut prev_comment: Option<String> = None;
    for l in init_text.lines() {
        let trimmed = l.trim();
        if trimmed.is_empty() {
            prev_comment = None;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix('%') {
            let c = rest.trim_start_matches(['%', '-', '=', ' ']).trim();
            if !c.is_empty() && !trimmed.starts_with("%%") {
                prev_comment = Some(c.to_owned());
            } else {
                prev_comment = None;
            }
            continue;
        }
        let (code_part, inline_comment) = match l.split_once('%') {
            Some((a, b)) => (a, Some(b.trim().to_owned()).filter(|s| !s.is_empty())),
            None => (l, None),
        };
        let Some((k, v)) = code_part.split_once('=') else {
            prev_comment = None;
            continue;
        };
        let k = k.trim();
        if k.is_empty()
            || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || v.starts_with('=')
        {
            prev_comment = None;
            continue;
        }
        let val_str = v.trim().trim_end_matches(';').trim().to_owned();
        if let Some(nums) = eval_matlab_value(&val_str, &vars) {
            vars.insert(k.to_owned(), nums);
        }
        if !k.starts_with("HOST_") {
            init.push((k.to_owned(), val_str));
            if let Some(note) = inline_comment.or_else(|| prev_comment.clone()) {
                init_comments.insert(k.to_owned(), note);
            }
        }
        prev_comment = None;
    }

    let host_lists = HostLists {
        gains: parse_cell_strings(&init_text, "HOST_GAIN_PARAMS"),
        recipe: parse_cell_strings(&init_text, "HOST_RECIPE_PARAMS"),
        build: parse_cell_strings(&init_text, "HOST_BUILD_PARAMS"),
        obs: parse_cell_strings(&init_text, "HOST_OBS_SIGNALS"),
    };

    let meta_dir = resolve_meta_dir(dir, &name);
    let bio_path = meta_dir.join(format!("{name}bio.m"));
    let pt_path = meta_dir.join(format!("{name}pt.m"));
    let has_bio_pt = bio_path.is_file() && pt_path.is_file();

    let mut signals = if has_bio_pt {
        parse(&bio_path, "bio")?
    } else {
        Vec::new()
    };
    if !signals.is_empty() {
        let tp_set = parse_test_points(&meta_dir.join(format!("{name}.xml")));
        for s in &mut signals {
            if tp_set.contains(&s.block) || (!s.name.is_empty() && tp_set.contains(&s.name)) {
                s.test_point = true;
            }
        }
    }

    let mut params = if has_bio_pt {
        parse(&pt_path, "pt")?
    } else {
        Vec::new()
    };
    if !params.is_empty() {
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
    }

    let mldatx_path = meta_dir.join(format!("{name}.mldatx"));
    let has_mldatx = mldatx_path.is_file();
    let needs_rebuild = !has_bio_pt
        || match mtime(&mldatx_path) {
            None => true,
            Some(mt_bin) => {
                mtime(file).is_some_and(|t| t > mt_bin)
                    || mtime(&init_path).is_some_and(|t| t > mt_bin)
            }
        };

    let raw_stop = extract_slx_stop_time(file);
    let stop_time = match raw_stop.as_deref() {
        Some(s) if s.eq_ignore_ascii_case("inf") => None,
        Some(s) => eval_scalar(s, &vars)
            .filter(|v| v.is_finite() && *v > 0.0 && *v < 1e8)
            .or_else(|| compute_recipe_stop_time(&vars)),
        None => compute_recipe_stop_time(&vars),
    };

    Ok(Model {
        signals,
        params,
        name,
        init,
        init_comments,
        irq: has_irq_schema(dir),
        has_mldatx,
        needs_rebuild,
        stop_time,
        host_lists,
    })
}

pub fn update_init_var(slx_file: &Path, var_name: &str, new_expr: &str) -> Res<Model> {
    if var_name.is_empty()
        || !var_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
        || var_name.starts_with(|c: char| c.is_ascii_digit())
    {
        return Err("无效的变量名".into());
    }
    let expr = new_expr.trim();
    if expr.is_empty()
        || expr.contains(['\r', '\n', '%', ';', '!', '\'', '"'])
        || expr.len() > 160
    {
        return Err("表达式包含不允许的字符（仅支持纯数值、四则运算与方括号数组）".into());
    }
    let dir = slx_file.parent().ok_or("模型目录无效")?;
    let init_path = dir.join("init.m");
    let raw = fs::read_to_string(&init_path).map_err(|e| format!("读取 init.m 失败：{e}"))?;

    let mut vars: HashMap<String, Vec<f64>> = HashMap::new();
    for l in raw.lines() {
        if let Some((k, v)) = l.split('%').next().and_then(|s| s.split_once('=')) {
            let k = k.trim();
            if !v.starts_with('=') {
                let val_str = v.trim().trim_end_matches(';').trim();
                if let Some(nums) = eval_matlab_value(val_str, &vars) {
                    vars.insert(k.to_owned(), nums);
                }
            }
        }
    }
    if eval_matlab_value(expr, &vars).is_none() {
        return Err(format!("表达式无法求值为有效数值或矩阵：{expr}"));
    }

    let eol = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let mut replaced = false;
    let mut out_lines: Vec<String> = Vec::new();
    for line in raw.lines() {
        let code_part = line.split('%').next().unwrap_or("");
        let comment_part = if let Some(idx) = line.find('%') {
            &line[idx..]
        } else {
            ""
        };
        if !replaced {
            if let Some((lhs, rhs)) = code_part.split_once('=') {
                if lhs.trim() == var_name && !rhs.starts_with('=') {
                    let trailing_semi = if code_part.trim_end().ends_with(';') {
                        ";"
                    } else {
                        ""
                    };
                    let new_line = if comment_part.is_empty() {
                        format!("{}= {}{}", lhs, expr, trailing_semi)
                    } else {
                        format!("{}= {}{} {}", lhs, expr, trailing_semi, comment_part)
                    };
                    out_lines.push(new_line);
                    replaced = true;
                    continue;
                }
            }
        }
        out_lines.push(line.to_owned());
    }
    if !replaced {
        return Err(format!("init.m 中未找到变量 {var_name} 的赋值行"));
    }
    let mut final_text = out_lines.join(eol);
    if raw.ends_with('\n') {
        final_text.push_str(eol);
    }
    let tmp = dir.join("init.m.tmp");
    fs::write(&tmp, final_text.as_bytes()).map_err(|e| format!("写入临时文件失败：{e}"))?;
    fs::rename(&tmp, &init_path).map_err(|e| format!("更新 init.m 失败：{e}"))?;
    read(slx_file)
}

#[test]
fn slrt_build_and_uncompiled_renamed_model() {
    let dir = crate::test_dir("slrt_build_layout");
    let _ = fs::remove_dir_all(&dir);
    let build = dir.join("slrt_build");
    fs::create_dir_all(&build).unwrap();
    let slx = dir.join("custom_smc.slx");
    fs::write(&slx, b"").unwrap();
    fs::write(dir.join("init.m"), "Vdc = 72; % DC bus\n").unwrap();

    // Before compile: no bio/pt yet -> graceful uncompiled model, needs_rebuild == true
    let m0 = read(&slx).unwrap();
    assert_eq!(m0.name, "custom_smc");
    assert!(m0.signals.is_empty() && m0.params.is_empty());
    assert!(m0.needs_rebuild && !m0.has_mldatx);
    assert_eq!(m0.init_comments.get("Vdc").map(String::as_str), Some("DC bus"));

    // After compile in slrt_build/: resolves metadata cleanly
    fs::write(
        build.join("custom_smcbio.m"),
        "bio(1).blkName='CONTROL/x';\nbio(1).sigName='x';\nbio(1).portIdx=0;\nbio(1).dim=[1,1];\nbio(1).sigWidth=1;\n",
    )
    .unwrap();
    fs::write(
        build.join("custom_smcpt.m"),
        "pt(1).blockname='CONTROL/CURRENT_LOOP/SMC/c_smc';\npt(1).paramname='Value';\npt(1).class='scalar';\npt(1).nrows=1;\npt(1).ncols=1;\n",
    )
    .unwrap();
    fs::write(build.join("custom_smc.mldatx"), b"bin").unwrap();
    let m1 = read(&slx).unwrap();
    assert_eq!((m1.signals.len(), m1.params.len()), (1, 1));
    assert!(m1.has_mldatx);
}

#[test]
fn recipe_stop_time_matches_init_formula() {
    let mut vars: HashMap<String, Vec<f64>> = HashMap::new();
    vars.insert("EXP_SPEED_RPM".into(), vec![200.0, 500.0, 800.0]);
    vars.insert("EXP_REPEAT_COUNT".into(), vec![1.0, 1.0, 0.0]);
    vars.insert("EXP_TORQUE_PCT".into(), vec![0.0, 0.0, 0.0]);
    vars.insert("EXP_ACCEL_RPMPS".into(), vec![500.0, 500.0, 500.0]);
    vars.insert("EXP_DECEL_RPMPS".into(), vec![150.0, 150.0, 150.0]);
    vars.insert("T_PREP_END".into(), vec![2.0]);
    vars.insert("EXP_ZERO_HOLD_S".into(), vec![1.0]);
    vars.insert("EXP_GAP_REPEAT_S".into(), vec![2.0]);
    vars.insert("EXP_GAP_SPEED_S".into(), vec![3.0]);
    vars.insert("T_NOLOAD_HOLD".into(), vec![6.0]);
    vars.insert("T_LOAD_HOLD".into(), vec![8.0]);
    vars.insert("T_UNLOAD_HOLD".into(), vec![2.0]);
    vars.insert("Ts_i".into(), vec![1e-4]);
    let t = compute_recipe_stop_time(&vars).unwrap();
    assert!((t - 25.0667).abs() < 1e-3, "got {t}");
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
    assert!(m.irq);
    assert!(dt.as_millis() < 250);
}

#[test]
fn update_init_preserves_comments() {
    let dir = crate::test_dir("init_edit");
    let init_p = dir.join("init.m");
    let slx_p = dir.join("dummy.slx");
    fs::write(&slx_p, b"").unwrap();
    fs::write(
        dir.join("dummybio.m"),
        "bio(1).blkName='CONTROL/x';\nbio(1).sigName='x';\nbio(1).portIdx=0;\nbio(1).dim=[1,1];\nbio(1).sigWidth=1;\n",
    )
    .unwrap();
    fs::write(
        dir.join("dummypt.m"),
        "pt(1).blockname='CONTROL/kp';\npt(1).paramname='Value';\npt(1).class='scalar';\npt(1).nrows=1;\npt(1).ncols=1;\n",
    )
    .unwrap();
    fs::write(
        &init_p,
        "Vdc = 72; % DC bus\nRs = 0.23; % ohm\nHOST_BUILD_PARAMS = {'Vdc','Rs'};\n",
    )
    .unwrap();
    let m = update_init_var(&slx_p, "Vdc", "80").unwrap();
    assert_eq!(
        m.init.iter().find(|(k, _)| k == "Vdc").unwrap().1,
        "80"
    );
    assert_eq!(m.host_lists.build, vec!["Vdc", "Rs"]);
    let updated = fs::read_to_string(&init_p).unwrap();
    assert!(updated.contains("Vdc = 80; % DC bus"));
    assert!(update_init_var(&slx_p, "Vdc", "system('calc')").is_err());
}

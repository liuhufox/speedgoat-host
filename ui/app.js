"use strict";
const $ = id => document.getElementById(id);
const T = window.__TAURI__;
const invoke = T.core.invoke;
const request = (cmd, q = {}) => invoke("control", { cmd, q });
const show = (id, value) => ($(id).textContent = value);
const log = (text, err = false) => {
  show("log", text);
  $("log").title = text;
  $("log").classList.toggle("err", err);
};
const safe = fn => async (...a) => {
  try { return await fn(...a); } catch (e) { log(String(e), true); }
};
const on = (id, fn) => ($(id).onclick = safe(fn));

function make(tag, parent, text, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  parent.append(e);
  return e;
}
function options(id, list, value) {
  const el = $(id);
  el.replaceChildren();
  for (const x of list) {
    const [v, label] = Array.isArray(x) ? x : [x, x];
    el.add(new Option(label, v));
  }
  el.value = value;
  if (el.selectedIndex < 0 && el.options.length) el.selectedIndex = 0;
}
function confirmAction(title, text) {
  show("title", title);
  show("description", text);
  const dlg = $("action");
  dlg.returnValue = "no";
  dlg.showModal();
  return new Promise(resolve => {
    $("ok").onclick = () => dlg.close("yes");
    dlg.onclose = () => resolve(dlg.returnValue === "yes");
  });
}

document.querySelectorAll(".x").forEach(x => {
  x.onclick = () => x.closest("dialog").close("no");
});
on("about", () => $("author").showModal());

const demo = {
  name: "双三相 PMSM · 内置闭环仿真",
  irq: false,
  init: [
    ["EXP_SPEED_RPM", "[0 500 1000]"],
    ["Ts_i", "1e-4 (10 kHz)"],
    ["Mode", "内置高保真物理模拟器"]
  ],
  params: ["P", "I"].map((name, i) => ({
    name, id: i + 1, block: "PMSM Control/SPEED_LOOP/pi_speed",
    kind: "scalar", rows: 1, cols: 1, symbol: "sim_pi_" + name
  })),
  signals: ["实测转速", "给定转速", "轴端扭矩", "机械功率", "A 相电流", "B 相电流", "C 相电流"].map((name, i) => ({
    name, id: i + 1, block: ["n_meas", "n_ref", "torque", "power", "ia", "ib", "ic"][i],
    cols: 1, rows: 1, symbol: ""
  }))
};

let mock = true, connected = false, loaded = false, running = false, saving = false, pending = false, locked = true;
let model = demo, path = "", key = "", view = null, tab = "pins";
let params = {}, initial = {}, mockValues = { 1: [1], 2: [1] };
let scannedModels = [];
let folder = localStorage.folder || "";
let port = "";
let scope = false;
let scopeAddr = localStorage.scopeAddr || "192.168.8.2:5025";
let scopeChannels = JSON.parse(localStorage.scopeChannels || "[2,3,4]");
let scopeGains = JSON.parse(localStorage.scopeGains || "{\"1\":100,\"2\":100,\"3\":100,\"4\":100}");
let last = "", samples = [], data = [], chart = null, cursors = [], measuring = false, series = [], replaying = false, preview = [];

function isBuiltInDemo() {
  return mock && !path;
}

function sync() {
  const busy = running || saving || pending;
  for (const k of ["open", "modelList", "connect", "build", "load", "start", "devices", "real", "mock", "speed", "tail", "install", "replay", "browse", "folder", "retry"]) {
    if ($(k)) $(k).disabled = busy;
  }
  $("start").disabled = busy || (!mock && !loaded);
  $("stop").disabled = (!running && (!connected || mock)) || saving;
  $("connect").disabled = pending || (running && !connected);
  $("build").disabled = $("load").disabled = busy || !path || !connected;
  $("stop").classList.toggle("lock", locked && running);
  show("stop", locked && running ? "🔒 停机锁定" : "安全停机");
  $("lamp").classList.toggle("on", running);
  show("connect", connected ? "断开连接" : "连接目标机");
  show("link", mock ? (path ? "离线浏览" : "本地模拟") : loaded ? "已下载" : connected ? "已连接" : "未连接");
  show("dyn", mock ? "模拟 · 100 Hz" : (port || "未启用"));
  show("rtm", mock ? "模拟 · CH2/3/4" : (scope ? `自动跟随 · CH${scopeChannels.join("/")}` : "未启用"));
  show("slrt", mock ? "离线模拟" : (connected ? "R2019a 就绪" : "未连接"));
  $("tools").hidden = mock;
  $("real").classList.toggle("active", !mock);
  $("mock").classList.toggle("active", mock);
}

async function work(fn) {
  if (pending) return;
  pending = true; sync();
  try { return await fn(); } finally { pending = false; sync(); }
}

function persist() {
  if (key && view) localStorage.setItem(key, JSON.stringify(view));
}

function renderRecipe(m) {
  const box = $("recipeBox"), grid = $("recipeGrid");
  const rows = (m.init || []).filter(([k]) => /^(EXP_|Ld|Lq|Rs|psif|Ts_|T_STOP|p$|Mode$)/i.test(k)).slice(0, 14);
  if (!rows.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  grid.replaceChildren();
  for (const [k, v] of rows) {
    const row = make("div", grid, null, "recipe-row");
    make("span", row, k);
    const val = make("span", row, v);
    val.title = v;
  }
}

function selectModel(m) {
  model = m;
  key = "sgview3:" + (isBuiltInDemo() ? "demo" : path);
  const defaults = m.params
    .filter(e => (/pi_speed$/i.test(e.block) && ["P", "I"].includes(e.name)) || /ctrl_param_(reso|int)$/i.test(e.block))
    .map(e => e.id);
  const speed = m.signals.find(s => s.block.endsWith("FAST_TELEMETRY/n_meas"))
    || m.signals.find(s => s.block.endsWith("/n_meas") || s.name === "n_meas");
  const saved = JSON.parse(localStorage.getItem(key) || "null");
  view = saved || {
    pins: defaults,
    signals: isBuiltInDemo() ? [1, 2, 3] : [],
    speed: speed?.block || "",
    tail: "",
    presets: [],
    elements: {}
  };
  if (!Array.isArray(view.presets)) view.presets = [];
  view.pins = view.pins.filter(id => model.params[id - 1]);
  view.signals = view.signals.filter(id => model.signals[id - 1]);

  const scalarSignals = m.signals.filter(e => e.rows * e.cols === 1);
  const speedPaths = scalarSignals
    .filter(e => {
      const leaf = (e.block.split("/").pop() || e.name || "").toLowerCase();
      return /(n_meas|speed|rpm|wm|we)/.test(leaf) && !/(duty|abort|state|fault|enable|flag|reset)/.test(leaf);
    })
    .map(e => [e.block, e.block.split("/").pop() + " · " + e.id]);
  const tailPaths = scalarSignals.map(e => [e.block, e.block.split("/").pop() + " · " + e.id]);
  if (view.speed && !speedPaths.some(([p]) => p === view.speed)) view.speed = speed?.block || "";
  options("speed", [["", "未映射（始终维持安全锁定）"], ...speedPaths], view.speed);
  options("tail", [["", "未映射"], ...tailPaths], view.tail);
  for (const k of ["speed", "tail"]) {
    $(k).title = $(k).value;
    $(k).onchange = () => { view[k] = $(k).title = $(k).value; persist(); };
  }

  const metaDesc = isBuiltInDemo()
    ? "内置双三相 PMSM 物理模拟器 · 支持在线调 P / I"
    : `${m.irq ? "10 kHz IRQ FIFO 模型" : "标准 SLRT 模型"} · ${m.signals.length} 条信号 / ${m.params.length} 项可调参数`;
  show("modelMeta", metaDesc);
  $("modelMeta").title = path || m.name;
  show("params", `参数 ${m.params.length}`);
  show("signals", `信号 ${m.signals.length}`);
  renderRecipe(m);

  params = isBuiltInDemo() ? mockValues : {};
  initial = isBuiltInDemo() ? { 1: [1], 2: [1] } : {};
  tab = view.tab || (view.pins.length ? "pins" : "params");
  $("search").value = "";
  renderPresets();
  render();
  sync();
}

function fuzzy(s, q) {
  s = s.toLowerCase();
  let j = 0;
  for (const c of q.toLowerCase().replace(/\s/g, "")) {
    j = s.indexOf(c, j) + 1;
    if (!j) return false;
  }
  return true;
}

async function read(ids) {
  if (!ids.length || isBuiltInDemo()) return;
  if (!loaded) throw Error("请先连接并下载应用至 TargetPC1");
  const result = await request("get_params", { indices: ids });
  ids.forEach((id, i) => {
    params[id] = [result.values[i]].flat();
    initial[id] ??= params[id].slice();
  });
}

async function write(id, value) {
  const useMock = isBuiltInDemo();
  if (!useMock && !loaded) throw Error("当前仅浏览模型元数据；在线写入需先切至真机并下载应用");
  const e = model.params[id - 1];
  const expected = e.rows * e.cols;
  if (value.length !== expected || !value.every(Number.isFinite)) {
    throw Error(`需要 ${expected} 个有效数值`);
  }
  if (!initial[id]) await read([id]);
  const r = await request("set_param", { mock: useMock, index: id, value });
  if (!r.verified) throw Error("参数写入后回读不一致");
  params[id] = [r.value].flat();
  log(`${e.name} 已写入并回读校验通过 · [${params[id].join(", ")}]`);
}

function signalPath(s) {
  return s.block + (s.rows * s.cols > 1 ? "/s" + (view.elements[s.id] || 1) : "");
}

function renderPresets() {
  const box = $("presets");
  box.replaceChildren();
  if (!view?.presets?.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  view.presets.forEach((p, idx) => {
    const chip = make("span", box, null, "preset-chip");
    const applyBtn = make("button", chip, p.name);
    applyBtn.title = `应用预设「${p.name}」（${p.rows.length} 项参数）`;
    applyBtn.onclick = safe(() => work(async () => {
      if (!p.rows.length) return;
      if (p.rows.some(r => r.name !== model.params[r.id - 1]?.name || r.block !== model.params[r.id - 1]?.block)) {
        throw Error("预设与当前模型参数表不匹配");
      }
      if (!isBuiltInDemo()) {
        const previewTxt = p.rows.map(r => `${r.name} → [${r.value.join(", ")}]`).join("\n");
        if (!await confirmAction(`应用预设「${p.name}」`, previewTxt)) return;
        await read(p.rows.map(r => r.id));
      }
      const applied = [];
      try {
        for (const r of p.rows) {
          const old = params[r.id]?.slice();
          await write(r.id, r.value);
          applied.push([r.id, old]);
        }
        log(`已应用预设「${p.name}」`);
      } catch (err) {
        const rbErrs = [];
        for (const [id, v] of applied.reverse()) {
          if (v) {
            try { await write(id, v); } catch (re) { rbErrs.push(`${id}: ${re}`); }
          }
        }
        throw Error(rbErrs.length ? `${err}（部分回滚失败：${rbErrs.join("; ")}）` : String(err));
      } finally {
        render();
      }
    }));
    const delBtn = make("button", chip, "×", "del");
    delBtn.title = "删除预设";
    delBtn.onclick = () => {
      view.presets.splice(idx, 1);
      persist();
      renderPresets();
    };
  });
}

function render() {
  for (const id of ["params", "pins", "signals"]) $(id).classList.toggle("active", id === tab);
  const list = $("items"), scroll = list.scrollTop;
  list.replaceChildren();
  const q = $("search").value.trim();
  const frag = document.createDocumentFragment();
  const canWrite = isBuiltInDemo() || loaded;

  function item(e, sig) {
    if (!fuzzy([e.id, e.block, e.name, e.kind, e.symbol].join(" "), q)) return;
    const card = make("div", frag, null, "item");
    const line = make("div", card, null, "row");
    if (sig) {
      const box = make("input", line);
      box.type = "checkbox";
      box.checked = view.signals.includes(e.id);
      box.disabled = running && !isBuiltInDemo();
      box.onchange = () => {
        view.signals = box.checked ? [...view.signals, e.id] : view.signals.filter(i => i !== e.id);
        persist();
        if (isBuiltInDemo()) draw(data);
      };
    } else {
      const pin = view.pins.includes(e.id);
      const star = make("button", line, pin ? "★" : "☆", "star" + (pin ? " pinned" : ""));
      star.title = pin ? "取消钉选" : "钉选到常用调参台";
      star.onclick = () => {
        view.pins = pin ? view.pins.filter(i => i !== e.id) : [...view.pins, e.id];
        persist();
        render();
      };
    }
    const labelName = isBuiltInDemo() && !sig ? (e.id === 1 ? "速度环比例 P" : "速度环积分 I") : (e.name || e.block.split("/").pop());
    make("div", line, labelName, "key").title = labelName;
    make("small", line, `${sig ? "BIO" : e.kind} · ${e.rows}×${e.cols}`);
    make("div", card, e.block || "工作区全局变量", "hint");

    if (sig) {
      if (e.rows * e.cols > 1) {
        const actions = make("div", card, null, "row");
        make("small", actions, "元素索引");
        const index = make("input", actions);
        index.type = "number";
        index.value = view.elements[e.id] || 1;
        index.min = 1;
        index.max = e.rows * e.cols;
        index.disabled = running;
        index.onchange = () => {
          if (!index.checkValidity() || !index.value) index.value = 1;
          view.elements[e.id] = +index.value;
          persist();
        };
      }
      return;
    }

    const total = e.rows * e.cols;
    const curVals = params[e.id] || [];
    let getInputValues;

    if (total > 1 && total <= 16) {
      // 现代化分格数字矩阵编辑器（1×8 向量 / 3×3 矩阵等）
      const grid = make("div", card, null, "vec-grid");
      const cells = [];
      for (let idx = 0; idx < total; idx++) {
        const cell = make("div", grid, null, "vec-cell");
        make("span", cell, `[${idx + 1}]`);
        const inp = make("input", cell);
        inp.value = curVals[idx] != null ? String(curVals[idx]) : "";
        inp.disabled = !canWrite;
        inp.onpaste = ev => {
          const txt = (ev.clipboardData || window.clipboardData).getData("text").trim();
          const parts = txt.split(/[\s,，;]+/).filter(Boolean);
          if (parts.length > 1) {
            ev.preventDefault();
            if (idx + parts.length > cells.length) {
              log(`粘贴数据长度（${parts.length}）超出剩余格数（${cells.length - idx}），已取消粘贴`, true);
              return;
            }
            parts.forEach((v, k) => { cells[idx + k].value = v; });
          }
        };
        inp.onkeydown = ev => { if (ev.key === "Enter") saveBtn.click(); };
        cells.push(inp);
      }
      getInputValues = () => cells.map(c => {
        const t = c.value.trim();
        return t === "" ? NaN : Number(t);
      });
    } else {
      const row = make("div", card, null, "row");
      const inp = make("input", row);
      inp.placeholder = total === 1 ? (canWrite ? "输入数值" : "连真机下载后可读") : "按列排列，空格分隔";
      inp.value = curVals.join(" ");
      inp.disabled = !canWrite;
      inp.onkeydown = ev => { if (ev.key === "Enter") saveBtn.click(); };
      getInputValues = () => inp.value.trim().split(/[\s,，;]+/).filter(Boolean).map(Number);
      if (!isBuiltInDemo()) {
        const refresh = make("button", row, "读取");
        refresh.disabled = !loaded;
        refresh.onclick = safe(async () => { await read([e.id]); render(); });
      }
      var saveBtn = make("button", row, "写入");
      saveBtn.disabled = !canWrite;
      saveBtn.onclick = safe(async () => {
        const v = getInputValues();
        if (!v.length) throw Error("请输入参数值");
        if (!isBuiltInDemo() && !await confirmAction("确认在线写入参数", `${e.block || "工作区"} / ${e.name}\n→ [${v.join(", ")}]`)) return;
        await write(e.id, v);
        render();
      });
      return;
    }

    const actions = make("div", card, null, "row");
    make("div", actions, null, "grow");
    if (!isBuiltInDemo()) {
      const refresh = make("button", actions, "读取全部");
      refresh.disabled = !loaded;
      refresh.onclick = safe(async () => { await read([e.id]); render(); });
    }
    var saveBtn = make("button", actions, "写入并校验");
    saveBtn.disabled = !canWrite;
    saveBtn.onclick = safe(async () => {
      const v = getInputValues();
      if (v.length !== total || !v.every(Number.isFinite)) throw Error(`请填全 ${total} 个有效数字`);
      if (!isBuiltInDemo() && !await confirmAction("确认在线写入数组", `${e.block || "工作区"} / ${e.name} (${e.rows}×${e.cols})\n→ [${v.join(", ")}]`)) return;
      await write(e.id, v);
      render();
    });
  }

  if (tab !== "signals" || q) {
    model.params.forEach(e => {
      if (q || tab !== "pins" || view.pins.includes(e.id)) item(e, false);
    });
  }
  if (tab === "signals" || q) {
    model.signals.forEach(e => item(e, true));
  }
  if (!frag.childNodes.length) {
    make("p", frag, q ? "没有匹配的参数或信号" : tab === "pins" ? "在「参数」页点击星标 ☆ 即可钉选到此处" : "请选择包含信号表与参数表的模型");
  }
  list.append(frag);
  list.scrollTop = scroll;
}

for (const k of ["pins", "params", "signals"]) {
  on(k, () => { view.tab = tab = k; persist(); $("search").value = ""; render(); });
}
$("search").oninput = render;

on("snapshot", async () => {
  if (!view.pins.length) throw Error("请先钉选常用参数");
  if (!isBuiltInDemo()) await read(view.pins);
  $("presetName").value = `预设 ${view.presets.length + 1}`;
  $("presetDialog").showModal();
  $("presetName").select();
});
on("savePresetOk", () => {
  const name = $("presetName").value.trim();
  if (!name) throw Error("请输入预设名称");
  const rows = view.pins.map(id => ({
    id, block: model.params[id - 1].block, name: model.params[id - 1].name, value: (params[id] || [0]).slice()
  }));
  const idx = view.presets.findIndex(p => p.name === name);
  if (idx >= 0) view.presets[idx] = { name, rows };
  else view.presets.push({ name, rows });
  persist();
  $("presetDialog").close();
  renderPresets();
  log(`已保存参数预设「${name}」（${rows.length} 项）`);
});

on("reset", () => work(async () => {
  const rows = view.pins.map(id => ({ id, value: initial[id] }));
  if (!rows.length || rows.some(r => !r.value)) throw Error("暂无可恢复的初始参数值");
  if (!isBuiltInDemo() && !await confirmAction("恢复初始值", rows.map(r => `${model.params[r.id - 1].name} → ${r.value.join(" ")}`).join("\n"))) return;
  const applied = [];
  try {
    for (const r of rows) {
      const old = params[r.id]?.slice();
      await write(r.id, r.value);
      applied.push([r.id, old]);
    }
  } catch (err) {
    for (const [id, v] of applied.reverse()) {
      if (v) { try { await write(id, v); } catch (_) {} }
    }
    throw err;
  } finally {
    render();
  }
}));

const colors = ["#4ce3bf", "#8aa0b8", "#ffb863", "#7cbcff", "#c7a3ff", "#f2819f", "#5fd0eb"];
const base = [
  ["实测 rpm", p => p.rpm, "n"],
  ["给定 rpm", p => p.target, "n"],
  ["扭矩 N·m", p => p.meter_valid ? p.torque : null, "a"],
  ["功率 W", p => p.meter_valid ? p.power : null, "p"],
  ...["A", "B", "C"].map((c, i) => [c + " 相 A", p => p.phase?.[i], "a"])
];

function metrics(p) {
  const fixed = (x, n) => Number.isFinite(x) ? x.toFixed(n) : "—";
  show("n", fixed(p?.rpm, 1));
  show("tor", p?.meter_valid ? fixed(p?.torque, 2) : "—");
  show("watts", p?.meter_valid ? fixed(p?.power, 1) : "—");
  show("elapsed", fixed(p?.t || 0, 2));
}

function draw(rows) {
  data = rows; cursors = [];
  chart?.destroy();
  const extra = view.signals.map((id, i) => [model.signals[id - 1].block.split("/").pop(), p => p.extra?.[i], "a"]);
  series = isBuiltInDemo() ? base : [base[0], base[2], base[3], ["轴端 rpm", p => p.shaft, "n"], ...extra];
  const lines = series.map(([label, , scale], i) => ({
    label, scale, stroke: colors[i % colors.length], width: i === 0 ? 2 : 1.5,
    dash: isBuiltInDemo() && i === 1 ? [6, 4] : [],
    show: isBuiltInDemo() ? view.signals.includes(i + 1) : (i === 0 || i >= 4 || !!port),
    points: { show: false }
  }));
  const box = $("plot");
  const axis = { stroke: "#8397ac", font: "11.5px Consolas", grid: { stroke: "#1d2a38", width: 1 }, ticks: { show: false }, gap: 8 };
  const opts = {
    width: Math.max(100, box.clientWidth),
    height: Math.max(100, box.clientHeight),
    legend: { show: false },
    padding: [14, 4, 0, 0],
    scales: { x: { time: false }, n: { auto: true }, a: { auto: true }, p: { auto: true } },
    axes: [
      { ...axis, size: 30, values: (_, v) => v.map(t => Number(t).toFixed(2).replace(/\.00$/, "") + "s") },
      { ...axis, scale: "n", size: 52 },
      { ...axis, side: 1, scale: "a", size: 46, grid: { show: false } }
    ],
    series: [{}, ...lines],
    cursor: { drag: { x: true, y: false }, points: { size: 6 } },
    hooks: { draw: [markers] }
  };
  chart = new uPlot(opts, columns(rows), box);
  $("legend").replaceChildren();
  const updateVis = () => Array.from($("legend").children).forEach((el, i) => el.classList.toggle("off", !chart.series[i + 1].show));
  lines.forEach((l, i) => {
    const btn = make("button", $("legend"));
    make("i", btn).style.background = l.stroke;
    btn.append(l.label);
    btn.title = l.label;
    btn.onclick = () => {
      const visible = !chart.series[i + 1].show;
      chart.setSeries(i + 1, { show: visible });
      updateVis();
      if (isBuiltInDemo()) {
        view.signals = lines.flatMap((_, j) => chart.series[j + 1].show ? [j + 1] : []);
        persist();
        render();
      }
    };
  });
  updateVis();
  options("measureSeries", lines.map((l, i) => [i, l.label]), 0);
  chart.over.onclick = ev => {
    if (!measuring || !data.length) return;
    const idx = chart.posToIdx(ev.clientX - chart.over.getBoundingClientRect().left);
    if (cursors.length === 2) cursors = [];
    if (data[idx]) cursors.push(idx);
    markers(chart);
  };
  markers(chart);
}

function columns(rows) {
  return [rows.map(x => x.t), ...series.map(([, get]) => rows.map(p => get(p) ?? null))];
}

function markers(u) {
  u.over.querySelectorAll(".mark").forEach(x => x.remove());
  cursors.forEach((i, k) => {
    const x = u.valToPos(data[i].t, "x");
    if (x < 0 || x > u.over.clientWidth) return;
    const mark = make("div", u.over, null, "mark");
    mark.style.left = x + "px";
    make("span", mark, k ? "B" : "A");
  });
  let tip = "拖选波形缩放，双击或点复位还原";
  if (measuring) {
    const [iA, iB] = cursors;
    const a = data[iA], b = data[iB];
    const get = series[+$("measureSeries").value || 0]?.[1];
    if (!a) tip = "在波形区点击放置游标 A 和 B（自动算 Mean / RMS / Pk-Pk）";
    else if (!b) tip = `A = ${a.t.toFixed(3)} s · 请点击放置游标 B`;
    else if (get) {
      const lo = Math.min(iA, iB), hi = Math.max(iA, iB);
      let sum = 0, sq = 0, cnt = 0, mn = Infinity, mx = -Infinity;
      for (let k = lo; k <= hi; k++) {
        const y = get(data[k]);
        if (Number.isFinite(y)) {
          sum += y; sq += y * y; cnt++;
          if (y < mn) mn = y;
          if (y > mx) mx = y;
        }
      }
      const mean = cnt ? sum / cnt : NaN;
      const rms = cnt ? Math.sqrt(sq / cnt) : NaN;
      const pk = cnt ? mx - mn : NaN;
      const yA = get(a), yB = get(b);
      const dyTxt = (Number.isFinite(yA) && Number.isFinite(yB)) ? (yB - yA).toFixed(3) : "—";
      const fmt = v => Number.isFinite(v) ? v.toFixed(3) : "—";
      tip = `Δt=${Math.abs(b.t - a.t).toFixed(3)}s | Δy=${dyTxt} | Mean=${fmt(mean)} | RMS=${fmt(rms)} | Pk-Pk=${fmt(pk)}`;
    }
  }
  show("delta", tip);
  $("delta").title = tip;
}

new ResizeObserver(() => {
  if (chart) chart.setSize({ width: $("plot").clientWidth, height: $("plot").clientHeight });
}).observe($("plot"));
$("measureSeries").onchange = () => markers(chart);
on("cursor", () => {
  measuring = !measuring;
  $("cursor").classList.toggle("active", measuring);
  cursors = [];
  markers(chart);
});
on("fit", () => chart?.setData(columns(data), true));

function modeReplay(value) {
  replaying = value;
  $("replay").classList.toggle("active", value);
  $("live").classList.toggle("active", !value);
}
on("live", () => {
  modeReplay(false);
  draw(samples.length ? samples : (mock ? preview : []));
  show("phase", running ? "运行中" : samples.length ? "已结束" : mock ? "模拟预览" : "待机");
});

async function playback(dir) {
  const rows = await request("replay", dir ? { dir } : {});
  if (!rows.length) throw Error("该批次无回放数据");
  modeReplay(true);
  draw(rows);
  metrics(rows.at(-1));
  show("phase", "批次回放");
  log("正在回放 · " + (dir || last));
}
on("replay", () => playback(last));
const directory = () => T.dialog.open({ directory: true, multiple: false });
on("browse", async () => { const d = await directory(); if (d) await playback(d); });
on("folder", async () => { const d = await directory(); if (d) { folder = localStorage.folder = d; log("归档根目录 · " + d); } });
on("retry", async () => { await request("retry_export"); log("已重新导出 File Scope"); $("retry").hidden = true; });

function emptyModel(name = "请选择 .slx 模型") {
  return { name, signals: [], params: [], irq: false, init: [] };
}

async function openModelPath(file) {
  if (!file) {
    path = "";
    loaded = false;
    selectModel(mock ? demo : emptyModel());
    draw(mock ? preview : []);
    return;
  }
  path = file;
  loaded = false;
  let meta;
  try {
    meta = await invoke("inspect", { path });
    log(`已解析 ${meta.name}：${meta.signals.length} 信号 / ${meta.params.length} 参数${meta.irq ? "（含 10kHz IRQ FIFO）" : ""}`);
  } catch (e) {
    meta = emptyModel(file.split("\\").pop());
    log("尚未检测到 bio/pt 编译表（需在真机模式编译一次）· " + e, true);
  }
  selectModel(meta);
  if (!mock) draw([]);
}

async function refreshModelList() {
  scannedModels = await invoke("scan_models", { root: null });
  const list = [];
  if (mock) list.push(["", "★ 内置模拟台架（双三相 PMSM）"]);
  else list.push(["", "— 请选择或浏览 .slx 模型 —"]);
  for (const m of scannedModels) {
    const tag = m.has_meta ? (m.irq ? " [IRQ]" : "") : " [未编译]";
    list.push([m.path, m.label + tag]);
  }
  options("modelList", list, path);
  $("modelList").onchange = safe(async () => { await openModelPath($("modelList").value); });
}

async function switchMode(sim) {
  if (mock === sim) return;
  if (connected || port) await request("disconnect");
  mock = sim; connected = loaded = false; port = ""; path = ""; samples = []; last = "";
  await refreshModelList();
  selectModel(mock ? demo : emptyModel());
  metrics();
  $("live").click();
  log(mock ? "离线模拟台架 · 支持实时波形、在线调 P/I 与高速禁停测试" : "真机模式 · 请选择模型并连接 TargetPC1");
}
on("mock", () => work(() => switchMode(true)));
on("real", () => work(() => switchMode(false)));

on("open", async () => {
  const file = await T.dialog.open({ multiple: false, filters: [{ name: "Simulink 模型", extensions: ["slx"] }] });
  if (!file) return;
  if (!scannedModels.some(m => m.path === file)) {
    scannedModels.unshift({ label: file.split("\\").pop(), name: file.split("\\").pop(), path: file, has_meta: true, irq: false });
    await refreshModelList();
  }
  $("modelList").value = file;
  await openModelPath(file);
});

on("connect", () => work(async () => {
  if (connected) {
    await request("disconnect");
    connected = loaded = false; port = "";
    log("已断开 TargetPC1 与后台 R2019a");
  } else {
    log("正在后台静默启动 R2019a 并连接 TargetPC1 …");
    const r = await request("connect");
    connected = true;
    log("TargetPC1 已连接 · 当前状态：" + r.status);
  }
  render();
}));

on("build", () => work(async () => {
  if (!await confirmAction("编译 Simulink 模型", `将执行该模型的 init.m 并调用无弹窗 R2019a slbuild：\n${path}`)) return;
  loaded = false; render();
  log("正在后台编译应用（请稍候）…");
  await request("inspect_model", { path });
  const r = await request("build_model");
  if (r.generated) selectModel({ ...await invoke("inspect", { path: r.generated }), generated: true });
  log("编译完成 · 请点击「下载应用」");
}));

on("load", () => work(async () => {
  if (!await confirmAction("下载应用至 TargetPC1", `${model.name}\n请确认目标机处于停机状态。`)) return;
  loaded = false; render();
  log("正在下载应用 …");
  if (!model.generated) await request("inspect_model", { path });
  await request("load_app");
  loaded = true; initial = {}; params = {};
  render();
  await read(view.pins);
  render();
  log("下载完成，已自动回读常用参数现值");
}));

function goStop() {
  $("isolated").checked = false;
  $("force").disabled = true;
  $("confirmStop").showModal();
}
$("isolated").onchange = () => ($("force").disabled = !$("isolated").checked);
async function stop(confirmed) {
  if (!confirmed && locked) return goStop();
  try {
    await request("stop", { confirmed });
    saving = true; sync();
    log("目标已停，正在保存多源数据与归档 …");
  } catch (e) {
    if (!confirmed && String(e).includes("STOP_LOCKED")) goStop();
    else throw e;
  }
}
on("force", async () => {
  if (!$("isolated").checked) return;
  $("confirmStop").close();
  await stop(true);
});
on("stop", () => stop(false));

on("start", () => work(async () => {
  if (!mock && !await confirmAction("启动 TargetPC1 实验", `${model.name}\n实测转速映射：${$("speed").value || "未映射"}\n请确认台架安全条件已满足。${scope ? "\n示波器静止测零期间请保持电机静止。" : ""}`)) return;
  if (mock && path) {
    path = "";
    $("modelList").value = "";
    selectModel(demo);
  }
  samples = []; modeReplay(false); draw(samples); metrics(); locked = true;
  log(scope && !mock ? "正在执行示波器静止测零与预触发布防 …" : "正在启动实验 …");
  const gains = scopeChannels.map(ch => scopeGains[ch] || 100);
  const dir = await request("start", {
    mock, folder, scope, scope_addr: scopeAddr, scope_channels: scopeChannels, gain: gains,
    speed: $("speed").value, tail: $("tail").value,
    signals: view.signals.map(i => signalPath(model.signals[i - 1]))
  });
  last = dir; running = true; render();
  log("采集中 · 批次目录：" + dir);
  show("phase", "运行中");
}));

options("baud", [9600, 14400, 19200, 38400, 57600, 115200], 19200);
options("mode", [[3, "模式 3（8 字节）"], [0, "模式 0（6 字节）"]], 3);
options("td", [0, 1, 2, 3, 4], 2);
options("sd", [0, 1, 2, 3], 1);
for (let i = 1; i <= 4; i++) options("ch" + i, [[100, "100 mV/A"], [10, "10 mV/A"]], scopeGains[i] || 100);

function updateScopeTrigHint() {
  const enabled = [1, 2, 3, 4].filter(i => $("en" + i).checked);
  const idle = [1, 2, 3, 4].find(i => !enabled.includes(i));
  show("trigHint", enabled.length >= 1 && enabled.length <= 3 && idle
    ? `已选 CH${enabled.join("/")} · 闲置触发源：CH${idle} (15 V)`
    : "请勾选 1–3 个通道（须留 1 个作触发源）");
}
for (let i = 1; i <= 4; i++) $("en" + i).onchange = updateScopeTrigHint;

async function fillPorts() {
  const found = mock ? [] : await invoke("ports");
  options("port", [["", "关闭"], ...found], port);
}
on("refreshPorts", fillPorts);
on("devices", async () => {
  await fillPorts();
  $("scopeAddr").value = scopeAddr;
  $("autoScope").checked = scope;
  for (let i = 1; i <= 4; i++) {
    $("en" + i).checked = scopeChannels.includes(i);
    $("ch" + i).value = String(scopeGains[i] || 100);
  }
  updateScopeTrigHint();
  $("device").showModal();
});
on("apply", async () => {
  const enabled = [1, 2, 3, 4].filter(i => $("en" + i).checked);
  if (enabled.length < 1 || enabled.length > 3) throw Error("示波器须勾选 1–3 个采集通道，保留 1 个闲置通道作触发源");
  const nextPort = $("port").value;
  if (!mock) {
    await request("meter", {
      port: nextPort,
      cfg: Object.fromEntries(["baud", "mode", "td", "sd"].map(k => [k, +$(k).value]))
    });
  }
  port = nextPort;
  scope = $("autoScope").checked;
  scopeAddr = localStorage.scopeAddr = $("scopeAddr").value.trim() || "192.168.8.2:5025";
  scopeChannels = enabled;
  localStorage.scopeChannels = JSON.stringify(scopeChannels);
  for (let i = 1; i <= 4; i++) scopeGains[i] = +$("ch" + i).value;
  localStorage.scopeGains = JSON.stringify(scopeGains);
  $("device").close();
  sync();
  log(mock ? "采集参数已保存（离线模拟模式使用内置仿真数据源）" : `采集配置已应用 · 示波器 CH${scopeChannels.join("/")}`);
});

let updater;
async function check(silent) {
  try {
    if (!silent) log("正在检查 GitHub Releases 更新 …");
    updater = await T.updater.check({ timeout: 12000 });
    if (!updater) { if (!silent) log("当前已是最新版本 (v0.1.0)"); return; }
    show("version", "Speedgoat 上位机 v" + updater.version);
    show("notes", updater.body || "发现新版本，点击下方按钮自动下载覆盖安装。");
    if (!running && !pending && !saving) $("update").showModal();
  } catch (e) {
    if (!silent) log("更新检查失败 · " + e, true);
  }
}
on("updates", () => check(false));
on("install", () => work(async () => {
  if (running || saving) return;
  let total = 0, bytes = 0;
  const bar = $("progress");
  try {
    await updater.downloadAndInstall(e => {
      if (e.event === "Started") total = e.data.contentLength || 0;
      if (e.event === "Progress") bytes += e.data.chunkLength;
      if (total) bar.value = bytes * 100 / total;
      else bar.removeAttribute("value");
      if (e.event === "Finished") bar.value = 100;
    });
    await T.process.relaunch();
  } catch (e) {
    show("notes", String(e));
  }
}));

let paint = false;
async function init() {
  await invoke("trace", { stage: "init" });
  await refreshModelList();
  selectModel(demo);
  await T.event.listen("samples", ({ payload: batch }) => {
    samples.push(...batch);
    const p = batch.at(-1);
    metrics(p);
    const lock = !(Number.isFinite(p.rpm) ? Math.abs(p.rpm) <= 30 : !!p.tail);
    if (locked !== lock) { locked = lock; sync(); }
    if (isBuiltInDemo()) {
      show("phase", p.t < 2 ? "扫角对齐" : p.t < 3 ? "加速" : p.t < 5 ? "空载" : p.t < 7 ? "突加载" : p.t < 10 ? "高速运行" : "减速停机");
    }
    if (!paint && !replaying) {
      paint = true;
      requestAnimationFrame(() => { paint = false; data = samples; chart.setData(columns(samples)); });
    }
  });
  await T.event.listen("fault", ({ payload }) => {
    locked = true;
    if (String(payload).includes("已断开")) {
      connected = loaded = running = saving = false;
    }
    sync();
    log(payload, true);
  });
  await T.event.listen("saving", () => { saving = true; sync(); show("phase", "归档中"); });
  await T.event.listen("saved", ({ payload: r }) => {
    running = saving = false; sync(); render();
    show("phase", r.errors.length ? "部分导出失败" : "已归档");
    $("confirmStop").close();
    $("retry").hidden = mock || !r.errors.length;
    log((r.errors.length ? r.errors.join(" · ") : "批次已自动归档") + " · " + r.dir, !!r.errors.length);
  });
  preview = await invoke("preview");
  draw(preview);
  show("phase", "模拟预览");
  log("就绪 · 可直接点「启动实验」体验离线模拟，或在左侧下拉框秒切本机 .slx 浏览全部信号与参数");
  const state = await invoke("ready");
  if (!state.smoke) check(true);
}
init().catch(async e => {
  log("初始化失败 · " + e, true);
  await invoke("trace", { stage: String(e.stack || e) });
  await invoke("ready");
});

"use strict";
const $ = id => document.getElementById(id);
const T = window.__TAURI__;
const invoke = T.core.invoke;
const request = (cmd, q = {}) => invoke("control", { cmd, q });
const show = (id, value) => { if ($(id)) $(id).textContent = value; };

const sysLogs = [];
function log(text, err = false) {
  show("log", text);
  $("log").title = text;
  $("log").classList.toggle("err", err);
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  sysLogs.unshift({ ts, text, err });
  if (sysLogs.length > 200) sysLogs.pop();
  renderSysLog();
}
function renderSysLog() {
  const box = $("sysLogBody");
  if (!box || box.hidden) return;
  box.replaceChildren();
  for (const l of sysLogs) {
    const row = make("div", box, null, "syslog-line" + (l.err ? " err" : ""));
    make("span", row, `[${l.ts}]`, "syslog-ts");
    row.append(l.text);
  }
}

const safe = fn => async (...a) => {
  try { return await fn(...a); } catch (e) { log(String(e), true); }
};
const on = (id, fn) => { if ($(id)) $(id).onclick = safe(fn); };

function make(tag, parent, text, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  parent.append(e);
  return e;
}
function options(id, list, value) {
  const el = $(id);
  if (!el) return;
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

// Ribbon 页签切换
document.querySelectorAll(".rtab").forEach(btn => {
  btn.onclick = () => {
    const tab = btn.dataset.rtab;
    document.querySelectorAll(".rtab").forEach(b => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".ribbon-page").forEach(p => { p.hidden = p.id !== "rpage-" + tab; });
  };
});

document.addEventListener("click", ev => {
  if (!ev.target.closest(".r-split")) {
    $("buildMenu").hidden = true;
    $("stopMenu").hidden = true;
  }
  if (!ev.target.closest(".settings-wrap")) {
    $("settingsMenu").hidden = true;
  }
});

function safeJsonParse(raw, fallback) {
  try { const v = JSON.parse(raw); return v == null ? fallback : v; } catch { return fallback; }
}

// ========== 中英双语国际化（默认简体中文，Settings → Language 一键切换） ==========
let lang = localStorage.sgLang === "en" ? "en" : "zh";
let currentPhase = "Preview";
function t(key, vars = {}) {
  const dict = (window.SG_I18N && window.SG_I18N[lang]) || (window.SG_I18N && window.SG_I18N.zh) || {};
  let s = dict[key] ?? (window.SG_I18N?.zh?.[key]) ?? key;
  for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
}
function setPhase(phaseKey) {
  currentPhase = phaseKey;
  show("phase", t("phase." + phaseKey));
}

// ========== 双主题切换（Engineering Dark / ControlDesk Classic Light） ==========
let theme = localStorage.sgTheme || "dark";
function applyTheme(next) {
  theme = localStorage.sgTheme = next;
  document.documentElement.setAttribute("data-theme", theme);
  $("btnDark")?.classList.toggle("active", theme === "dark");
  $("btnLight")?.classList.toggle("active", theme === "light");
  show("chkThemeDark", theme === "dark" ? "✓" : "");
  show("chkThemeLight", theme === "light" ? "✓" : "");
  if (charts[0]) drawAll(data, true);
}
on("btnDark", () => applyTheme("dark"));
on("btnLight", () => applyTheme("light"));

function applyLang(next, announce = false) {
  lang = localStorage.sgLang = next === "en" ? "en" : "zh";
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  document.title = t("app.title");
  document.querySelectorAll("[data-i18n]").forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-title]").forEach(el => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach(el => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  $("btnLangZh")?.classList.toggle("active", lang === "zh");
  $("btnLangEn")?.classList.toggle("active", lang === "en");
  show("chkLangZh", lang === "zh" ? "✓" : "");
  show("chkLangEn", lang === "en" ? "✓" : "");

  const platVal = $("platformMode").value || "mock";
  options("platformMode", [["mock", t("opt.platMock")], ["real", t("opt.platReal")]], platVal);
  const modeVal = $("mode").value || "3";
  options("mode", [[3, t("opt.mode3")], [0, t("opt.mode0")]], modeVal);
  if ($("modelList").options.length) {
    $("modelList").options[0].text = mock ? t("opt.builtinDemo") : t("opt.selectModel");
  }
  if ($("speed").options.length) $("speed").options[0].text = t("opt.speedNone");
  if ($("tail").options.length) $("tail").options[0].text = t("opt.tailNone");
  if ($("port").options.length && $("port").options[0].value === "") $("port").options[0].text = t("opt.portOff");

  setPhase(currentPhase);
  if (model && view) {
    show("appMetaText", t("meta.summary", { sig: model.signals.length, par: model.params.length, irq: model.irq ? " · IRQ" : "" }));
    renderTree();
    renderRecipeTab();
    if ($("paramBody").children.length) {
      $("paramBody").querySelectorAll(".btn-write").forEach(b => { b.textContent = t("btn.write"); });
      $("paramBody").querySelectorAll("tr[data-pid]").forEach(tr => {
        const id = Number(tr.dataset.pid);
        const st = tr.querySelector(".st-ok, .st-idle");
        if (st) st.textContent = syncedIds.has(id) ? t("st.synced") : ((mock || loaded) ? t("st.ready") : t("st.locked"));
      });
    } else {
      renderTable();
    }
  }
  updateTrigHint();
  updateMeasureText();
  sync();
  if (charts[0]) drawAll(data, true);
  if (announce) log(t("log.langSwitched"));
}

$("settingsBtn").onclick = ev => {
  ev.stopPropagation();
  $("buildMenu").hidden = true;
  $("stopMenu").hidden = true;
  $("settingsMenu").hidden = !$("settingsMenu").hidden;
};
on("menuLangZh", () => { $("settingsMenu").hidden = true; applyLang("zh", true); });
on("menuLangEn", () => { $("settingsMenu").hidden = true; applyLang("en", true); });
on("btnLangZh", () => applyLang("zh", true));
on("btnLangEn", () => applyLang("en", true));
on("menuThemeDark", () => { $("settingsMenu").hidden = true; applyTheme("dark"); });
on("menuThemeLight", () => { $("settingsMenu").hidden = true; applyTheme("light"); });
on("menuDaq", async () => { $("settingsMenu").hidden = true; await openDevices(); });
on("menuFolder", async () => { $("settingsMenu").hidden = true; const d = await pickDir(); if (d) { folder = localStorage.folder = d; log((lang === "zh" ? "归档根目录 · " : "Archive Dir · ") + d); } });
on("menuUpdate", () => { $("settingsMenu").hidden = true; return checkUpdate(false); });

// ========== 可拖拽分栏分隔条 ==========
function initSplitters() {
  const sv = $("splitV"), lp = $("leftPane");
  let dv = false;
  sv.onmousedown = () => { dv = true; sv.classList.add("dragging"); };
  const sh = $("splitH"), tp = $("tablePane"), rc = $("rightCol");
  let dh = false;
  sh.onmousedown = () => { dh = true; sh.classList.add("dragging"); };
  window.addEventListener("mousemove", ev => {
    if (dv) {
      lp.style.width = Math.max(205, Math.min(440, ev.clientX)) + "px";
      resizeCharts();
    }
    if (dh) {
      const rect = rc.getBoundingClientRect();
      tp.style.height = Math.max(145, Math.min(rect.height - 220, rect.bottom - ev.clientY)) + "px";
      resizeCharts();
    }
  });
  window.addEventListener("mouseup", () => {
    if (dv || dh) {
      dv = dh = false;
      sv.classList.remove("dragging");
      sh.classList.remove("dragging");
      resizeCharts();
    }
  });
}

// ========== 内置仿真模型 ==========
const demo = {
  name: "Dual-3Phase PMSM (Built-in Sim)",
  irq: false,
  init: [
    ["EXP_SPEED_RPM", "[0 500 1000]"],
    ["Ts_i", "1e-4 (10 kHz)"], ["Ts_spd", "1e-3 (1 kHz)"],
    ["Rs", "0.23"], ["Ld", "1.89e-3"], ["Lq", "2.00e-3"], ["psif", "0.0264"], ["p", "5"]
  ],
  params: [
    { id: 1, block: "PMSM Control/SPEED_LOOP/pi_speed", name: "P", kind: "scalar", rows: 1, cols: 1, symbol: "pi_P", default_val: [1.8] },
    { id: 2, block: "PMSM Control/SPEED_LOOP/pi_speed", name: "I", kind: "scalar", rows: 1, cols: 1, symbol: "pi_I", default_val: [5.0] }
  ],
  signals: [
    { id: 1, block: "PMSM Control/FAST_TELEMETRY/n_meas", name: "n_meas", rows: 1, cols: 1, symbol: "" },
    { id: 2, block: "PMSM Control/SPEED_LOOP/n_ref", name: "n_ref", rows: 1, cols: 1, symbol: "" },
    { id: 3, block: "PMSM Control/FAST_TELEMETRY/ia", name: "ia", rows: 1, cols: 1, symbol: "" },
    { id: 4, block: "PMSM Control/FAST_TELEMETRY/ib", name: "ib", rows: 1, cols: 1, symbol: "" },
    { id: 5, block: "PMSM Control/FAST_TELEMETRY/ic", name: "ic", rows: 1, cols: 1, symbol: "" }
  ]
};

// ========== 全局状态 ==========
let mock = true, connected = false, loaded = false, running = false, saving = false, pending = false;
let locked = true, armedStop = false, loadSeq = 0;
let model = demo, path = "", key = "", view = null;
let expTab = "tree", tableTab = "pinned", selectedPrefix = "";
let expandedNodes = new Set(["PMSM Control", "PMSM Control/SPEED_LOOP", "PMSM Control/FAST_CONTROL_ISR"]);
let params = {}, initial = {}, syncedIds = new Set();
let scannedModels = [];
let folder = localStorage.folder || "";
let port = "", scope = false;
let scopeAddr = localStorage.scopeAddr || "192.168.8.2:5025";
let scopeChannels = safeJsonParse(localStorage.scopeChannels, [2, 3, 4]);
if (!Array.isArray(scopeChannels) || !scopeChannels.length) scopeChannels = [2, 3, 4];
let scopeGains = safeJsonParse(localStorage.scopeGains, { 1: 100, 2: 100, 3: 100, 4: 100 });
let last = "", samples = [], data = [], preview = [], replaying = false;
let runSignalDefs = null, stopBusy = false;
let charts = [null, null, null], paneSeries = [[], [], []], allSeriesMeta = [];
let measuring = false, cursors = [];

function sync() {
  const busy = running || saving || pending;
  for (const k of ["open", "modelList", "platformMode", "devices", "devices2", "speed", "tail", "install", "replay", "browse", "folder", "retry", "btnClearSigs", "menuDaq", "menuFolder", "menuUpdate"]) {
    if ($(k)) $(k).disabled = busy;
  }
  $("connect").disabled = pending || mock || running || saving;
  show("connectLabel", connected ? t("btn.disconnect") : t("btn.connect"));
  $("build").disabled = $("buildMore").disabled = busy || mock || !path || !connected;
  $("start").disabled = busy || (!mock && !loaded);
  $("stop").disabled = (!running && (!connected || mock)) || saving || stopBusy;
  $("stopMore").disabled = $("stop").disabled;
  if ($("buildMore").disabled) $("buildMenu").hidden = true;
  if ($("stopMore").disabled) $("stopMenu").hidden = true;
  $("readPinned").hidden = mock || !loaded;

  $("stop").classList.toggle("armed", armedStop && running);
  show("stopLabel", armedStop && running ? t("btn.waitStop") : t("btn.stop"));
  $("armBadge").hidden = !(armedStop && running);
  $("menuCancelArm").hidden = !armedStop;
  $("lamp").className = "led" + (running ? " on" : "");

  const online = mock || connected;
  $("connDot").className = "led" + (online ? " on" : "");
  show("connText", mock ? t("conn.simReady") : (loaded ? t("conn.loaded") : connected ? t("conn.online") : t("conn.offline")));
  show("modelTag", mock ? (path ? t("tag.slxSim") : t("tag.sim")) : (loaded ? t("tag.loaded") : connected ? t("tag.online") : t("tag.offline")));
  show("dyn", mock ? t("dyn.sim") : (port || t("dyn.off")));
  show("rtm", mock ? t("rtm.sim") : (scope ? `CH${scopeChannels.join("/")}` : t("rtm.off")));
  show("slrt", mock ? t("slrt.sim") : (connected ? "R2019a" : t("slrt.offline")));
  show("daqDynInfo", mock ? t("daq.dynSim") : (port ? t("daq.dynConn", { port }) : t("daq.dynNone")));
  show("daqRtmInfo", `${scopeAddr} · CH${scopeChannels.join("/")} DCL`);
  show("sbModel", model.name);

  $("ledTarget").className = "led" + (online ? " on" : "");
  $("ledDyn").className = "led" + (mock || port ? " on" : "");
  $("ledRtm").className = "led" + (mock || scope ? " on" : "");
  $("matOnline").className = "led" + (online ? " on" : "");
  $("matRun").className = "led" + (running ? " on" : "");
  $("matSafe").className = "led" + (!online ? " warn" : (!locked || !running ? " on" : " warn"));
  $("matDaq").className = "led" + (mock || port || scope ? " on" : "");
}

async function work(fn) {
  if (pending) return;
  pending = true; sync();
  try { return await fn(); } finally { pending = false; sync(); }
}
function persist() { if (key && view) localStorage.setItem(key, JSON.stringify(view)); }
function fuzzy(s, q) {
  if (!q) return true;
  s = s.toLowerCase(); let j = 0;
  for (const c of q.toLowerCase().replace(/\s/g, "")) { j = s.indexOf(c, j) + 1; if (!j) return false; }
  return true;
}

// ========== SVG 转速表盘 & 虚拟仪表更新 ==========
function metrics(p) {
  const f = (x, n) => Number.isFinite(x) ? x.toFixed(n) : "—";
  const rpm = Number.isFinite(p?.rpm) ? p.rpm : NaN;
  show("n", f(rpm, 1));
  show("tor", p?.meter_valid ? f(p?.torque, 2) : "—");
  show("watts", p?.meter_valid ? f(p?.power, 1) : "—");
  show("elapsed", f(p?.t || 0, 2));

  // 更新 SVG 240° 转速表盘（0 ~ 1200 rpm）
  const clamped = Number.isFinite(rpm) ? Math.max(0, Math.min(1200, Math.abs(rpm))) : 0;
  const frac = clamped / 1200;
  const deg = -120 + frac * 240;
  $("gaugeNeedle")?.setAttribute("transform", `rotate(${deg.toFixed(1)} 90 88)`);
  $("gaugeArc")?.setAttribute("stroke-dashoffset", String((260 * (1 - frac)).toFixed(1)));
}

// ========== 模型选择与参数初值 ==========
function selectModel(m) {
  model = m;
  key = "sgbench_v3:" + (path || "builtin_demo");
  selectedPrefix = "";
  const defaults = m.params
    .filter(e =>
      (/pi_speed$/i.test(e.block) && ["P", "I"].includes(e.name))
      || /ctrl_param_(reso|int|test)$/i.test(e.block)
      || /motor_param$/i.test(e.block)
    )
    .map(e => e.id);
  const speedSig = m.signals.find(s => s.block.endsWith("FAST_TELEMETRY/n_meas"))
    || m.signals.find(s => s.block.endsWith("/n_meas") || s.name === "n_meas");

  const saved = safeJsonParse(localStorage.getItem(key), null);
  view = saved && typeof saved === "object" ? saved : {
    pins: defaults, signals: [], speed: speedSig?.block || "", tail: "", presets: [], elements: {}
  };
  if (!Array.isArray(view.pins)) view.pins = defaults;
  if (!Array.isArray(view.presets)) view.presets = [];
  if (!Array.isArray(view.signals)) view.signals = [];
  if (!view.elements || typeof view.elements !== "object") view.elements = {};
  view.pins = view.pins.filter(id => model.params[id - 1]);
  view.signals = view.signals.filter(x => x && model.signals[x.id - 1]);
  runSignalDefs = null;

  const scalarSignals = m.signals.filter(e => e.rows * e.cols === 1);
  const speedPaths = scalarSignals
    .filter(e => {
      const leaf = (e.block.split("/").pop() || e.name || "").toLowerCase();
      return /^(n_meas|speed_meas|rpm_meas|n_fb|speed_fb|speed_rpm|n_act|omega_rpm)$/.test(leaf);
    })
    .map(e => [e.block, e.block.split("/").pop() + " · " + e.id]);
  const tailPaths = scalarSignals.map(e => [e.block, e.block.split("/").pop() + " · " + e.id]);
  if (view.speed && !speedPaths.some(([p]) => p === view.speed)) view.speed = speedSig?.block || "";
  options("speed", [["", t("opt.speedNone")], ...speedPaths], view.speed);
  options("tail", [["", t("opt.tailNone")], ...tailPaths], view.tail);
  for (const k of ["speed", "tail"]) {
    $(k).title = $(k).value;
    $(k).onchange = () => { view[k] = $(k).title = $(k).value; persist(); };
  }

  params = {}; initial = {}; syncedIds = new Set();
  for (const p of m.params) {
    if (p.default_val && p.default_val.length === p.rows * p.cols) {
      params[p.id] = p.default_val.slice();
      initial[p.id] = p.default_val.slice();
    } else if (mock) {
      params[p.id] = new Array(p.rows * p.cols).fill(0);
      initial[p.id] = params[p.id].slice();
    }
  }

  show("appMetaText", t("meta.summary", { sig: m.signals.length, par: m.params.length, irq: m.irq ? " · IRQ" : "" }));
  show("sigCount", m.signals.length);
  show("paramCount", m.params.length);
  show("pinCount", view.pins.length);
  renderTree(); renderPresets(); renderTable(); renderRecipeTab(); sync();
}

// ========== 左侧 Variable Browser + ControlDesk 拖拽连线 ==========
function buildSubsystemTree() {
  const root = { name: t("st.allSubsystems"), prefix: "", count: model.params.length, children: new Map() };
  let wsCount = 0;
  for (const p of model.params) {
    if (!p.block) { wsCount++; continue; }
    const parts = p.block.split("/");
    const dirs = parts.length > 1 ? parts.slice(0, -1) : parts;
    let cur = root, acc = "";
    for (const d of dirs) {
      acc = acc ? acc + "/" + d : d;
      if (!cur.children.has(d)) cur.children.set(d, { name: d, prefix: acc, count: 0, children: new Map() });
      cur = cur.children.get(d);
      cur.count++;
    }
  }
  if (wsCount > 0) root.children.set("__workspace__", { name: "Workspace (init.m)", prefix: "__workspace__", count: wsCount, children: new Map() });
  return root;
}

function renderTree() {
  $("expTree").classList.toggle("active", expTab === "tree");
  $("expSignals").classList.toggle("active", expTab === "signals");
  const body = $("treeBody");
  body.replaceChildren();
  const q = $("treeSearch").value.trim();

  if (expTab === "signals") {
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const s of model.signals) {
      if (!fuzzy(`${s.id} ${s.block} ${s.name}`, q)) continue;
      if (++shown > 250 && !q) break;
      const row = make("div", frag, null, "sig-row");
      row.onmousedown = ev => {
        if (running || saving || ev.button !== 0 || ev.target.closest("input,select")) return;
        startPointerSignalDrag(s, ev);
      };
      const entry = view.signals.find(x => x.id === s.id);
      const cb = make("input", row);
      cb.type = "checkbox"; cb.checked = !!entry; cb.disabled = running;
      const meta = make("div", row, null, "sig-meta");
      make("div", meta, s.name || s.block.split("/").pop(), "sig-name");
      make("div", meta, `${s.block} (${s.rows}×${s.cols})`, "sig-path").title = s.block;
      const sel = make("select", row, null, "sig-pane-sel");
      sel.add(new Option("P1", "0")); sel.add(new Option("P2", "1")); sel.add(new Option("P3", "2"));
      sel.value = String(entry ? entry.pane : 1);
      sel.disabled = !entry || running;
      cb.onchange = () => {
        if (cb.checked) view.signals.push({ id: s.id, pane: +sel.value });
        else view.signals = view.signals.filter(x => x.id !== s.id);
        sel.disabled = !cb.checked; persist(); drawAll(data);
      };
      sel.onchange = () => {
        const it = view.signals.find(x => x.id === s.id);
        if (it) { it.pane = +sel.value; persist(); drawAll(data); }
      };
    }
    if (!frag.childNodes.length) make("div", frag, t("st.noSignal"), "tree-node");
    body.append(frag);
    return;
  }

  const tree = buildSubsystemTree();
  const frag = document.createDocumentFragment();
  function addNode(node, depth) {
    if (q && node.prefix && !fuzzy(node.prefix + " " + node.name, q) && node.children.size === 0) return;
    const hasKids = node.children.size > 0;
    const open = !node.prefix || expandedNodes.has(node.prefix) || !!q;
    const row = make("div", frag, null, "tree-node" + (selectedPrefix === node.prefix ? " selected" : ""));
    row.style.paddingLeft = (8 + depth * 13) + "px";
    const arrow = make("span", row, hasKids ? (open ? "▾" : "▸") : "·", "tree-arrow");
    if (hasKids && node.prefix) {
      arrow.onclick = ev => {
        ev.stopPropagation();
        if (expandedNodes.has(node.prefix)) expandedNodes.delete(node.prefix);
        else expandedNodes.add(node.prefix);
        renderTree();
      };
    }
    make("span", row, node.name, "tree-label").title = node.prefix || "全部子系统";
    make("span", row, String(node.count), "tree-cnt");
    row.onclick = () => {
      selectedPrefix = node.prefix;
      if (node.prefix && tableTab === "pinned") tableTab = "all";
      renderTree(); renderTable();
    };
    if (hasKids && open) for (const child of node.children.values()) addNode(child, depth + 1);
  }
  addNode(tree, 0);
  body.append(frag);
}
on("expTree", () => { expTab = "tree"; renderTree(); });
on("expSignals", () => { expTab = "signals"; renderTree(); });
$("treeSearch").oninput = renderTree;

// 指针式内部拖拽（兼容 Windows WebView2 原生 .slx 文件拖放，零冲突）
let dragSig = null, dragGhost = null, dragMoved = false, dragStartX = 0, dragStartY = 0;
function startPointerSignalDrag(s, ev) {
  dragSig = s; dragMoved = false; dragStartX = ev.clientX; dragStartY = ev.clientY;
}
window.addEventListener("mousemove", ev => {
  if (!dragSig) return;
  if (!dragMoved && Math.hypot(ev.clientX - dragStartX, ev.clientY - dragStartY) < 6) return;
  dragMoved = true;
  if (!dragGhost) {
    dragGhost = make("div", document.body, `+ ${dragSig.name || dragSig.block.split("/").pop()}`, "drag-ghost");
  }
  dragGhost.style.left = (ev.clientX + 12) + "px";
  dragGhost.style.top = (ev.clientY + 12) + "px";
  const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".sub-scope");
  document.querySelectorAll(".sub-scope").forEach(el => el.classList.toggle("drop-target", el === hit));
});
window.addEventListener("mouseup", ev => {
  if (!dragSig) return;
  const s = dragSig, moved = dragMoved;
  dragSig = null; dragMoved = false;
  dragGhost?.remove(); dragGhost = null;
  document.querySelectorAll(".sub-scope").forEach(el => el.classList.remove("drop-target"));
  if (!moved || running || saving) return;
  const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".sub-scope");
  if (!hit) return;
  const pane = Number(hit.dataset.pane);
  const existing = view.signals.find(x => x.id === s.id);
  if (existing) existing.pane = pane;
  else view.signals.push({ id: s.id, pane });
  persist(); renderTree(); drawAll(data);
  const name = s.name || s.block.split("/").pop();
  log(mock ? `已绑定信号 ${name} 至 Plot ${pane + 1}（真机运行生效）` : `已将信号 ${name} 绑定至 Plot ${pane + 1}`);
});

// ========== 底部 Calibration & Watch 标定表格 ==========
function paramRole(e) {
  if (/pi_speed$/i.test(e.block) && e.name === "P") return { role: "pi_p", base: e.default_val?.[0] || 1.8 };
  if (/pi_speed$/i.test(e.block) && e.name === "I") return { role: "pi_i", base: e.default_val?.[0] || 5.0 };
  return { role: "", base: 1.0 };
}

async function readParams(ids) {
  if (!ids.length || mock) return;
  if (!loaded) throw Error("请先 Connect 并 Build/Load 应用");
  const seq = loadSeq;
  const result = await request("get_params", { indices: ids });
  if (seq !== loadSeq) return;
  ids.forEach((id, i) => {
    const arr = [result.values[i]].flat();
    params[id] = arr;
    if (!syncedIds.has(id)) initial[id] = arr.slice();
    syncedIds.add(id);
  });
}

async function writeParam(id, value) {
  if (!mock && !loaded) throw Error("真机模式请先下载应用");
  const seq = loadSeq;
  const e = model.params[id - 1];
  const expected = e.rows * e.cols;
  if (value.length !== expected || !value.every(Number.isFinite)) throw Error(`${e.name} 需要 ${expected} 个有效数字`);
  if (!mock && !syncedIds.has(id)) await readParams([id]);
  if (seq !== loadSeq) return;
  const meta = paramRole(e);
  const r = await request("set_param", { mock, index: id, value, role: meta.role, base: meta.base });
  if (seq !== loadSeq) return;
  if (!r.verified) throw Error("参数写入后回读不一致");
  params[id] = [r.value].flat();
  syncedIds.add(id);
  log(`${e.block || "Workspace"} / ${e.name} 已写入并回读一致 → [${params[id].join(", ")}]`);
}

function fmtCompact(arr) {
  if (!arr || !arr.length) return "—";
  if (arr.length <= 4) return arr.map(v => Number(v.toPrecision(6))).join(", ");
  return `[${arr.slice(0, 3).map(v => Number(v.toPrecision(5))).join(", ")} … (${arr.length})]`;
}

function renderRecipeTab() {
  const box = $("recipeBody"); box.replaceChildren();
  const rows = model.init || [];
  if (!rows.length) { make("div", box, t("st.noRecipe"), "td-path"); return; }
  for (const [k, v] of rows) {
    const item = make("div", box, null, "recipe-item");
    make("span", item, k); make("span", item, v).title = v;
  }
}

function renderPresets() {
  const box = $("presets"); box.replaceChildren();
  if (!view?.presets?.length) return;
  view.presets.forEach((p, idx) => {
    const chip = make("span", box, null, "preset-chip");
    const applyBtn = make("button", chip, p.name);
    applyBtn.onclick = safe(() => work(async () => {
      if (!p.rows.length) return;
      if (p.rows.some(r => r.name !== model.params[r.id - 1]?.name || r.block !== model.params[r.id - 1]?.block)) throw Error("预设与当前模型不匹配");
      if (!mock) {
        if (!await confirmAction(`Apply Preset「${p.name}」`, p.rows.map(r => `${r.name} → [${r.value.join(", ")}]`).join("\n"))) return;
        await readParams(p.rows.map(r => r.id));
      }
      const applied = [];
      try {
        for (const r of p.rows) { const old = params[r.id]?.slice(); await writeParam(r.id, r.value); applied.push([r.id, old]); }
        log(`已应用参数预设「${p.name}」`);
      } catch (err) {
        for (const [id, v] of applied.reverse()) { if (v) { try { await writeParam(id, v); } catch (_) {} } }
        throw err;
      } finally { renderTable(); }
    }));
    const delBtn = make("button", chip, "×", "del");
    delBtn.onclick = () => { view.presets.splice(idx, 1); persist(); renderPresets(); };
  });
}

function renderTable() {
  $("tabPinned").classList.toggle("active", tableTab === "pinned");
  $("tabAll").classList.toggle("active", tableTab === "all");
  $("tabRecipe").classList.toggle("active", tableTab === "recipe");
  $("tabLog").classList.toggle("active", tableTab === "log");
  show("pinCount", view ? view.pins.length : 0);

  $("paramTable").hidden = tableTab === "recipe" || tableTab === "log";
  $("recipeBody").hidden = tableTab !== "recipe";
  $("sysLogBody").hidden = tableTab !== "log";
  if (tableTab === "log") { renderSysLog(); return; }
  if (tableTab === "recipe") return;

  const tbody = $("paramBody"); tbody.replaceChildren();
  const q = $("paramSearch").value.trim();
  const canWrite = mock || loaded;
  const frag = document.createDocumentFragment();
  let count = 0;

  for (const e of model.params) {
    if (tableTab === "pinned" && !q && !view.pins.includes(e.id)) continue;
    if (selectedPrefix && !q) {
      if (selectedPrefix === "__workspace__") { if (e.block) continue; }
      else if (!e.block.startsWith(selectedPrefix + "/") && e.block !== selectedPrefix) continue;
    }
    if (!fuzzy(`${e.id} ${e.block} ${e.name} ${e.kind} ${e.symbol}`, q)) continue;
    if (++count > 200 && !q) break;

    const tr = make("tr", frag);
    tr.dataset.pid = String(e.id);
    const tdStar = make("td", tr, null, "col-star");
    const pin = view.pins.includes(e.id);
    const star = make("button", tdStar, pin ? "★" : "☆", "star" + (pin ? " pinned" : ""));
    star.onclick = () => { view.pins = pin ? view.pins.filter(i => i !== e.id) : [...view.pins, e.id]; persist(); renderTable(); };
    make("td", tr, e.block || "Workspace (init.m)", "td-path").title = e.block || "Workspace";
    make("td", tr, e.name, "td-name").title = e.name;
    make("td", tr, `${e.rows}×${e.cols}`, "td-dim");
    make("td", tr, fmtCompact(e.default_val), "td-def").title = e.default_val?.join(", ") || "";

    const tdVal = make("td", tr);
    const wrap = make("div", tdVal, null, "val-inline");
    const total = e.rows * e.cols;
    const curVals = params[e.id] || [];
    let getVals;
    const tdAct = make("td", tr);
    const stSpan = make("span", tdAct, syncedIds.has(e.id) ? t("st.synced") : (canWrite ? t("st.ready") : t("st.locked")), syncedIds.has(e.id) ? "st-ok" : "st-idle");

    const doCommit = safe(async () => {
      const vals = getVals();
      if (vals.length !== total || !vals.every(Number.isFinite)) throw Error(`${e.name} 需要填全 ${total} 个有效数字`);
      await writeParam(e.id, vals);
      stSpan.textContent = t("st.synced"); stSpan.className = "st-ok";
    });

    if (total > 1 && total <= 12) {
      const vg = make("div", wrap, null, "vec-inline");
      const cells = [];
      for (let i = 0; i < total; i++) {
        const cell = make("div", vg, null, "vec-cell");
        make("span", cell, `[${i + 1}]`);
        const inp = make("input", cell);
        inp.value = curVals[i] != null ? String(curVals[i]) : "";
        inp.disabled = !canWrite;
        inp.onpaste = ev => {
          const parts = (ev.clipboardData || window.clipboardData).getData("text").trim().split(/[\s,，;]+/).filter(Boolean);
          if (parts.length > 1) {
            ev.preventDefault();
            if (i + parts.length > cells.length) { log(`粘贴长度(${parts.length})超出剩余格数`, true); return; }
            parts.forEach((v, k) => { cells[i + k].value = v; });
          }
        };
        inp.onkeydown = ev => { if (ev.key === "Enter") doCommit(); };
        cells.push(inp);
      }
      getVals = () => cells.map(c => { const t = c.value.trim(); return t === "" ? NaN : Number(t); });
    } else {
      const inp = make("input", wrap);
      inp.value = curVals.join(" ");
      inp.placeholder = total === 1 ? (lang === "en" ? "Value" : "数值") : (lang === "en" ? "Space-separated" : "空格分隔");
      inp.disabled = !canWrite;
      inp.onkeydown = ev => { if (ev.key === "Enter") doCommit(); };
      getVals = () => inp.value.trim().split(/[\s,，;]+/).filter(Boolean).map(Number);
    }
    const wBtn = make("button", wrap, t("btn.write"), "btn-write");
    wBtn.disabled = !canWrite; wBtn.onclick = doCommit;
  }
  if (!frag.childNodes.length) {
    const tr = make("tr", frag);
    tr.dataset.pid = String(e.id);
    make("td", tr, t("st.noParam"), "td-path").colSpan = 7;
  }
  tbody.append(frag);
}

on("tabPinned", () => { tableTab = "pinned"; renderTable(); });
on("tabAll", () => { tableTab = "all"; renderTable(); });
on("tabRecipe", () => { tableTab = "recipe"; renderTable(); });
on("tabLog", () => { tableTab = "log"; renderTable(); });
$("paramSearch").oninput = renderTable;
on("readPinned", () => work(async () => { await readParams(view.pins); renderTable(); log("已从目标机回读常用参数"); }));
on("snapshot", async () => {
  if (!view.pins.length) throw Error("请先钉选常用参数");
  if (!mock) await readParams(view.pins);
  $("presetName").value = `Preset_${view.presets.length + 1}`;
  $("presetDialog").showModal(); $("presetName").select();
});
on("savePresetOk", () => {
  const name = $("presetName").value.trim();
  if (!name) throw Error("请输入预设名称");
  const rows = view.pins.map(id => ({ id, block: model.params[id - 1].block, name: model.params[id - 1].name, value: (params[id] || [0]).slice() }));
  const idx = view.presets.findIndex(p => p.name === name);
  if (idx >= 0) view.presets[idx] = { name, rows }; else view.presets.push({ name, rows });
  persist(); $("presetDialog").close(); renderPresets(); log(`已保存参数预设「${name}」`);
});
on("reset", () => work(async () => {
  const rows = view.pins.map(id => ({ id, value: initial[id] })).filter(r => r.value);
  if (!rows.length) throw Error("暂无可恢复的初始值");
  for (const r of rows) await writeParam(r.id, r.value);
  renderTable(); log("已恢复常用参数初值");
}));

// ========== Simulink Data Inspector 标准色板三子图同步示波器 ==========
const syncGroup = uPlot.sync("sg-sdi-sync");
// MathWorks Simulink Data Inspector 标准七色
const sdiColors = ["#0072BD", "#D95319", "#EDB120", "#7E2F8E", "#77AC30", "#4DBEEE", "#A2142F"];

function buildPaneDefs() {
  const p0 = [
    { label: "n_meas (rpm)", get: p => p.rpm, scale: "y", stroke: "#0072BD", width: 1.9 },
    ...(mock ? [{ label: "n_ref (rpm)", get: p => p.target, scale: "y", stroke: "#D95319", width: 1.4, dash: [5, 4] }] : []),
    { label: "shaft (rpm)", get: p => p.meter_valid ? p.shaft : null, scale: "y", stroke: "#77AC30", width: 1.3, show: !mock && !!port }
  ];
  const p1 = mock
    ? [
        { label: "ia (A)", get: p => p.phase?.[0], scale: "y", stroke: "#0072BD", width: 1.4 },
        { label: "ib (A)", get: p => p.phase?.[1], scale: "y", stroke: "#D95319", width: 1.4 },
        { label: "ic (A)", get: p => p.phase?.[2], scale: "y", stroke: "#EDB120", width: 1.4 }
      ]
    : [];
  const p2 = [
    { label: "Torque (N·m)", get: p => p.meter_valid ? p.torque : null, scale: "y", stroke: "#D95319", width: 1.8 },
    { label: "Power (W)", get: p => p.meter_valid ? p.power : null, scale: "y2", stroke: "#4DBEEE", width: 1.4 }
  ];
  const panes = [p0, p1, p2];
  const activeExtra = runSignalDefs || (mock ? [] : view.signals.map(sigItem => {
    const s = model.signals[sigItem.id - 1];
    return s ? { label: s.name || s.block.split("/").pop(), pane: sigItem.pane } : null;
  }).filter(Boolean));
  activeExtra.forEach((sig, idx) => {
    (panes[sig.pane] || panes[1]).push({
      label: sig.label, get: p => p.extra?.[idx], scale: "y", stroke: sdiColors[(idx + 2) % sdiColors.length], width: 1.4
    });
  });
  return panes;
}

function colsFor(rows, defs) {
  return [rows.map(x => x.t), ...defs.map(d => rows.map(p => d.get(p) ?? null))];
}

function drawAll(rows, preserveUi = false) {
  const prevCursors = preserveUi ? cursors.slice() : [];
  const prevMeasureIdx = preserveUi ? +($("measureSeries")?.value || 0) : 0;
  const prevVis = preserveUi ? charts.map(c => c ? c.series.slice(1).map(s => s.show) : null) : [];
  const prevX = preserveUi ? charts.map(c => (c && Number.isFinite(c.scales?.x?.min) && Number.isFinite(c.scales?.x?.max)) ? [c.scales.x.min, c.scales.x.max] : null) : [];
  data = rows; cursors = prevCursors;
  paneSeries = buildPaneDefs();
  allSeriesMeta = [];
  const cs = getComputedStyle(document.documentElement);
  const gridStroke = cs.getPropertyValue("--grid-line").trim() || "#26262a";
  const axisStroke = cs.getPropertyValue("--axis-txt").trim() || "#9aa0a6";

  for (let p = 0; p < 3; p++) {
    charts[p]?.destroy();
    const defs = paneSeries[p];
    if (preserveUi && prevVis[p] && prevVis[p].length === defs.length) {
      defs.forEach((d, idx) => { d.show = prevVis[p][idx]; });
    }
    const box = $("plot" + p), leg = $("leg" + p);
    leg.replaceChildren();
    const axisStyle = { stroke: axisStroke, font: "10.5px Consolas", grid: { stroke: gridStroke, width: 1 }, ticks: { show: false }, gap: 5 };
    const scales = { x: { time: false }, y: { auto: true } };
    const axes = [
      { ...axisStyle, size: p === 2 ? 22 : 16, values: (_, v) => p === 2 ? v.map(t => Number(t).toFixed(1) + "s") : v.map(() => "") },
      { ...axisStyle, scale: "y", size: 46 }
    ];
    if (p === 2) { scales.y2 = { auto: true }; axes.push({ ...axisStyle, side: 1, scale: "y2", size: 42, grid: { show: false } }); }
    const series = [{}, ...defs.map(d => ({
      label: d.label, scale: d.scale, stroke: d.stroke, width: d.width || 1.4,
      dash: d.dash || [], show: d.show !== false, points: { show: false }
    }))];
    const opts = {
      width: Math.max(120, box.clientWidth), height: Math.max(58, box.clientHeight),
      legend: { show: false }, padding: [5, 4, 0, 0], scales, axes, series,
      cursor: { sync: { key: syncGroup.key, setSeries: false }, drag: { x: true, y: false }, points: { size: 5 } },
      hooks: {
        draw: [u => drawMarkers(u)],
        setSelect: [u => {
          if (u.select.width > 2) {
            const min = u.posToVal(u.select.left, "x"), max = u.posToVal(u.select.left + u.select.width, "x");
            charts.forEach(c => { if (c && c !== u) c.setScale("x", { min, max }); });
          }
        }]
      }
    };
    const u = new uPlot(opts, colsFor(rows, defs), box);
    charts[p] = u;
    if (preserveUi && prevX[p]) u.setScale("x", { min: prevX[p][0], max: prevX[p][1] });
    defs.forEach((d, idx) => {
      allSeriesMeta.push({ label: `Plot ${p + 1} · ${d.label}`, get: d.get });
      const btn = make("button", leg);
      make("i", btn).style.background = d.stroke;
      btn.append(d.label);
      if (d.show === false) btn.classList.add("off");
      btn.onclick = () => { const vis = !u.series[idx + 1].show; u.setSeries(idx + 1, { show: vis }); btn.classList.toggle("off", !vis); };
    });
    u.over.onclick = ev => {
      if (!measuring || !data.length) return;
      const idx = u.posToIdx(ev.clientX - u.over.getBoundingClientRect().left);
      if (cursors.length === 2) cursors = [];
      if (data[idx]) cursors.push(idx);
      charts.forEach(c => c && drawMarkers(c)); updateMeasureText();
    };
    u.over.ondblclick = resetZoom;
  }
  options("measureSeries", allSeriesMeta.map((m, i) => [i, m.label]), preserveUi ? Math.min(prevMeasureIdx, Math.max(0, allSeriesMeta.length - 1)) : 0);
  if (preserveUi && cursors.length) charts.forEach(c => c && drawMarkers(c));
  updateMeasureText();
}

function drawMarkers(u) {
  u.over.querySelectorAll(".mark").forEach(x => x.remove());
  cursors.forEach((i, k) => {
    if (!data[i]) return;
    const x = u.valToPos(data[i].t, "x");
    if (x < 0 || x > u.over.clientWidth) return;
    const mark = make("div", u.over, null, "mark");
    mark.style.left = x + "px"; make("span", mark, k ? "B" : "A");
  });
}

function updateMeasureText() {
  if (!measuring) { show("delta", t("meas.idle")); return; }
  const [iA, iB] = cursors; const a = data[iA], b = data[iB]; const m = allSeriesMeta[+$("measureSeries").value || 0];
  if (!a) { show("delta", t("meas.pick")); return; }
  if (!b) { show("delta", t("meas.pickB", { t: a.t.toFixed(3) })); return; }
  if (!m) return;
  const lo = Math.min(iA, iB), hi = Math.max(iA, iB);
  let sum = 0, sq = 0, cnt = 0, mn = Infinity, mx = -Infinity;
  for (let k = lo; k <= hi; k++) {
    const y = m.get(data[k]);
    if (Number.isFinite(y)) { sum += y; sq += y * y; cnt++; if (y < mn) mn = y; if (y > mx) mx = y; }
  }
  const yA = m.get(a), yB = m.get(b);
  const f = v => Number.isFinite(v) ? v.toFixed(3) : "—";
  const dy = (Number.isFinite(yA) && Number.isFinite(yB)) ? (yB - yA).toFixed(3) : "—";
  show("delta", `A=${a.t.toFixed(3)}s B=${b.t.toFixed(3)}s | Δt=${Math.abs(b.t - a.t).toFixed(3)}s | Δy=${dy} | Mean=${f(cnt ? sum / cnt : NaN)} | RMS=${f(cnt ? Math.sqrt(sq / cnt) : NaN)} | Pk-Pk=${f(cnt ? mx - mn : NaN)}`);
}

function resizeCharts() {
  for (let p = 0; p < 3; p++) {
    const box = $("plot" + p);
    if (charts[p] && box) charts[p].setSize({ width: Math.max(120, box.clientWidth), height: Math.max(58, box.clientHeight) });
  }
}
function resetZoom() { for (let p = 0; p < 3; p++) if (charts[p]) charts[p].setData(colsFor(data, paneSeries[p]), true); }
new ResizeObserver(resizeCharts).observe($("scopeStack"));
$("measureSeries").onchange = updateMeasureText;
on("cursor", () => {
  measuring = !measuring; $("cursor").classList.toggle("active", measuring);
  cursors = []; charts.forEach(c => c && drawMarkers(c)); updateMeasureText();
});
on("fit", resetZoom);
on("btnToggleGauge", () => {
  const p = $("instPanel"); p.hidden = !p.hidden;
  $("btnToggleGauge").classList.toggle("active", !p.hidden);
  resizeCharts();
});
on("btnClearSigs", () => { view.signals = []; persist(); renderTree(); drawAll(data); log("已清空自定义信号通道绑定"); });

// ========== 模型切换、Platform 切换与拖放 ==========
function emptyModel(name = "请选择或拖入 .slx 模型") { return { name, signals: [], params: [], irq: false, init: [] }; }

async function openModelPath(file) {
  const seq = ++loadSeq;
  if (!file) { path = ""; loaded = false; selectModel(mock ? demo : emptyModel()); drawAll(mock ? preview : []); return; }
  let meta;
  try {
    meta = await invoke("inspect", { path: file });
    if (seq !== loadSeq) return;
    path = file; loaded = false;
    const filled = meta.params.filter(p => p.default_val?.length).length;
    log(lang === "en"
      ? `Loaded ${meta.name}: ${meta.signals.length} signals / ${meta.params.length} params (${filled} defaults extracted)`
      : `已加载 ${meta.name}：${meta.signals.length} 信号 / ${meta.params.length} 参数（提取 ${filled} 项真实初值）`);
  } catch (e) {
    if (seq !== loadSeq) return;
    path = file; loaded = false; meta = emptyModel(file.split("\\").pop());
    log("尚未检测到 bio/pt 编译表（需在真机模式 Build）· " + e, true);
  }
  selectModel(meta);
  drawAll(mock ? (samples.length ? samples : preview) : []);
}

async function refreshModelList() {
  scannedModels = await invoke("scan_models", { root: null });
  const list = [[ "", mock ? t("opt.builtinDemo") : t("opt.selectModel") ]];
  for (const m of scannedModels) list.push([m.path, m.label + (m.has_meta ? (m.irq ? " [IRQ]" : "") : " [未编译]")]);
  options("modelList", list, path);
  $("modelList").onchange = safe(async () => { await openModelPath($("modelList").value); });
}

$("platformMode").onchange = safe(() => work(async () => {
  const sim = $("platformMode").value === "mock";
  if (mock === sim) return;
  if (connected || port) await request("disconnect");
  mock = sim; connected = loaded = running = saving = armedStop = false; port = ""; samples = []; last = "";
  await refreshModelList();
  if (path) await openModelPath(path);
  else { selectModel(mock ? demo : emptyModel()); drawAll(mock ? preview : []); }
  metrics();
  log(mock ? "切换至 HIL Simulator（离线模拟台架）" : "切换至 TargetPC1 (192.168.7.1) 真机平台");
}));

on("open", async () => {
  const file = await T.dialog.open({ multiple: false, filters: [{ name: "Simulink 模型", extensions: ["slx"] }] });
  if (!file) return;
  await openModelPath(file);
  if (!scannedModels.some(m => m.path === file)) {
    scannedModels.unshift({ label: file.split("\\").pop(), name: file.split("\\").pop(), path: file, has_meta: true, irq: false });
    options("modelList", [
      ["", mock ? "★ Built-in PMSM Simulator" : "— 选择或拖入 .slx 模型 —"],
      ...scannedModels.map(m => [m.path, m.label + (m.has_meta ? (m.irq ? " [IRQ]" : "") : " [未编译]")])
    ], file);
  } else $("modelList").value = file;
});

// ========== 工程控制：Connect / Build&Load / Load / Start / Stop ==========
on("connect", () => work(async () => {
  if (connected) {
    if (running || saving) throw Error("运行或归档期间禁止断开连接，请先安全停机");
    await request("disconnect");
    connected = loaded = running = saving = armedStop = false; port = "";
    log("已断开 TargetPC1");
  } else {
    log("正在后台无弹窗启动 R2019a 并连接 TargetPC1 …");
    const r = await request("connect");
    connected = true;
    const isRun = /run/i.test(String(r?.status || ""));
    running = isRun;
    if (isRun) { locked = true; setPhase("Running"); }
    log("TargetPC1 已连接 · " + (r?.status || "ready"));
  }
  renderTable();
}));

async function doBuild(andLoad) {
  if (!await confirmAction(andLoad ? "Build & Load" : "Build Model", `将运行 init.m 并执行无弹窗 R2019a slbuild：\n${path}`)) return;
  loaded = false; renderTable(); log("Building model via R2019a …");
  await request("inspect_model", { path });
  const r = await request("build_model");
  if (r.generated) selectModel({ ...await invoke("inspect", { path: r.generated }), generated: true });
  if (andLoad) {
    log("Build 完成，正在自动 Load 至 TargetPC1 …");
    await request("load_app"); loaded = true;
    await readParams(view.pins); renderTable();
    log("Build & Load 完成，常用参数已回读");
  } else log("Build 完成");
}

async function doLoadOnly() {
  if (!await confirmAction("Load Application", `将已编译 .mldatx 加载至 TargetPC1：\n${model.name}`)) return;
  loaded = false; renderTable(); log("Loading application …");
  if (!model.generated) await request("inspect_model", { path });
  await request("load_app"); loaded = true;
  await readParams(view.pins); renderTable();
  log("Load 完成，常用参数已回读");
}

on("build", () => work(() => doBuild(true)));
$("buildMore").onclick = ev => { ev.stopPropagation(); $("buildMenu").hidden = !$("buildMenu").hidden; $("stopMenu").hidden = true; $("settingsMenu").hidden = true; };
on("menuBuildDeploy", () => { $("buildMenu").hidden = true; return work(() => doBuild(true)); });
on("menuLoadOnly", () => { $("buildMenu").hidden = true; return work(() => doLoadOnly()); });

function openForceDialog() { $("isolated").checked = false; $("force").disabled = true; $("confirmStop").showModal(); }
$("isolated").onchange = () => ($("force").disabled = !$("isolated").checked);

async function doStop(opts = {}) {
  if (saving || stopBusy) return;
  stopBusy = true; sync();
  try {
    const r = await request("stop", opts);
    if (r.armed === true) { armedStop = true; sync(); log("已预约安全停机：当前转速 > 100 rpm，待减速至 ≤ 100 rpm 自动停机"); }
    else if (r.armed === false) { armedStop = false; sync(); log("已取消预约停机"); }
    else if (r.stopped) {
      armedStop = false;
      if (r.had_round) { saving = true; sync(); log("目标机已停，正在保存与归档数据 …"); }
      else { running = saving = false; sync(); log("目标机已停止（无活动归档批次）"); }
    }
  } finally {
    stopBusy = false; sync();
  }
}

on("stop", async () => {
  if (armedStop) { await doStop({ cancel_arm: true }); return; }
  if (locked) { await doStop({ arm: true }); return; }
  try { await doStop({ confirmed: false }); }
  catch (e) { if (String(e).includes("STOP_LOCKED")) await doStop({ arm: true }); else throw e; }
});
$("stopMore").onclick = ev => { ev.stopPropagation(); $("stopMenu").hidden = !$("stopMenu").hidden; $("buildMenu").hidden = true; $("settingsMenu").hidden = true; };
on("menuArmStop", () => { $("stopMenu").hidden = true; return doStop({ arm: true }); });
on("menuCancelArm", () => { $("stopMenu").hidden = true; return doStop({ cancel_arm: true }); });
on("menuForceStop", () => { $("stopMenu").hidden = true; openForceDialog(); });
on("armFromDlg", () => { $("confirmStop").close(); return doStop({ arm: true }); });
on("force", async () => { if (!$("isolated").checked) return; $("confirmStop").close(); await doStop({ confirmed: true }); });

on("start", () => work(async () => {
  if (!mock && !await confirmAction("Start TargetPC1", `${model.name}\n安全转速映射：${$("speed").value || "未映射（维持高速锁定）"}${scope ? "\n示波器测零期间请保持静止。" : ""}`)) return;
  if (mock) {
    for (const e of model.params) {
      const m = paramRole(e);
      if (m.role && params[e.id]?.length) await request("set_param", { mock: true, index: e.id, value: params[e.id], role: m.role, base: m.base });
    }
  }
  samples = []; replaying = false; armedStop = false;
  $("live").classList.add("active"); $("replay").classList.remove("active");
  drawAll(samples); metrics(); locked = true;
  log(scope && !mock ? "示波器测零与预触发布防中 …" : "正在启动实验 …");
  const gains = scopeChannels.map(ch => scopeGains[ch] || 100);
  const validSigs = view.signals.filter(item => item && model.signals[item.id - 1]);
  view.signals = validSigs;
  runSignalDefs = mock ? [] : validSigs.map(item => {
    const s = model.signals[item.id - 1];
    return { label: s.name || s.block.split("/").pop(), pane: item.pane };
  });
  const sigPaths = validSigs.map(item => {
    const s = model.signals[item.id - 1];
    return s.block + (s.rows * s.cols > 1 ? "/s" + (view.elements[s.id] || 1) : "");
  });
  const dir = await request("start", {
    mock, folder, scope, scope_addr: scopeAddr, scope_channels: scopeChannels, gain: gains,
    speed: $("speed").value, tail: $("tail").value, signals: sigPaths
  });
  last = dir; running = true; renderTable(); renderTree();
  log("Running · " + dir); setPhase("Running");
}));

on("live", () => {
  replaying = false; $("live").classList.add("active"); $("replay").classList.remove("active");
  drawAll(samples.length ? samples : (mock ? preview : []));
  setPhase(running ? "Running" : samples.length ? "Done" : mock ? "Preview" : "Idle");
});
async function playback(dir) {
  const rows = await request("replay", dir ? { dir } : {});
  if (!rows.length) throw Error("该批次无回放数据");
  const extraCount = Array.isArray(rows[0]?.extra) ? rows[0].extra.length : 0;
  if (extraCount > 0 && (!runSignalDefs || runSignalDefs.length !== extraCount)) {
    runSignalDefs = Array.from({ length: extraCount }, (_, i) => {
      const s = view.signals[i] ? model.signals[view.signals[i].id - 1] : null;
      return { label: s ? (s.name || s.block.split("/").pop()) : `Extra #${i + 1}`, pane: view.signals[i]?.pane ?? 1 };
    });
  }
  replaying = true; $("replay").classList.add("active"); $("live").classList.remove("active");
  drawAll(rows); metrics(rows.at(-1)); setPhase("Replay"); log("Replay · " + (dir || last));
}
on("replay", () => playback(last));
const pickDir = () => T.dialog.open({ directory: true, multiple: false });
on("browse", async () => { const d = await pickDir(); if (d) await playback(d); });
on("folder", async () => { const d = await pickDir(); if (d) { folder = localStorage.folder = d; log("归档根目录 · " + d); } });
on("retry", async () => { await request("retry_export"); log("已重新导出 File Scope"); $("retry").hidden = true; });

// ========== 外设设置 ==========
options("baud", [9600, 14400, 19200, 38400, 57600, 115200], 19200);
options("mode", [[3, t("opt.mode3")], [0, t("opt.mode0")]], 3);
options("td", [0, 1, 2, 3, 4], 2); options("sd", [0, 1, 2, 3], 1);
for (let i = 1; i <= 4; i++) options("ch" + i, [[100, "100 mV/A"], [10, "10 mV/A"]], scopeGains[i] || 100);
function updateTrigHint() {
  const en = [1, 2, 3, 4].filter(i => $("en" + i).checked);
  const idle = [1, 2, 3, 4].find(i => !en.includes(i));
  show("trigHint", en.length >= 1 && en.length <= 3 && idle ? t("trig.hint", { chs: en.join("/"), idle }) : t("trig.err"));
}
for (let i = 1; i <= 4; i++) $("en" + i).onchange = updateTrigHint;
async function fillPorts() { options("port", [["", t("opt.portOff")], ...(mock ? [] : await invoke("ports"))], port); }
on("refreshPorts", fillPorts);
const openDevices = async () => {
  await fillPorts(); $("scopeAddr").value = scopeAddr; $("autoScope").checked = scope;
  for (let i = 1; i <= 4; i++) { $("en" + i).checked = scopeChannels.includes(i); $("ch" + i).value = String(scopeGains[i] || 100); }
  updateTrigHint(); $("device").showModal();
};
on("devices", openDevices); on("devices2", openDevices);
on("apply", async () => {
  const en = [1, 2, 3, 4].filter(i => $("en" + i).checked);
  if (en.length < 1 || en.length > 3) throw Error("示波器须启用 1–3 个通道");
  const nextPort = $("port").value;
  if (!mock) await request("meter", { port: nextPort, cfg: Object.fromEntries(["baud", "mode", "td", "sd"].map(k => [k, +$(k).value])) });
  port = nextPort; scope = $("autoScope").checked;
  scopeAddr = localStorage.scopeAddr = $("scopeAddr").value.trim() || "192.168.8.2:5025";
  scopeChannels = en; localStorage.scopeChannels = JSON.stringify(scopeChannels);
  for (let i = 1; i <= 4; i++) scopeGains[i] = +$("ch" + i).value;
  localStorage.scopeGains = JSON.stringify(scopeGains);
  $("device").close(); sync(); log("外设采集配置已应用");
});

// ========== 在线更新 ==========
let updater = null, checkingUpdate = false;
function releaseUpdater() {
  if (updater && typeof updater.close === "function") updater.close().catch(() => {});
  updater = null;
}
$("update").addEventListener("close", () => {
  if ($("update").returnValue !== "installing") releaseUpdater();
});
async function checkUpdate(silent) {
  if (checkingUpdate || $("update").open) return;
  checkingUpdate = true;
  try {
    if (!silent) log("Checking GitHub Releases …");
    const next = await T.updater.check({ timeout: 12000 });
    if (!next) { if (!silent) log(t("log.upToDate")); return; }
    if ($("update").open) { if (typeof next.close === "function") next.close().catch(() => {}); return; }
    releaseUpdater();
    updater = next;
    show("version", "Speedgoat 上位机 v" + updater.version);
    show("notes", updater.body || "发现新版本，点击下方按钮自动更新并重启。");
    if (!running && !pending && !saving) $("update").showModal();
  } catch (e) { if (!silent) log("更新检查失败 · " + e, true); }
  finally { checkingUpdate = false; }
}
on("updates", () => checkUpdate(false));
on("install", () => work(async () => {
  if (running || saving || !updater) return;
  $("update").returnValue = "installing";
  let total = 0, bytes = 0; const bar = $("progress");
  try {
    await updater.downloadAndInstall(e => {
      if (e.event === "Started") total = e.data.contentLength || 0;
      if (e.event === "Progress") bytes += e.data.chunkLength;
      if (total) bar.value = bytes * 100 / total; else bar.removeAttribute("value");
      if (e.event === "Finished") bar.value = 100;
    });
    await T.process.relaunch();
  } catch (e) { $("update").returnValue = "no"; show("notes", String(e)); }
}));

// ========== 启动初始化 ==========
let paint = false;
async function init() {
  await invoke("trace", { stage: "init" });
  applyTheme(theme);
  applyLang(lang, false);
  initSplitters();
  await refreshModelList();
  selectModel(demo);

  await T.event.listen("drag-state", ({ payload }) => { $("dropOverlay").hidden = !payload; });
  await T.event.listen("file-drop", safe(async ({ payload: dropped }) => {
    if (running || saving || pending) { log("当前忙碌，暂不切换模型", true); return; }
    await openModelPath(dropped);
    if (!scannedModels.some(m => m.path === dropped)) {
      scannedModels.unshift({ label: dropped.split("\\").pop(), name: dropped.split("\\").pop(), path: dropped, has_meta: true, irq: false });
      options("modelList", [
        ["", mock ? "★ Built-in PMSM Simulator" : "— 选择或拖入 .slx 模型 —"],
        ...scannedModels.map(m => [m.path, m.label + (m.has_meta ? (m.irq ? " [IRQ]" : "") : " [未编译]")])
      ], dropped);
    } else $("modelList").value = dropped;
  }));

  await T.event.listen("samples", ({ payload: batch }) => {
    if (!Array.isArray(batch) || !batch.length) return;
    samples.push(...batch);
    const p = batch.at(-1);
    metrics(p);
    const lock = !(Number.isFinite(p.rpm) && Math.abs(p.rpm) <= 100);
    if (locked !== lock) { locked = lock; sync(); }
    if (mock) setPhase(p.t < 2 ? "Align" : p.t < 3 ? "Accel" : p.t < 5 ? "No-Load" : p.t < 7 ? "Load Step" : p.t < 10 ? "1000 rpm" : "Decel");
    if (!paint && !replaying) {
      paint = true;
      requestAnimationFrame(() => {
        paint = false; data = samples;
        for (let k = 0; k < 3; k++) if (charts[k]) charts[k].setData(colsFor(samples, paneSeries[k]));
      });
    }
  });
  await T.event.listen("armed_triggered", ({ payload: rpm }) => {
    armedStop = false; saving = true; sync();
    log(`转速降至 ${Number(rpm).toFixed(1)} rpm（≤100 rpm），预约安全停机已自动触发`);
  });
  await T.event.listen("fault", ({ payload }) => {
    locked = true;
    if (String(payload).includes("已断开")) {
      connected = loaded = running = saving = armedStop = false;
      setPhase("Link Lost");
    }
    sync(); log(payload, true);
  });
  await T.event.listen("saving", () => { saving = true; sync(); setPhase("Saving"); });
  await T.event.listen("saved", ({ payload: r }) => {
    running = saving = armedStop = false; sync(); renderTable(); renderTree();
    setPhase(r.errors.length ? "Partial" : "Saved");
    $("confirmStop").close(); $("retry").hidden = mock || !r.errors.length;
    log((r.errors.length ? r.errors.join(" · ") : "批次已归档") + " · " + r.dir, !!r.errors.length);
  });

  preview = await invoke("preview");
  const state = await invoke("ready");
  if (state.preview_model) {
    await openModelPath(state.preview_model);
    if (!scannedModels.some(m => m.path === state.preview_model)) {
      scannedModels.unshift({ label: state.preview_model.split("\\").pop(), name: state.preview_model.split("\\").pop(), path: state.preview_model, has_meta: true, irq: true });
      options("modelList", [
        ["", mock ? "★ Built-in PMSM Simulator" : "— 选择或拖入 .slx 模型 —"],
        ...scannedModels.map(m => [m.path, m.label + (m.has_meta ? (m.irq ? " [IRQ]" : "") : " [未编译]")])
      ], state.preview_model);
    } else $("modelList").value = state.preview_model;
  }
  drawAll(preview);
  metrics(preview[Math.floor(preview.length * 0.68)]);
  setPhase("Preview");
  if (!state.smoke && !state.preview_model) checkUpdate(true);
}

init().catch(async e => {
  log("初始化失败 · " + e, true);
  await invoke("trace", { stage: String(e.stack || e) });
  await invoke("ready");
});

"use strict";
const $ = id => document.getElementById(id);
const T = window.__TAURI__;
const invoke = T.core.invoke;
const request = (cmd, q = {}) => invoke("control", { cmd, q });
const show = (id, value) => { if ($(id)) $(id).textContent = value; };

const sysLogs = [];
function log(text, err = false) {
  show("log", text);
  if ($("log")) { $("log").title = text; $("log").classList.toggle("err", err); }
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
function safeJsonParse(raw, fallback) {
  try { const v = JSON.parse(raw); return v == null ? fallback : v; } catch { return fallback; }
}

document.querySelectorAll(".x").forEach(x => {
  x.onclick = () => x.closest("dialog").close("no");
});
on("about", () => $("author").showModal());

document.addEventListener("click", ev => {
  if (!ev.target.closest(".split-wrap")) {
    $("buildMenu").hidden = true;
    $("stopMenu").hidden = true;
  }
  if (!ev.target.closest(".settings-wrap")) {
    $("settingsMenu").hidden = true;
  }
  if (!ev.target.closest("#cardCtxMenu") && !ev.target.closest(".w-act-more")) {
    $("cardCtxMenu").hidden = true;
  }
});

// ========== 国际化（默认简体中文，Settings → Language 一键切换） ==========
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

// ========== 双主题（Modern Dark / Clean Light） ==========
let theme = localStorage.sgTheme || "dark";
function applyTheme(next) {
  theme = localStorage.sgTheme = next;
  document.documentElement.setAttribute("data-theme", theme);
  show("chkThemeDark", theme === "dark" ? "✓" : "");
  show("chkThemeLight", theme === "light" ? "✓" : "");
  if (cardWidgets.size) renderDashboard(true);
}

// ========== 状态变量 ==========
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
    { id: 1, block: "PMSM Control/FAST_TELEMETRY/n_meas", name: "n_meas", rows: 1, cols: 1 },
    { id: 2, block: "PMSM Control/SPEED_LOOP/n_ref", name: "n_ref", rows: 1, cols: 1 },
    { id: 3, block: "PMSM Control/FAST_TELEMETRY/ia", name: "ia", rows: 1, cols: 1 },
    { id: 4, block: "PMSM Control/FAST_TELEMETRY/ib", name: "ib", rows: 1, cols: 1 },
    { id: 5, block: "PMSM Control/FAST_TELEMETRY/ic", name: "ic", rows: 1, cols: 1 }
  ]
};

let mock = true, connected = false, loaded = false, running = false, saving = false, pending = false;
let locked = true, armedStop = false, stopBusy = false;
let path = "", port = "", scope = false, folder = localStorage.folder || "";
let model = demo, scannedModels = [], loadSeq = 0;
let view = null, key = "", params = {}, initial = {}, syncedIds = new Set();
let expTab = "tree", tableTab = "pinned", selectedPrefix = "", expandedNodes = new Set(["PMSM Control", "HOST_TEST_BENCH"]);
let scopeAddr = localStorage.scopeAddr || "192.168.8.2:5025";
let scopeChannels = safeJsonParse(localStorage.scopeChannels, [2, 3, 4]);
if (!Array.isArray(scopeChannels) || !scopeChannels.length) scopeChannels = [2, 3, 4];
let scopeGains = safeJsonParse(localStorage.scopeGains, { 1: 100, 2: 100, 3: 100, 4: 100 });
let last = "", samples = [], data = [], preview = [], replaying = false;
let runSignalPaths = null;
let measuring = false, cursors = [];

// 卡片系统状态
const sdiColors = ["#3b82f6", "#f59e0b", "#10b981", "#8b5cf6", "#06b6d4", "#ef4444", "#ec4899"];
const syncGroup = uPlot.sync("sg-card-sync");
let cards = [];
let cardWidgets = new Map(); // cardId -> { type, uplot, defs, el, ... }
let allSeriesMeta = [];
let ctxCardId = null, editingCardId = null, editorTraces = [];

// ========== 信号源解析器（内置通道 + 任意 .slx BIO 信号） ==========
const BUILTIN_SIGNALS = [
  { key: "builtin:rpm",    zh: "实测转速 n_meas (rpm)", en: "Measured Speed n_meas (rpm)", unit: "rpm",  get: p => p?.rpm },
  { key: "builtin:target", zh: "给定转速 n_ref (rpm)",  en: "Target Speed n_ref (rpm)",    unit: "rpm",  get: p => mock ? p?.target : null },
  { key: "builtin:shaft",  zh: "转矩仪轴转速 (rpm)",    en: "Shaft Speed (rpm)",           unit: "rpm",  get: p => p?.meter_valid ? p.shaft : null },
  { key: "builtin:torque", zh: "轴端扭矩 (N·m)",        en: "Shaft Torque (N·m)",          unit: "N·m",  get: p => p?.meter_valid ? p.torque : null },
  { key: "builtin:power",  zh: "机械功率 (W)",          en: "Mech Power (W)",              unit: "W",    get: p => p?.meter_valid ? p.power : null },
  { key: "builtin:ia",     zh: "A 相电流 ia (A)",       en: "Phase A Current ia (A)",      unit: "A",    get: p => mock ? p?.phase?.[0] : null },
  { key: "builtin:ib",     zh: "B 相电流 ib (A)",       en: "Phase B Current ib (A)",      unit: "A",    get: p => mock ? p?.phase?.[1] : null },
  { key: "builtin:ic",     zh: "C 相电流 ic (A)",       en: "Phase C Current ic (A)",      unit: "A",    get: p => mock ? p?.phase?.[2] : null },
  { key: "builtin:time",   zh: "运行时间 (s)",          en: "Elapsed Time (s)",            unit: "s",    get: p => p?.t }
];

function collectActiveBioKeys() {
  const keys = [];
  const add = k => { if (k && k.startsWith("bio:") && !keys.includes(k)) keys.push(k); };
  for (const c of cards) {
    if (c.type === "plot") (c.traces || []).forEach(tr => add(tr.signal));
    else add(c.signal);
  }
  return keys;
}

function resolveSignalGetter(sigKey) {
  const b = BUILTIN_SIGNALS.find(x => x.key === sigKey);
  if (b) return b.get;
  if (sigKey && sigKey.startsWith("bio:")) {
    const bioPath = sigKey.slice(4);
    const activeList = runSignalPaths || collectActiveBioKeys().map(k => k.slice(4));
    const idx = activeList.indexOf(bioPath);
    const low = bioPath.toLowerCase();
    const previewFallback = p => {
      if (low.includes("rpm_cmd") || low.includes("n_ref")) return p?.target ?? null;
      if (low.includes("rpm_fb") || low.includes("n_meas")) return p?.rpm ?? null;
      if (low.includes("torque")) return p?.meter_valid ? p.torque : null;
      if (low.includes("power")) return p?.meter_valid ? p.power : null;
      if (low.endsWith("ia") || low.includes("_ia")) return mock ? p?.phase?.[0] : null;
      if (low.endsWith("ib") || low.includes("_ib")) return mock ? p?.phase?.[1] : null;
      if (low.endsWith("ic") || low.includes("_ic")) return mock ? p?.phase?.[2] : null;
      return null;
    };
    if (idx >= 0) {
      return p => {
        if (Array.isArray(p?.extra) && idx < p.extra.length) return p.extra[idx] ?? null;
        return (!running && !replaying) ? previewFallback(p) : null;
      };
    }
    return previewFallback;
  }
  return () => null;
}

function signalLabel(sigKey) {
  const b = BUILTIN_SIGNALS.find(x => x.key === sigKey);
  if (b) return lang === "en" ? b.en : b.zh;
  if (sigKey && sigKey.startsWith("bio:")) {
    const p = sigKey.slice(4);
    return p.split("/").pop() || p;
  }
  return sigKey || "—";
}

function allAvailableSignals() {
  const out = BUILTIN_SIGNALS.map(b => ({ key: b.key, label: lang === "en" ? b.en : b.zh, unit: b.unit }));
  const seen = new Set(out.map(x => x.key));
  for (const s of (model?.signals || [])) {
    const k = "bio:" + s.block;
    if (seen.has(k)) continue;
    seen.add(k);
    const shortName = s.name || s.block.split("/").pop();
    out.push({ key: k, label: `[BIO] ${shortName} (${s.block})`, unit: "" });
  }
  return out;
}

function defaultCardsForModel(m) {
  const isDemo = (m?.signals || []).some(s => s.block.startsWith("HOST_TEST_BENCH/"));
  return [
    {
      id: "c_speed_gauge", type: "gauge", titleKey: "def.speedCard", title: "",
      unit: "rpm", color: "#3b82f6", span: 3, height: "md",
      signal: "builtin:rpm", min: 0, max: 1200, safeMax: 100, decimals: 1
    },
    {
      id: "c_torque_stat", type: "stat", titleKey: "def.torqueCard", title: "",
      unit: "N·m", color: "#f59e0b", span: 3, height: "md",
      signal: "builtin:torque", decimals: 2
    },
    {
      id: "c_power_stat", type: "stat", titleKey: "def.powerCard", title: "",
      unit: "W", color: "#06b6d4", span: 3, height: "md",
      signal: "builtin:power", decimals: 1
    },
    isDemo
      ? {
          id: "c_demo_stat", type: "stat", title: "虚拟测试转速 (HOST_TEST)",
          unit: "rpm", color: "#10b981", span: 3, height: "md",
          signal: "bio:HOST_TEST_BENCH/sig_demo_rpm_fb", decimals: 1
        }
      : {
          id: "c_time_stat", type: "stat", titleKey: "def.timeCard", title: "",
          unit: "s", color: "#10b981", span: 3, height: "md",
          signal: "builtin:time", decimals: 2
        },
    {
      id: "c_plot_speed", type: "plot", titleKey: "def.plotSpeed", title: "",
      unit: "rpm", color: "#3b82f6", span: 12, height: "md",
      yMode: "auto", yMin: 0, yMax: 1200,
      traces: [
        { signal: "builtin:rpm", label: "n_meas (rpm)", color: "#3b82f6" },
        ...(mock ? [{ signal: "builtin:target", label: "n_ref (rpm)", color: "#f59e0b", dash: [5, 4] }] : [])
      ]
    },
    {
      id: "c_plot_curr", type: "plot", titleKey: "def.plotCurrent", title: "",
      unit: "A", color: "#10b981", span: 6, height: "md",
      yMode: "auto", yMin: -10, yMax: 10,
      traces: isDemo
        ? [
            { signal: "bio:HOST_TEST_BENCH/sig_demo_ia", label: "demo_ia (A)", color: "#3b82f6" },
            { signal: "bio:HOST_TEST_BENCH/sig_demo_ib", label: "demo_ib (A)", color: "#f59e0b" },
            { signal: "bio:HOST_TEST_BENCH/sig_demo_ic", label: "demo_ic (A)", color: "#10b981" }
          ]
        : [
            { signal: "builtin:ia", label: "ia (A)", color: "#3b82f6" },
            { signal: "builtin:ib", label: "ib (A)", color: "#f59e0b" },
            { signal: "builtin:ic", label: "ic (A)", color: "#10b981" }
          ]
    },
    {
      id: "c_plot_trq", type: "plot", titleKey: "def.plotTorque", title: "",
      unit: "N·m", color: "#f59e0b", span: 6, height: "md",
      yMode: "auto", yMin: 0, yMax: 10,
      traces: [
        { signal: "builtin:torque", label: "Torque (N·m)", color: "#f59e0b" },
        { signal: "builtin:power", label: "Power (W)", color: "#06b6d4" }
      ]
    }
  ];
}

function cardTitle(c) {
  if (c.title && c.title.trim()) return c.title.trim();
  if (c.titleKey) return t(c.titleKey);
  return signalLabel(c.signal);
}

// ========== 渲染整个 Bento 卡片画布 ==========
function renderDashboard(preserveUi = false) {
  const prevCursors = preserveUi ? cursors.slice() : [];
  const prevMeasureIdx = preserveUi ? +($("measureSeries")?.value || 0) : 0;
  const prevVis = new Map();
  const prevX = new Map();
  if (preserveUi) {
    for (const [id, w] of cardWidgets.entries()) {
      if (w.uplot) {
        prevVis.set(id, w.uplot.series.slice(1).map(s => s.show));
        if (Number.isFinite(w.uplot.scales?.x?.min) && Number.isFinite(w.uplot.scales?.x?.max)) {
          prevX.set(id, [w.uplot.scales.x.min, w.uplot.scales.x.max]);
        }
      }
    }
  }

  for (const w of cardWidgets.values()) w.uplot?.destroy();
  cardWidgets.clear();
  allSeriesMeta = [];
  cursors = prevCursors;

  const grid = $("cardGrid");
  grid.replaceChildren();

  const cs = getComputedStyle(document.documentElement);
  const gridStroke = cs.getPropertyValue("--grid-line").trim() || "#262d3b";
  const axisStroke = cs.getPropertyValue("--axis-txt").trim() || "#8d99ae";

  for (const card of cards) {
    const el = make("section", grid, null, `w-card type-${card.type} span-${card.span || 6} h-${card.height || "md"}`);
    el.dataset.cardId = card.id;
    el.oncontextmenu = ev => {
      ev.preventDefault();
      openCardContextMenu(card.id, ev.clientX, ev.clientY);
    };

    const head = make("div", el, null, "w-head");
    const dot = make("i", head, null, "w-dot");
    dot.style.background = card.color || "#3b82f6";
    const titleEl = make("span", head, cardTitle(card), "w-title");
    titleEl.title = t("card.editTitle");
    titleEl.onclick = () => openCardEditor(card.id);

    let legBox = null;
    if (card.type === "plot") {
      legBox = make("div", head, null, "w-legend");
    } else if (card.unit) {
      make("span", head, `[${card.unit}]`, "w-sub");
    }

    const acts = make("div", head, null, "w-actions");
    const bEdit = make("button", acts, "✎", "w-act-btn");
    bEdit.title = t("card.editTitle");
    bEdit.onclick = ev => { ev.stopPropagation(); openCardEditor(card.id); };

    const bSpan = make("button", acts, "⤢", "w-act-btn");
    bSpan.title = t("card.resizeTitle");
    bSpan.onclick = ev => {
      ev.stopPropagation();
      const seq = [3, 4, 6, 8, 12];
      card.span = seq[(seq.indexOf(card.span || 6) + 1) % seq.length];
      persist(); renderDashboard(true);
    };

    const bMore = make("button", acts, "⋯", "w-act-btn w-act-more");
    bMore.title = t("card.moreTitle");
    bMore.onclick = ev => {
      ev.stopPropagation();
      const r = bMore.getBoundingClientRect();
      openCardContextMenu(card.id, r.right, r.bottom + 4);
    };

    if (card.type === "gauge") {
      const body = make("div", el, null, "gauge-body");
      const min = Number.isFinite(card.min) ? card.min : 0;
      const max = Number.isFinite(card.max) && card.max > min ? card.max : 1200;
      const mid = (min + max) / 2;
      const safeMax = Number.isFinite(card.safeMax) ? card.safeMax : null;
      let safePathHtml = "";
      if (safeMax != null && safeMax > min && safeMax <= max) {
        const sf = (safeMax - min) / (max - min);
        const a1 = 150 * Math.PI / 180;
        const a2 = (150 + sf * 240) * Math.PI / 180;
        const rSafe = 69;
        const x1 = (90 + rSafe * Math.cos(a1)).toFixed(1), y1 = (88 + rSafe * Math.sin(a1)).toFixed(1);
        const x2 = (90 + rSafe * Math.cos(a2)).toFixed(1), y2 = (88 + rSafe * Math.sin(a2)).toFixed(1);
        const large = sf * 240 > 180 ? 1 : 0;
        safePathHtml = `<path class="g-safe" d="M ${x1} ${y1} A ${rSafe} ${rSafe} 0 ${large} 1 ${x2} ${y2}" />`;
      }
      const svgNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("class", "gauge-svg");
      svg.setAttribute("viewBox", "0 0 180 132");
      svg.innerHTML =
        `<path class="g-track" d="M 36.3 119 A 62 62 0 1 1 143.7 119" />` +
        `<path class="g-val" stroke="${card.color || "#3b82f6"}" d="M 36.3 119 A 62 62 0 1 1 143.7 119" stroke-dasharray="260" stroke-dashoffset="260" />` +
        safePathHtml +
        `<g class="g-needle-grp" transform="rotate(-120 90 88)"><line x1="90" y1="88" x2="90" y2="34" class="g-needle" /><circle cx="90" cy="88" r="5" class="g-hub" /></g>` +
        `<text x="18" y="128" class="g-tick">${min}</text>` +
        `<text x="90" y="14" text-anchor="middle" class="g-tick">${Number(mid.toFixed(1))}</text>` +
        `<text x="164" y="128" text-anchor="end" class="g-tick g-tick-edit" data-edit-max="1">${max}</text>`;
      body.append(svg);

      const maxTick = svg.querySelector("[data-edit-max]");
      if (maxTick) {
        const tipTitle = document.createElementNS(svgNS, "title");
        tipTitle.textContent = t("card.clickMaxTip");
        maxTick.append(tipTitle);
        maxTick.onclick = ev => {
          ev.stopPropagation();
          openInlineGaugeMaxEditor(card, body);
        };
      }

      const read = make("div", body, null, "gauge-read");
      const out = make("output", read, "0.0");
      out.style.color = card.color || "var(--accent-hi)";
      make("em", read, card.unit || "");

      cardWidgets.set(card.id, {
        type: "gauge", card, el, out,
        arc: svg.querySelector(".g-val"),
        needle: svg.querySelector(".g-needle-grp"),
        get: resolveSignalGetter(card.signal)
      });
    } else if (card.type === "stat") {
      const body = make("div", el, null, "stat-body");
      const main = make("div", body, null, "stat-main");
      const out = make("output", main, "—");
      out.style.color = card.color || "var(--text)";
      make("em", main, card.unit || "");

      const svgNS = "http://www.w3.org/2000/svg";
      const spark = document.createElementNS(svgNS, "svg");
      spark.setAttribute("class", "stat-spark");
      spark.setAttribute("viewBox", "0 0 200 42");
      spark.setAttribute("preserveAspectRatio", "none");
      const poly = document.createElementNS(svgNS, "polyline");
      poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", card.color || "#3b82f6");
      poly.setAttribute("stroke-width", "1.8");
      poly.setAttribute("stroke-linecap", "round");
      poly.setAttribute("stroke-linejoin", "round");
      spark.append(poly);
      body.append(spark);

      const foot = make("div", body, null, "stat-foot");
      const sigName = make("span", foot, signalLabel(card.signal));
      const rangeSpan = make("span", foot, "—");
      cardWidgets.set(card.id, {
        type: "stat", card, el, out, poly, sigName, rangeSpan,
        get: resolveSignalGetter(card.signal)
      });
    } else if (card.type === "plot") {
      const plotBox = make("div", el, null, "plot-body");
      const traces = (card.traces && card.traces.length) ? card.traces : [{ signal: "builtin:rpm", label: "n_meas (rpm)", color: "#3b82f6" }];
      const defs = traces.map((tr, i) => ({
        label: tr.label || signalLabel(tr.signal),
        get: resolveSignalGetter(tr.signal),
        stroke: tr.color || sdiColors[i % sdiColors.length],
        width: i === 0 ? 1.9 : 1.5,
        dash: tr.dash,
        show: true
      }));
      const savedVis = prevVis.get(card.id);
      if (savedVis && savedVis.length === defs.length) {
        defs.forEach((d, idx) => { d.show = savedVis[idx]; });
      }
      const scales = {
        x: { time: false },
        y: card.yMode === "manual" && Number.isFinite(card.yMin) && Number.isFinite(card.yMax) && card.yMax > card.yMin
          ? { auto: false, range: [card.yMin, card.yMax] }
          : { auto: true }
      };
      const axisStyle = { stroke: axisStroke, font: "10.5px Consolas", grid: { stroke: gridStroke, width: 1 }, ticks: { show: false }, gap: 5 };
      const axes = [
        { ...axisStyle, size: 22, values: (_, v) => v.map(x => Number(x).toFixed(1) + "s") },
        { ...axisStyle, scale: "y", size: 46 }
      ];
      const u = new uPlot({
        width: Math.max(240, plotBox.clientWidth || 420),
        height: Math.max(120, plotBox.clientHeight || 180),
        legend: { show: false },
        cursor: { sync: { key: syncGroup.key }, drag: { x: true, y: false } },
        scales, axes,
        series: [{}, ...defs.map(d => ({ label: d.label, stroke: d.stroke, width: d.width, dash: d.dash, show: d.show !== false }))],
        hooks: { draw: [self => drawMarkers(self)] }
      }, colsFor(data, defs), plotBox);

      if (preserveUi && prevX.has(card.id)) {
        const [mn, mx] = prevX.get(card.id);
        u.setScale("x", { min: mn, max: mx });
      }

      defs.forEach((d, idx) => {
        allSeriesMeta.push({ label: `${cardTitle(card)} · ${d.label}`, get: d.get });
        const btn = make("button", legBox);
        make("i", btn).style.background = d.stroke;
        btn.append(d.label);
        if (d.show === false) btn.classList.add("off");
        btn.onclick = ev => {
          ev.stopPropagation();
          const vis = !u.series[idx + 1].show;
          u.setSeries(idx + 1, { show: vis });
          btn.classList.toggle("off", !vis);
        };
      });

      u.over.onclick = ev => {
        if (!measuring || !data.length) return;
        const idx = u.posToIdx(ev.clientX - u.over.getBoundingClientRect().left);
        if (cursors.length === 2) cursors = [];
        if (data[idx]) cursors.push(idx);
        for (const w of cardWidgets.values()) if (w.uplot) drawMarkers(w.uplot);
        updateMeasureText();
      };

      cardWidgets.set(card.id, { type: "plot", card, el, plotBox, uplot: u, defs });
    }
  }

  options("measureSeries", allSeriesMeta.map((m, i) => [i, m.label]), preserveUi ? Math.min(prevMeasureIdx, Math.max(0, allSeriesMeta.length - 1)) : 0);
  if (preserveUi && cursors.length) for (const w of cardWidgets.values()) if (w.uplot) drawMarkers(w.uplot);
  updateMeasureText();
  updateAllCardsLive(data.length ? data.at(-1) : null);
  requestAnimationFrame(resizeAllCharts);
}

function openInlineGaugeMaxEditor(card, container) {
  $("settingsMenu").hidden = $("buildMenu").hidden = $("stopMenu").hidden = $("cardCtxMenu").hidden = true;
  container.querySelector(".inline-range-pop")?.remove();
  const pop = make("div", container, null, "inline-range-pop");
  make("span", pop, "Max:");
  const inp = make("input", pop);
  inp.type = "number"; inp.step = "any"; inp.value = String(card.max ?? 1200);
  const ok = make("button", pop, "✓", "primary");
  const commit = () => {
    const v = Number(inp.value);
    const min = Number.isFinite(card.min) ? card.min : 0;
    if (Number.isFinite(v) && v > min) {
      card.max = v;
      persist();
      renderDashboard(true);
      log(lang === "en" ? `${cardTitle(card)} max range updated to ${v}` : `${cardTitle(card)} 最大量程已更新为 ${v}`);
    } else {
      pop.remove();
    }
  };
  ok.onclick = commit;
  inp.onkeydown = ev => {
    if (ev.key === "Enter") commit();
    if (ev.key === "Escape") pop.remove();
  };
  pop.onclick = ev => ev.stopPropagation();
  inp.focus(); inp.select();
}

function updateAllCardsLive(point) {
  const rows = data;
  for (const w of cardWidgets.values()) {
    if (w.type === "gauge") {
      const val = point ? w.get(point) : NaN;
      const dec = Math.max(0, Math.min(4, Number.isFinite(w.card.decimals) ? w.card.decimals : 1));
      w.out.textContent = Number.isFinite(val) ? val.toFixed(dec) : "—";
      const min = Number.isFinite(w.card.min) ? w.card.min : 0;
      const max = Number.isFinite(w.card.max) && w.card.max > min ? w.card.max : (min + 1200);
      const raw = min >= 0 ? Math.abs(val) : val;
      const clamped = Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : min;
      const frac = Math.max(0, Math.min(1, (clamped - min) / (max - min)));
      const deg = -120 + frac * 240;
      w.needle.setAttribute("transform", `rotate(${deg.toFixed(1)} 90 88)`);
      w.arc.setAttribute("stroke-dashoffset", String((260 * (1 - frac)).toFixed(1)));
    } else if (w.type === "stat") {
      const val = point ? w.get(point) : NaN;
      const dec = Math.max(0, Math.min(4, Number.isFinite(w.card.decimals) ? w.card.decimals : 2));
      w.out.textContent = Number.isFinite(val) ? val.toFixed(dec) : "—";
      if (rows.length > 1) {
        const stride = Math.max(1, Math.floor(rows.length / 80));
        const pts = [];
        let mn = Infinity, mx = -Infinity;
        for (let i = 0; i < rows.length; i += stride) {
          const y = w.get(rows[i]);
          if (Number.isFinite(y)) { pts.push(y); if (y < mn) mn = y; if (y > mx) mx = y; }
        }
        if (pts.length > 1) {
          const span = (mx - mn) || 1;
          const coords = pts.map((y, idx) => `${(idx * 200 / (pts.length - 1)).toFixed(1)},${(38 - ((y - mn) / span) * 34).toFixed(1)}`).join(" ");
          w.poly.setAttribute("points", coords);
          w.rangeSpan.textContent = `${mn.toFixed(Math.min(dec, 1))} ~ ${mx.toFixed(Math.min(dec, 1))}`;
        } else {
          w.poly.setAttribute("points", "");
          w.rangeSpan.textContent = "—";
        }
      }
    }
  }
}

function colsFor(rows, defs) {
  return [rows.map(x => x.t), ...defs.map(d => rows.map(p => d.get(p) ?? null))];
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

function resizeAllCharts() {
  for (const w of cardWidgets.values()) {
    if (w.uplot && w.plotBox) {
      const cw = w.plotBox.clientWidth, ch = w.plotBox.clientHeight;
      if (cw > 60 && ch > 40) w.uplot.setSize({ width: cw, height: ch });
    }
  }
}
new ResizeObserver(resizeAllCharts).observe($("cardCanvas"));

function resetZoom() {
  for (const w of cardWidgets.values()) {
    if (w.uplot) w.uplot.setData(colsFor(data, w.defs));
  }
}
on("fit", resetZoom);
on("cursor", () => {
  measuring = !measuring; cursors = [];
  $("cursor").classList.toggle("btn-accent", measuring);
  for (const w of cardWidgets.values()) if (w.uplot) drawMarkers(w.uplot);
  updateMeasureText();
});
$("measureSeries").onchange = updateMeasureText;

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

// ========== 右键卡片上下文菜单 & 卡片编辑器 ==========
function openCardContextMenu(cardId, x, y) {
  const card = cards.find(c => c.id === cardId);
  if (!card) return;
  ctxCardId = cardId;
  $("buildMenu").hidden = $("stopMenu").hidden = $("settingsMenu").hidden = true;
  const menu = $("cardCtxMenu");
  menu.hidden = false;
  $("ctxTypeGauge").classList.toggle("active", card.type === "gauge");
  $("ctxTypeStat").classList.toggle("active", card.type === "stat");
  $("ctxTypePlot").classList.toggle("active", card.type === "plot");
  menu.querySelectorAll("[data-ctx-w]").forEach(b => b.classList.toggle("active", Number(b.dataset.ctxW) === (card.span || 6)));
  menu.querySelectorAll("[data-ctx-h]").forEach(b => b.classList.toggle("active", b.dataset.ctxH === (card.height || "md")));
  const rect = menu.getBoundingClientRect();
  const left = Math.min(window.innerWidth - rect.width - 8, Math.max(8, x));
  const top = Math.min(window.innerHeight - rect.height - 8, Math.max(8, y));
  menu.style.left = left + "px";
  menu.style.top = top + "px";
}

on("ctxEdit", () => { $("cardCtxMenu").hidden = true; openCardEditor(ctxCardId); });
function switchCardType(nextType) {
  const card = cards.find(c => c.id === ctxCardId);
  if (!card) return;
  card.type = nextType;
  if (nextType === "plot" && (!card.traces || !card.traces.length)) {
    card.traces = [{ signal: card.signal || "builtin:rpm", label: signalLabel(card.signal || "builtin:rpm"), color: card.color || "#3b82f6" }];
    if (card.span < 6) card.span = 6;
  } else if (nextType !== "plot" && !card.signal) {
    card.signal = card.traces?.[0]?.signal || "builtin:rpm";
  }
  if (nextType === "gauge" && !Number.isFinite(card.max)) { card.min = 0; card.max = 1200; }
  $("cardCtxMenu").hidden = true;
  persist(); renderDashboard(true);
}
on("ctxTypeGauge", () => switchCardType("gauge"));
on("ctxTypeStat", () => switchCardType("stat"));
on("ctxTypePlot", () => switchCardType("plot"));
document.querySelectorAll("[data-ctx-w]").forEach(b => {
  b.onclick = () => {
    const c = cards.find(x => x.id === ctxCardId);
    if (c) { c.span = Number(b.dataset.ctxW); persist(); renderDashboard(true); }
    $("cardCtxMenu").hidden = true;
  };
});
document.querySelectorAll("[data-ctx-h]").forEach(b => {
  b.onclick = () => {
    const c = cards.find(x => x.id === ctxCardId);
    if (c) { c.height = b.dataset.ctxH; persist(); renderDashboard(true); }
    $("cardCtxMenu").hidden = true;
  };
});
on("ctxMovePrev", () => {
  const i = cards.findIndex(c => c.id === ctxCardId);
  if (i > 0) { [cards[i - 1], cards[i]] = [cards[i], cards[i - 1]]; persist(); renderDashboard(true); }
  $("cardCtxMenu").hidden = true;
});
on("ctxMoveNext", () => {
  const i = cards.findIndex(c => c.id === ctxCardId);
  if (i >= 0 && i < cards.length - 1) { [cards[i + 1], cards[i]] = [cards[i], cards[i + 1]]; persist(); renderDashboard(true); }
  $("cardCtxMenu").hidden = true;
});
on("ctxDup", () => {
  const i = cards.findIndex(c => c.id === ctxCardId);
  if (i >= 0) {
    const copy = JSON.parse(JSON.stringify(cards[i]));
    copy.id = "c_" + Date.now();
    copy.title = cardTitle(copy) + " (2)";
    delete copy.titleKey;
    cards.splice(i + 1, 0, copy);
    persist(); renderDashboard(true);
  }
  $("cardCtxMenu").hidden = true;
});
on("ctxDel", () => {
  cards = cards.filter(c => c.id !== ctxCardId);
  $("cardCtxMenu").hidden = true;
  persist(); renderDashboard(true);
});

function syncEditorSections() {
  const tp = $("ceType").value;
  $("ceSingleSec").hidden = tp === "plot";
  $("ceGaugeRangeRow").hidden = tp !== "gauge";
  $("cePlotSec").hidden = tp !== "plot";
  const manual = $("ceYMode").value === "manual";
  $("ceYMin").disabled = $("ceYMax").disabled = !manual;
}
$("ceType").onchange = syncEditorSections;
$("ceYMode").onchange = syncEditorSections;

function renderEditorTraces() {
  const box = $("ceTracesList");
  box.replaceChildren();
  const sigOpts = allAvailableSignals();
  editorTraces.forEach((tr, idx) => {
    const row = make("div", box, null, "trace-edit-row");
    const sel = make("select", row);
    for (const o of sigOpts) sel.add(new Option(o.label, o.key));
    sel.value = tr.signal;
    if (sel.selectedIndex < 0 && sel.options.length) sel.selectedIndex = 0;
    sel.onchange = () => { tr.signal = sel.value; if (!tr.customLabel) { tr.label = signalLabel(sel.value); nameInp.value = tr.label; } };
    const nameInp = make("input", row);
    nameInp.value = tr.label || signalLabel(tr.signal);
    nameInp.oninput = () => { tr.label = nameInp.value; tr.customLabel = true; };
    const colInp = make("input", row);
    colInp.type = "color";
    colInp.value = tr.color || sdiColors[idx % sdiColors.length];
    colInp.oninput = () => { tr.color = colInp.value; };
    const del = make("button", row, "×", "trace-del-btn");
    del.type = "button";
    del.onclick = () => { editorTraces.splice(idx, 1); renderEditorTraces(); };
  });
}
on("ceAddTrace", () => {
  const sigs = allAvailableSignals();
  const nextSig = sigs[editorTraces.length % sigs.length];
  editorTraces.push({ signal: nextSig.key, label: nextSig.label.replace(/^\[BIO\]\s*/, ""), color: sdiColors[editorTraces.length % sdiColors.length] });
  renderEditorTraces();
});

function openCardEditor(cardId) {
  editingCardId = cardId;
  const isNew = !cardId;
  const card = isNew
    ? { id: "c_" + Date.now(), type: "plot", title: "", unit: "", color: "#3b82f6", span: 6, height: "md", signal: "builtin:rpm", min: 0, max: 1800, safeMax: 100, decimals: 1, yMode: "auto", yMin: -10, yMax: 10, traces: [{ signal: "builtin:rpm", label: "n_meas (rpm)", color: "#3b82f6" }] }
    : cards.find(c => c.id === cardId);
  if (!card) return;

  show("ceHeading", isNew ? t("ce.titleNew") : t("ce.titleEdit"));
  $("ceDelete").hidden = isNew;
  $("ceType").value = card.type;
  $("ceTitle").value = card.title || (card.titleKey ? t(card.titleKey) : "");
  $("ceUnit").value = card.unit || "";
  $("ceSpan").value = String(card.span || 6);
  $("ceHeight").value = card.height || "md";
  $("ceColor").value = card.color || "#3b82f6";

  const sigOpts = allAvailableSignals();
  options("ceSignal", sigOpts.map(o => [o.key, o.label]), card.signal || card.traces?.[0]?.signal || "builtin:rpm");
  $("ceDecimals").value = String(card.decimals ?? 1);
  $("ceMin").value = String(card.min ?? 0);
  $("ceMax").value = String(card.max ?? 1200);
  $("ceSafe").value = card.safeMax != null ? String(card.safeMax) : "";
  $("ceYMode").value = card.yMode || "auto";
  $("ceYMin").value = String(card.yMin ?? 0);
  $("ceYMax").value = String(card.yMax ?? 100);
  editorTraces = JSON.parse(JSON.stringify(card.traces || [{ signal: card.signal || "builtin:rpm", label: signalLabel(card.signal || "builtin:rpm"), color: card.color || "#3b82f6" }]));
  renderEditorTraces();
  syncEditorSections();
  $("cardEditor").showModal();
}

on("btnAddCard", () => openCardEditor(null));
on("ceDelete", () => {
  if (editingCardId) {
    cards = cards.filter(c => c.id !== editingCardId);
    persist(); renderDashboard(true);
  }
  $("cardEditor").close();
});
on("ceSave", () => {
  const tp = $("ceType").value;
  const minVal = Number($("ceMin").value);
  const maxVal = Number($("ceMax").value);
  if (tp === "gauge" && (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || maxVal <= minVal)) {
    log(lang === "en" ? "Gauge Max must be greater than Min" : "表盘量程上限必须大于下限", true);
    return;
  }
  const yMode = $("ceYMode").value;
  const yMin = Number($("ceYMin").value);
  const yMax = Number($("ceYMax").value);
  if (tp === "plot" && yMode === "manual" && (!Number.isFinite(yMin) || !Number.isFinite(yMax) || yMax <= yMin)) {
    log(lang === "en" ? "Y-axis Max must be greater than Min" : "手动 Y 轴上限必须大于下限", true);
    return;
  }
  const dec = Math.max(0, Math.min(4, Number($("ceDecimals").value) || 0));
  const cleanTraces = editorTraces.filter(tr => tr && tr.signal);
  const obj = {
    id: editingCardId || ("c_" + Date.now()),
    type: tp,
    title: $("ceTitle").value.trim(),
    unit: $("ceUnit").value.trim(),
    span: Number($("ceSpan").value) || 6,
    height: $("ceHeight").value || "md",
    color: $("ceColor").value || "#3b82f6",
    signal: $("ceSignal").value,
    decimals: dec,
    min: Number.isFinite(minVal) ? minVal : 0,
    max: Number.isFinite(maxVal) ? maxVal : 1200,
    safeMax: $("ceSafe").value.trim() === "" ? null : Number($("ceSafe").value),
    yMode,
    yMin: Number.isFinite(yMin) ? yMin : 0,
    yMax: Number.isFinite(yMax) ? yMax : 100,
    traces: cleanTraces.length ? cleanTraces : [{ signal: $("ceSignal").value || "builtin:rpm", label: signalLabel($("ceSignal").value || "builtin:rpm"), color: $("ceColor").value || "#3b82f6" }]
  };
  if (editingCardId) {
    const idx = cards.findIndex(c => c.id === editingCardId);
    if (idx >= 0) cards[idx] = obj;
  } else {
    cards.push(obj);
  }
  $("cardEditor").close();
  persist();
  renderDashboard(true);
});

// ========== 侧栏/抽屉折叠与分割条 ==========
on("btnToggleSidebar", () => {
  $("leftPane").classList.toggle("collapsed");
  requestAnimationFrame(resizeAllCharts);
});
on("btnCollapseParams", () => {
  const col = $("tablePane").classList.toggle("collapsed");
  show("btnCollapseParams", col ? t("btn.expand") : t("btn.collapse"));
  requestAnimationFrame(resizeAllCharts);
});

function initSplitters() {
  const sv = $("splitV"), lp = $("leftPane");
  let dv = false;
  sv.onmousedown = () => { dv = true; sv.classList.add("dragging"); };
  const sh = $("splitH"), tp = $("tablePane"), rc = $("rightCol");
  let dh = false;
  sh.onmousedown = () => { dh = true; sh.classList.add("dragging"); };
  window.addEventListener("mousemove", ev => {
    if (dv) { lp.style.width = Math.max(200, Math.min(420, ev.clientX)) + "px"; resizeAllCharts(); }
    if (dh && !tp.classList.contains("collapsed")) {
      const rect = rc.getBoundingClientRect();
      tp.style.height = Math.max(130, Math.min(rect.height - 200, rect.bottom - ev.clientY)) + "px";
      resizeAllCharts();
    }
  });
  window.addEventListener("mouseup", () => {
    if (dv || dh) { dv = dh = false; sv.classList.remove("dragging"); sh.classList.remove("dragging"); resizeAllCharts(); }
  });
}

// ========== 全局语言切换与设置菜单 ==========
function applyLang(next, announce = false) {
  lang = localStorage.sgLang = next === "en" ? "en" : "zh";
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  document.title = t("app.title");
  document.querySelectorAll("[data-i18n]").forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-title]").forEach(el => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach(el => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  show("chkLangZh", lang === "zh" ? "✓" : "");
  show("chkLangEn", lang === "en" ? "✓" : "");
  show("btnCollapseParams", $("tablePane").classList.contains("collapsed") ? t("btn.expand") : t("btn.collapse"));

  const platVal = $("platformMode").value || "mock";
  options("platformMode", [["mock", t("opt.platMock")], ["real", t("opt.platReal")]], platVal);
  const modeVal = $("mode").value || "3";
  options("mode", [[3, t("opt.mode3")], [0, t("opt.mode0")]], modeVal);
  if ($("modelList").options.length) $("modelList").options[0].text = mock ? t("opt.builtinDemo") : t("opt.selectModel");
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
    renderDashboard(true);
  }
  updateTrigHint();
  updateMeasureText();
  sync();
  if (announce) log(t("log.langSwitched"));
}

$("settingsBtn").onclick = ev => {
  ev.stopPropagation();
  $("buildMenu").hidden = $("stopMenu").hidden = $("cardCtxMenu").hidden = true;
  $("settingsMenu").hidden = !$("settingsMenu").hidden;
};
on("menuLangZh", () => { $("settingsMenu").hidden = true; applyLang("zh", true); });
on("menuLangEn", () => { $("settingsMenu").hidden = true; applyLang("en", true); });
on("menuThemeDark", () => { $("settingsMenu").hidden = true; applyTheme("dark"); });
on("menuThemeLight", () => { $("settingsMenu").hidden = true; applyTheme("light"); });
on("menuResetLayout", () => {
  $("settingsMenu").hidden = true;
  cards = defaultCardsForModel(model);
  persist(); renderDashboard(false);
  log(t("log.layoutReset"));
});
on("menuDaq", async () => { $("settingsMenu").hidden = true; await openDevices(); });
on("menuOpenRun", async () => { $("settingsMenu").hidden = true; const d = await pickDir(); if (d) await playback(d); });
on("menuFolder", async () => { $("settingsMenu").hidden = true; const d = await pickDir(); if (d) { folder = localStorage.folder = d; log((lang === "zh" ? "归档根目录 · " : "Archive Dir · ") + d); } });
on("menuUpdate", () => { $("settingsMenu").hidden = true; return checkUpdate(false); });

// ========== 状态同步与持久化 ==========
function sync() {
  const busy = running || saving || pending;
  for (const k of ["open", "modelList", "platformMode", "speed", "tail", "install", "replay", "retry", "menuDaq", "menuOpenRun", "menuFolder", "menuUpdate"]) {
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
  show("sbModel", model.name);
  $("ledTarget").className = "led" + (online ? " on" : "");
  $("ledDyn").className = "led" + (mock || port ? " on" : "");
  $("ledRtm").className = "led" + (mock || scope ? " on" : "");
}

async function work(fn) {
  if (pending) return;
  pending = true; sync();
  try { return await fn(); } finally { pending = false; sync(); }
}
function persist() {
  if (key && view) {
    view.cards = cards;
    localStorage.setItem(key, JSON.stringify(view));
  }
}
function fuzzy(s, q) {
  if (!q) return true;
  s = s.toLowerCase(); let j = 0;
  for (const c of q.toLowerCase().replace(/\s/g, "")) { j = s.indexOf(c, j) + 1; if (!j) return false; }
  return true;
}

// ========== 模型选择与参数初值 ==========
function selectModel(m) {
  model = m;
  key = "sgbench_v5:" + (path || "builtin_demo");
  selectedPrefix = "";
  const defaults = m.params
    .filter(e =>
      (/^HOST_TEST_BENCH\/demo_/i.test(e.block))
      || (/pi_speed$/i.test(e.block) && ["P", "I"].includes(e.name))
      || (/CURRENT_LOOP\/ctrl_param$/i.test(e.block))
      || /ctrl_param_(reso|int|test)$/i.test(e.block)
      || /motor_param$/i.test(e.block)
    )
    .map(e => e.id);
  const speedSig = m.signals.find(s => s.block.endsWith("FAST_TELEMETRY/n_meas"))
    || m.signals.find(s => s.block.endsWith("/n_meas") || s.name === "n_meas");

  const saved = safeJsonParse(localStorage.getItem(key), null);
  view = saved && typeof saved === "object" ? saved : {
    pins: defaults, speed: speedSig?.block || "", tail: "", presets: [], cards: null
  };
  if (!Array.isArray(view.pins)) view.pins = defaults;
  if (!Array.isArray(view.presets)) view.presets = [];
  view.pins = view.pins.filter(id => model.params[id - 1]);
  const validCards = Array.isArray(view.cards)
    ? view.cards.filter(c => c && typeof c === "object" && ["gauge", "stat", "plot"].includes(c.type) && typeof c.id === "string").map(c => ({
        ...c,
        decimals: Math.max(0, Math.min(4, Number.isFinite(c.decimals) ? c.decimals : (c.type === "gauge" ? 1 : 2))),
        traces: Array.isArray(c.traces) ? c.traces.filter(tr => tr && typeof tr === "object" && typeof tr.signal === "string") : c.traces
      }))
    : [];
  cards = validCards.length ? validCards : defaultCardsForModel(m);
  runSignalPaths = null;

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
  renderDashboard(false);
}

// ========== 左侧变量浏览器 + 指针拖拽信号到任意卡片 ==========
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
  if (wsCount > 0) root.children.set("Workspace (init.m)", { name: "Workspace (init.m)", prefix: "__workspace__", count: wsCount, children: new Map() });
  return root;
}

function renderTree() {
  $("expTree").classList.toggle("active", expTab === "tree");
  $("expSignals").classList.toggle("active", expTab === "signals");
  const body = $("treeBody"); body.replaceChildren();
  const q = $("treeSearch").value.trim();

  if (expTab === "signals") {
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const s of model.signals) {
      if (!fuzzy(`${s.id} ${s.block} ${s.name}`, q)) continue;
      if (++shown > 250 && !q) break;
      const row = make("div", frag, null, "sig-row");
      row.onmousedown = ev => {
        if (running || saving || ev.button !== 0) return;
        startPointerSignalDrag(s, ev);
      };
      const meta = make("div", row, null, "sig-meta");
      make("div", meta, s.name || s.block.split("/").pop(), "sig-name");
      make("div", meta, `${s.block} (${s.rows}×${s.cols})`, "sig-path").title = s.block;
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
    row.style.paddingLeft = (10 + depth * 12) + "px";
    const arrow = make("span", row, hasKids ? (open ? "▾" : "▸") : "·", "tree-arrow");
    if (hasKids && node.prefix) {
      arrow.onclick = ev => {
        ev.stopPropagation();
        if (expandedNodes.has(node.prefix)) expandedNodes.delete(node.prefix);
        else expandedNodes.add(node.prefix);
        renderTree();
      };
    }
    make("span", row, node.name, "tree-label").title = node.prefix || t("st.allSubsystems");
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

// 指针式内部拖拽信号到任意卡片（与 Windows 原生 .slx 文件拖放零冲突）
let dragSig = null, dragGhost = null, dragMoved = false, dragStartX = 0, dragStartY = 0;
function startPointerSignalDrag(s, ev) {
  dragSig = s; dragMoved = false; dragStartX = ev.clientX; dragStartY = ev.clientY;
}
window.addEventListener("mousemove", ev => {
  if (!dragSig) return;
  if (!dragMoved && Math.hypot(ev.clientX - dragStartX, ev.clientY - dragStartY) < 6) return;
  dragMoved = true;
  if (!dragGhost) dragGhost = make("div", document.body, `+ ${dragSig.name || dragSig.block.split("/").pop()}`, "drag-ghost");
  dragGhost.style.left = (ev.clientX + 12) + "px";
  dragGhost.style.top = (ev.clientY + 12) + "px";
  const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".w-card");
  document.querySelectorAll(".w-card").forEach(el => el.classList.toggle("drop-target", el === hit));
});
window.addEventListener("mouseup", ev => {
  if (!dragSig) return;
  const s = dragSig, moved = dragMoved;
  dragSig = null; dragMoved = false;
  dragGhost?.remove(); dragGhost = null;
  document.querySelectorAll(".w-card").forEach(el => el.classList.remove("drop-target"));
  if (!moved || running || saving) return;
  const sigKey = "bio:" + s.block;
  const shortName = s.name || s.block.split("/").pop();
  const hitCardEl = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".w-card");
  if (hitCardEl) {
    const card = cards.find(c => c.id === hitCardEl.dataset.cardId);
    if (!card) return;
    if (card.type === "plot") {
      card.traces = card.traces || [];
      if (!card.traces.some(tr => tr.signal === sigKey)) {
        card.traces.push({ signal: sigKey, label: shortName, color: sdiColors[card.traces.length % sdiColors.length] });
      }
      log(lang === "en" ? `Added trace ${shortName} to ${cardTitle(card)}` : `已将子波形 ${shortName} 叠加至「${cardTitle(card)}」`);
    } else {
      card.signal = sigKey;
      card.title = shortName;
      delete card.titleKey;
      log(lang === "en" ? `Bound ${cardTitle(card)} to ${shortName}` : `已将卡片绑定为信号 ${shortName}`);
    }
    persist(); renderDashboard(true);
  } else if (document.elementFromPoint(ev.clientX, ev.clientY)?.closest("#cardCanvas")) {
    cards.push({
      id: "c_" + Date.now(), type: "plot", title: shortName, unit: "", color: sdiColors[cards.length % sdiColors.length],
      span: 6, height: "md", yMode: "auto",
      traces: [{ signal: sigKey, label: shortName, color: sdiColors[cards.length % sdiColors.length] }]
    });
    persist(); renderDashboard(true);
    log(lang === "en" ? `Created new plot card for ${shortName}` : `已为 ${shortName} 新建波形卡片`);
  }
});

// ========== 底部参数标定表格 ==========
function paramRole(e) {
  if (/pi_speed$/i.test(e.block) && e.name === "P") return { role: "pi_p", base: e.default_val?.[0] || 1.8 };
  if (/pi_speed$/i.test(e.block) && e.name === "I") return { role: "pi_i", base: e.default_val?.[0] || 5.0 };
  return { role: "", base: 1.0 };
}

async function readParams(ids) {
  if (!ids.length || mock) return;
  if (!loaded) throw Error("请先连接并加载应用");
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
  if (!mock && !loaded) throw Error("真机模式请先加载应用");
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
  log(`${e.block || "Workspace"} / ${e.name} → [${params[id].join(", ")}]`);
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
      getVals = () => cells.map(c => { const v = c.value.trim(); return v === "" ? NaN : Number(v); });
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
  if (!view.pins.length) throw Error("请先星标至少一个常用参数");
  $("presetName").value = ""; $("presetDialog").showModal(); $("presetName").focus();
});
on("savePresetOk", () => {
  const name = $("presetName").value.trim();
  if (!name) return;
  const rows = view.pins.filter(id => params[id]?.length).map(id => {
    const e = model.params[id - 1];
    return { id, block: e.block, name: e.name, value: params[id].slice() };
  });
  if (!rows.length) throw Error("当前常用参数暂无有效值");
  view.presets.push({ name, rows });
  persist(); renderPresets(); $("presetDialog").close();
  log(`已保存参数预设「${name}」（${rows.length} 项）`);
});
on("reset", () => work(async () => {
  for (const id of view.pins) {
    if (initial[id]?.length) {
      if (mock || loaded) await writeParam(id, initial[id]);
      else params[id] = initial[id].slice();
    }
  }
  renderTable(); log("已恢复常用参数初值");
}));

// ========== 模型切换、Platform 切换与拖放 ==========
function emptyModel(name = "请选择或拖入 .slx 模型") { return { name, signals: [], params: [], irq: false, init: [] }; }

async function openModelPath(file) {
  const seq = ++loadSeq;
  if (!file) { path = ""; loaded = false; selectModel(mock ? demo : emptyModel()); data = mock ? preview : []; renderDashboard(false); return; }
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
    log("尚未检测到 bio/pt 编译表（需在真机模式编译）· " + e, true);
  }
  data = mock ? (samples.length ? samples : preview) : [];
  selectModel(meta);
}

async function refreshModelList(extraItem = null) {
  scannedModels = await invoke("scan_models", { root: null });
  if (extraItem && !scannedModels.some(m => m.path === extraItem.path)) scannedModels.unshift(extraItem);
  const list = [["", mock ? t("opt.builtinDemo") : t("opt.selectModel")]];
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
  else { data = mock ? preview : []; selectModel(mock ? demo : emptyModel()); }
  log(mock ? "已切换至离线仿真台架" : "已切换至 TargetPC1 (192.168.7.1) 真机平台");
}));

on("open", async () => {
  const file = await T.dialog.open({ multiple: false, filters: [{ name: "Simulink 模型", extensions: ["slx"] }] });
  if (file) {
    await openModelPath(file);
    if (!scannedModels.some(m => m.path === file)) {
      scannedModels.unshift({ label: file.split("\\").pop(), name: file.split("\\").pop(), path: file, has_meta: true, irq: false });
      await refreshModelList();
    }
    $("modelList").value = file;
  }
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
    log("编译完成，正在自动加载至 TargetPC1 …");
    await request("load_app"); loaded = true;
    await readParams(view.pins); renderTable();
    log("编译并加载完成，常用参数已回读");
  } else log("编译完成");
}

async function doLoadOnly() {
  if (!await confirmAction("Load Application", `将已编译 .mldatx 加载至 TargetPC1：\n${model.name}`)) return;
  loaded = false; renderTable(); log("Loading application …");
  if (!model.generated) await request("inspect_model", { path });
  await request("load_app"); loaded = true;
  await readParams(view.pins); renderTable();
  log("加载完成，常用参数已回读");
}

on("build", () => work(() => doBuild(true)));
$("buildMore").onclick = ev => { ev.stopPropagation(); $("buildMenu").hidden = !$("buildMenu").hidden; $("stopMenu").hidden = $("settingsMenu").hidden = $("cardCtxMenu").hidden = true; };
on("menuBuildDeploy", () => { $("buildMenu").hidden = true; return work(() => doBuild(true)); });
on("menuLoadOnly", () => { $("buildMenu").hidden = true; return work(() => doLoadOnly()); });

function openForceDialog() { $("isolated").checked = false; $("force").disabled = true; $("confirmStop").showModal(); }
$("isolated").onchange = () => ($("force").disabled = !$("isolated").checked);

async function doStop(opts = {}) {
  if (saving || stopBusy) return;
  stopBusy = true; sync();
  try {
    const r = await request("stop", opts);
    if (r.armed === true) { armedStop = true; sync(); log("已预约安全停机：待转速降至 ≤ 100 rpm 自动停机"); }
    else if (r.armed === false) { armedStop = false; sync(); log("已取消预约停机"); }
    else if (r.stopped) {
      armedStop = false;
      if (r.had_round) { saving = true; sync(); log("目标机已停，正在保存与归档数据 …"); }
      else { running = saving = false; sync(); log("目标机已停止"); }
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
$("stopMore").onclick = ev => { ev.stopPropagation(); $("stopMenu").hidden = !$("stopMenu").hidden; $("buildMenu").hidden = $("settingsMenu").hidden = $("cardCtxMenu").hidden = true; };
on("menuArmStop", () => { $("stopMenu").hidden = true; return doStop({ arm: true }); });
on("menuCancelArm", () => { $("stopMenu").hidden = true; return doStop({ cancel_arm: true }); });
on("menuForceStop", () => { $("stopMenu").hidden = true; openForceDialog(); });
on("armFromDlg", () => { $("confirmStop").close(); return doStop({ arm: true }); });
on("force", async () => { if (!$("isolated").checked) return; $("confirmStop").close(); await doStop({ confirmed: true }); });

on("start", () => work(async () => {
  const startSeq = loadSeq;
  const speedPath = $("speed").value;
  const tailPath = $("tail").value;
  if (!mock && !await confirmAction("Start TargetPC1", `${model.name}\n安全转速映射：${speedPath || "未映射（维持高速锁定）"}${scope ? "\n示波器测零期间请保持静止。" : ""}`)) return;
  if (startSeq !== loadSeq || (!mock && !loaded)) {
    log("模型状态已变化，本次启动已取消", true);
    return;
  }
  if (mock) {
    for (const e of model.params) {
      const m = paramRole(e);
      if (m.role && params[e.id]?.length) await request("set_param", { mock: true, index: e.id, value: params[e.id], role: m.role, base: m.base });
    }
  }
  samples = []; data = []; replaying = false; armedStop = false;
  $("live").classList.add("active"); $("replay").classList.remove("active");
  const bioKeys = collectActiveBioKeys();
  runSignalPaths = bioKeys.map(k => k.slice(4));
  const rpcSignals = runSignalPaths.map(bp => {
    const entry = model.signals.find(s => s.block === bp);
    return entry && entry.rows * entry.cols > 1 ? bp + "/s1" : bp;
  });
  renderDashboard(false); locked = true;
  log(scope && !mock ? "示波器测零与预触发布防中 …" : "正在启动实验 …");
  const gains = scopeChannels.map(ch => scopeGains[ch] || 100);
  const dir = await request("start", {
    mock, folder, scope, scope_addr: scopeAddr, scope_channels: scopeChannels, gain: gains,
    speed: speedPath, tail: tailPath, signals: rpcSignals
  });
  last = dir; running = true; renderTable(); renderTree();
  log("Running · " + dir); setPhase("Running");
}));

on("live", () => {
  replaying = false; $("live").classList.add("active"); $("replay").classList.remove("active");
  data = samples.length ? samples : (mock ? preview : []);
  renderDashboard(false);
  setPhase(running ? "Running" : samples.length ? "Done" : mock ? "Preview" : "Idle");
});
async function playback(dir) {
  const rows = await request("replay", dir ? { dir } : {});
  if (!rows.length) throw Error("该批次无回放数据");
  replaying = true; $("replay").classList.add("active"); $("live").classList.remove("active");
  data = rows;
  renderDashboard(false);
  setPhase("Replay"); log("Replay · " + (dir || last));
}
on("replay", () => playback(last));
const pickDir = () => T.dialog.open({ directory: true, multiple: false });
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
    show("version", t("app.title") + " v" + updater.version);
    show("notes", updater.body || "发现新版本，点击下方按钮自动更新并重启。");
    if (!running && !pending && !saving) $("update").showModal();
  } catch (e) { if (!silent) log("更新检查失败 · " + e, true); }
  finally { checkingUpdate = false; }
}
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

  preview = await invoke("preview");
  data = preview;
  selectModel(demo);

  await T.event.listen("drag-state", ({ payload }) => { $("dropOverlay").hidden = !payload; });
  await T.event.listen("file-drop", safe(async ({ payload: dropped }) => {
    if (running || saving || pending) { log("当前忙碌，暂不切换模型", true); return; }
    await openModelPath(dropped);
    if (!scannedModels.some(m => m.path === dropped)) {
      scannedModels.unshift({ label: dropped.split("\\").pop(), name: dropped.split("\\").pop(), path: dropped, has_meta: true, irq: false });
      await refreshModelList();
    }
    $("modelList").value = dropped;
  }));

  await T.event.listen("samples", ({ payload: batch }) => {
    if (!Array.isArray(batch) || !batch.length) return;
    samples.push(...batch);
    const p = batch.at(-1);
    const lock = !(Number.isFinite(p.rpm) && Math.abs(p.rpm) <= 100);
    if (locked !== lock) { locked = lock; sync(); }
    if (mock) setPhase(p.t < 2 ? "Align" : p.t < 3 ? "Accel" : p.t < 5 ? "No-Load" : p.t < 7 ? "Load Step" : p.t < 10 ? "1000 rpm" : "Decel");
    if (!paint && !replaying) {
      paint = true;
      requestAnimationFrame(() => {
        paint = false; data = samples;
        updateAllCardsLive(samples.at(-1));
        for (const w of cardWidgets.values()) {
          if (w.uplot) w.uplot.setData(colsFor(samples, w.defs));
        }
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

  const state = await invoke("ready");
  if (state.preview_model) {
    await openModelPath(state.preview_model);
    if (!scannedModels.some(m => m.path === state.preview_model)) {
      scannedModels.unshift({ label: state.preview_model.split("\\").pop(), name: state.preview_model.split("\\").pop(), path: state.preview_model, has_meta: true, irq: true });
      await refreshModelList();
    }
    $("modelList").value = state.preview_model;
  } else {
    const demoItem = scannedModels.find(m => m.name === "pmsm_speedgoat_host_demo" && m.has_meta);
    if (demoItem) {
      await openModelPath(demoItem.path);
      $("modelList").value = demoItem.path;
    }
  }
  updateAllCardsLive(data[Math.floor(data.length * 0.68)] || data.at(-1));
  setPhase("Preview");
  if (!state.smoke && !state.preview_model) checkUpdate(true);
}

init().catch(async e => {
  log("初始化失败 · " + e, true);
  await invoke("trace", { stage: String(e.stack || e) });
  await invoke("ready");
});

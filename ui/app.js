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
  if (sysLogs.length > 250) sysLogs.pop();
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
function confirmAction(title, text, okLabel = null) {
  show("title", title);
  show("description", text);
  $("ok").textContent = okLabel || t("actDlg.ok");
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

document.querySelectorAll(".x, [data-cancel]").forEach(x => {
  x.onclick = () => x.closest("dialog").close("no");
});

document.addEventListener("click", ev => {
  if (!ev.target.closest(".split-wrap")) {
    $("buildMenu").hidden = true;
    $("stopMenu").hidden = true;
    if ($("saveDirMenu")) $("saveDirMenu").hidden = true;
  }
  if (!ev.target.closest(".settings-wrap")) {
    $("settingsMenu").hidden = true;
  }
});

// ========== 国际化 ==========
let lang = localStorage.sgLang === "en" ? "en" : "zh";
let currentPhase = "Idle";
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

// ========== 双主题 & 刷新率 ==========
let theme = localStorage.sgTheme || "dark";
let fpsMode = localStorage.sgFpsMode === "60hz" ? "60hz" : "vsync";

function applyTheme(next) {
  theme = localStorage.sgTheme = next;
  document.documentElement.setAttribute("data-theme", theme);
  show("chkThemeDark", theme === "dark" ? "✓" : "");
  show("chkThemeLight", theme === "light" ? "✓" : "");
  invoke("set_window_theme", { dark: theme === "dark" }).catch(() => {});
  if (paneWidgets.size) renderDashboard(true);
}
function applyFpsMode(next, announce = false) {
  fpsMode = localStorage.sgFpsMode = next === "60hz" ? "60hz" : "vsync";
  show("chkFpsVsync", fpsMode === "vsync" ? "✓" : "");
  show("chkFps60", fpsMode === "60hz" ? "✓" : "");
  show("sbFps", lang === "en"
    ? (fpsMode === "60hz" ? "FPS: 60 Hz" : "FPS: Display")
    : (fpsMode === "60hz" ? "刷新率: 固定 60 Hz" : "刷新率: 跟随屏幕"));
  if (announce) log(lang === "en"
    ? `Waveform refresh rate: ${fpsMode === "60hz" ? "Fixed 60 Hz" : "Follow Display"}`
    : `波形刷新率已设为：${fpsMode === "60hz" ? "固定 60 Hz" : "默认跟随屏幕"}`);
}

// ========== 核心运行状态（纯真机，无虚拟机） ==========
function emptyModel(name = "") {
  return {
    name: name || (lang === "en" ? "No model selected" : "未选择模型"),
    signals: [], params: [], irq: false, has_mldatx: false, needs_rebuild: false, stop_time: null,
    init: [], init_comments: {}, host_lists: { gains: [], recipe: [], build: [], obs: [] }
  };
}

let connected = false, loaded = false, running = false, saving = false, pending = false;
let locked = true, armedStop = false, stopBusy = false;
let runGainLocked = true; // 运行中控制器增益默认上锁，防误触
let targetAppName = "", targetStopTime = null;
let path = "", port = "", dynLive = false, rtmConnected = false;
let model = emptyModel(), scannedModels = [], loadSeq = 0;
let view = null, key = "", params = {}, initial = {}, syncedIds = new Set();

// 3 路独立停机保存勾（每次启动默认全不勾选，日常调参秒停不落盘；勾任意 ≥1 路停机自动归档并弹 CC 总览图）
let saveSg = false;
let saveDyn = false;
let saveScope = false;
let customSaveDir = localStorage.sgCustomSaveDir || "";

// 监控分屏与时间窗
let layoutMode = ["1x1", "1x2", "2x2", "3x2", "1p5", "3x3"].includes(localStorage.sgLayout) ? localStorage.sgLayout : "2x2";
let maximizedPaneId = null;
let timeWinMode = localStorage.sgTimeWinMode === "full" ? "full" : "roll";
let timeWinSec = Math.max(0.5, Math.min(3600, Number(localStorage.sgTimeWinSec) || 5));

// 左侧浏览器与底部抽屉状态
let expTab = "tree", tableTab = "gains", selectedPrefix = "";
let controlOnlyFilter = true;
let expandedNodes = new Set(["CONTROL", "CONTROL/CURRENT_LOOP", "CONTROL/SPEED_LOOP", "PMSM Control"]);

// 示波器配置
let scopeAddr = localStorage.scopeAddr || "192.168.8.2:5025";
let scopeChannels = safeJsonParse(localStorage.scopeChannels, [2, 3, 4]);
if (!Array.isArray(scopeChannels) || !scopeChannels.length) scopeChannels = [2, 3, 4];
let scopeGains = safeJsonParse(localStorage.scopeGains, { 1: 100, 2: 100, 3: 100, 4: 100 });

// 采样与视图缩放状态
let last = "", samples = [], data = [];
let runSignalPaths = null;
let manualZoomed = false;

function modelDirOf(slxPath) {
  if (!slxPath) return "";
  const idx = Math.max(slxPath.lastIndexOf("\\"), slxPath.lastIndexOf("/"));
  return idx > 0 ? slxPath.slice(0, idx) : "";
}
function effectiveSaveRoot() {
  if (customSaveDir) return customSaveDir;
  const md = modelDirOf(path);
  return md ? `${md}\\file_scopes` : "./file_scopes";
}
function updateSaveDirHints() {
  const root = effectiveSaveRoot();
  const isCustom = !!customSaveDir;
  if ($("btnSaveDir")) {
    $("btnSaveDir").classList.toggle("is-custom", isCustom);
    $("btnSaveDir").dataset.tip = isCustom
      ? `打开已指定的固定保存目录：${root}\n（点击右侧 ▾ 可切回默认跟随模型 ./file_scopes）`
      : `打开当前保存目录（默认跟随模型）：${root}\n每次保存自动按「时间戳_模型名」建子文件夹`;
  }
  show("chkSaveFollow", isCustom ? "" : "✓");
  show("chkSaveCustom", isCustom ? "✓" : "");
  if ($("lblSaveCustom")) {
    const shortName = isCustom ? (customSaveDir.split(/[\\/]/).filter(Boolean).pop() || customSaveDir) : "";
    $("lblSaveCustom").textContent = isCustom
      ? (lang === "en" ? `Pinned (${shortName})…` : `固定目录 (${shortName})…`)
      : t("save.custom");
  }
}
function autoSpeedPath(m) {
  const sigs = m?.signals || [];
  const hit = sigs.find(s => s.block.endsWith("TELEMETRY_UNPACK/n_meas") || s.block.endsWith("FAST_TELEMETRY/n_meas"))
    || sigs.find(s => s.block.endsWith("/n_meas") || s.name === "n_meas")
    || sigs.find(s => /^(n_meas|speed_meas|rpm_meas|n_fb|speed_fb)$/i.test(s.block.split("/").pop() || s.name || ""));
  return hit ? hit.block : "";
}

// ========== 即时悬浮注释气泡 (.sg-tip · 160 ms) ==========
const SUBSYSTEM_TIPS = {
  "CONTROL": "算法层（日常实验修改区）：包含速度环、电流环与实验状态机",
  "HARDWARE": "硬件驱动层（底盘固定区）：包含 ADC 采样、编码器、PWM 发波、软保护与遥测打包，日常无需改动",
  "SPEED_LOOP": "速度外环：由转速给定与实测转速经 PI 调节器生成 q 轴电流指令 iq_ref",
  "CURRENT_LOOP": "电流内环（10 kHz 中断）：执行 Clark/VSD 坐标变换、MPCC 预测控制与六相 SVPWM 调制",
  "STATE_MACHINE": "实验状态机与工况配方：控制目标转速曲线、启停序列与自动分段流程",
  "VSD": "双三相矢量空间解耦（VSD）/ 容错主 dq 投影变换：提取主转矩电流 id/iq 与谐波观测 ix/iy",
  "PI_CURRENT": "主 dq 纯 PI 电流环：两个原生 Simulink 离散 PI 控制器，输出归一化电压指令",
  "FT_PWM": "固定 b 相开路五健康相最小二范数 PWM 分配（FT-MN）：自动分配 5 路健康桥臂占空比",
  "MPCC": "无差拍 / 模型预测电流控制核心：计算 d-q 轴电压指令并抑制 x-y 谐波电流",
  "SVPWM": "双三相空间矢量脉宽调制：将电压指令转换为 6 路桥臂占空比 duty_a..w",
  "ADC": "IO397 4 路模拟量采集与 0～0.3 s 自动零漂校准：读取 ia/ic/iu/iw 霍尔相电流",
  "ENCODER": "增量式编码器接口：解算电角度 θe 与电机实测转速 n_meas",
  "PWM": "IO397 6 路 10 kHz PWM 发波（经 B2 板与 13 板 CPLD 输出 12 路互补驱动与 1.5 μs 死区）",
  "PROTECT": "硬件与软件双重过流/飞车/反转保护联锁",
  "TELEMETRY_UNPACK": "1 kHz 双缓冲遥测解包：向上位机无撕裂输出 25 路核心观测信号",
  "IRQ_DISPATCH": "10 kHz 硬件中断调度器：同步触发 ADC 采样、电流环计算与 PWM 更新",
  "FIFO": "10 kHz 高速录波缓冲队列：停机时通过 File Scope 完整导出 .mat",
  "VFD": "菱士达 E1000 变频器 RS485 通信与转矩加载模块（给定百分比与实际转矩为非线性关系，需按 DYN-200 读数调节）",
  "RS485": "与菱士达 E1000 变频器的 RS485 通信模块",
  "Workspace (init.m)": "MATLAB 工作区变量（源自 init.m）：包含电机本体参数、采样周期与限幅常量"
};

const PARAM_TIPS = {
  "kp_spd": "速度环比例增益 Kp（在线免编译微调，增大加快转速响应）",
  "ki_spd": "速度环积分增益 Ki（在线免编译微调，消除稳态转速静差）",
  "kp_id": "d 轴电流环 PI 比例增益 Kp（按 Vdc/√3 归一化，默认 0.35，在线免编译微调）",
  "ki_id": "d 轴电流环 PI 积分增益 Ki（按 Vdc/√3 归一化，默认 7，消除 d 轴稳态静差）",
  "kp_iq": "q 轴电流环 PI 比例增益 Kp（按 Vdc/√3 归一化，默认 0.35，在线免编译微调）",
  "ki_iq": "q 轴电流环 PI 积分增益 Ki（按 Vdc/√3 归一化，默认 7，消除 q 轴稳态静差）",
  "ft_duty_min": "容错健康相占空比下限（默认 0.02）",
  "ft_duty_max": "容错健康相占空比上限（默认 0.98）",
  "ft_duty_margin": "容错电压分配边界缩放裕度（默认 0.95）",
  "P": "PI 调节器比例系数 P（在线免编译微调）",
  "I": "PI 调节器积分系数 I（在线免编译微调）",
  "kd_mpcc": "d 轴电流环比例/预测增益（在线免编译微调）",
  "kq_mpcc": "q 轴电流环比例/预测增益（在线免编译微调）",
  "kff_mpcc": "反电动势 / 交叉耦合前馈系数（在线免编译微调）",
  "ki_d": "d 轴电流积分补偿增益（在线免编译微调，抑制参数失配稳态误差）",
  "ki_q": "q 轴电流积分补偿增益（在线免编译微调，抑制负载扰动静差）",
  "umax_ratio": "基波电压矢量幅值限幅比例（相对于母线电压圆）",
  "ui_ratio": "电流积分器抗饱和限幅比例",
  "motion_ff_enable": "速度环前馈开关（0 = 关闭，1 = 开启）",
  "Vdc": "直流母线电压设定值 (V)（编译期参数，改后需重新编译并加载）",
  "Rs": "定子相电阻 (Ω)（编译期电机参数）",
  "Ld": "d 轴电感 (H)（编译期电机参数）",
  "Lq": "q 轴电感 (H)（编译期电机参数）",
  "psif": "永磁体磁链 (Wb)（编译期电机参数）",
  "p": "电机极对数（编译期电机参数）",
  "Ts_i": "电流内环采样/控制周期 (s)，默认 1e-4 s (10 kHz)",
  "Ts_spd": "速度外环采样/控制周期 (s)，默认 1e-3 s (1 kHz)",
  "I_MAX": "软件过流保护阈值 (A)，触发后立即封波保护逆变器",
  "N_WRONG_DIR_TRIP_RPM": "反转保护触发转速阈值 (rpm)",
  "SPD_U_LIM": "速度环输出 q 轴电流限幅 (A)",
  "ID_SET": "d 轴目标电流设定值 (A)，隐极机常规为 0",
  "G_IQ_REF": "q 轴电流参考限幅或缩放系数",
  "EXP_TORQUE_PCT": "菱士达 E1000 变频器三档加载百分比 [1×3]（0 为空载；变频器并非线性比例关系，需对照 DYN-200 实测扭矩调节）"
};

function tipForSubsystem(name, prefix) {
  if (SUBSYSTEM_TIPS[name]) return SUBSYSTEM_TIPS[name];
  if (prefix) {
    const parts = prefix.split("/");
    for (let i = parts.length - 1; i >= 0; i--) {
      if (SUBSYSTEM_TIPS[parts[i]]) return `${prefix}\n${SUBSYSTEM_TIPS[parts[i]]}`;
    }
    return `子系统路径：${prefix}（点击筛选该子系统下的全部可调参数）`;
  }
  return "显示模型全部子系统下的参数";
}

function tipForParam(e) {
  const leaf = e.block ? e.block.split("/").pop() : e.name;
  const note = PARAM_TIPS[leaf] || PARAM_TIPS[e.name]
    || model?.init_comments?.[leaf] || model?.init_comments?.[e.name];
  const base = note ? `${leaf}：${note}` : `${e.block || "Workspace"} / ${e.name}`;
  if (isRecipeParam(e)) return `${base}\n[仅停机可改] 运行中锁死防误触`;
  if (isGainParam(e)) return `${base}\n[免编译调参] 停机可改，运行中解锁后亦可微调`;
  return base;
}

function tipForInitVar(k) {
  const note = model?.init_comments?.[k] || PARAM_TIPS[k];
  return note ? `${k}：${note}\n[需 Build] 写入 init.m 后须重新编译并加载生效` : `${k}（init.m 编译期变量，修改后需重新编译并加载）`;
}

function initTooltips() {
  const tipEl = $("sgTip");
  if (!tipEl) return;
  const hasPopover = typeof tipEl.showPopover === "function";
  let timer = null, activeEl = null, lastX = 0, lastY = 0, shown = false;
  const hide = () => {
    clearTimeout(timer); timer = null; activeEl = null;
    if (shown) {
      shown = false;
      if (hasPopover) { try { tipEl.hidePopover(); } catch (_) {} }
    }
    tipEl.hidden = true;
  };
  const place = (x, y) => {
    tipEl.hidden = false;
    if (hasPopover && !shown) {
      try { tipEl.showPopover(); shown = true; } catch (_) { shown = true; }
    } else {
      shown = true;
    }
    const rect = tipEl.getBoundingClientRect();
    let left = x + 12, top = y + 16;
    if (left + rect.width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - rect.width - 8);
    if (top + rect.height > window.innerHeight - 8) top = Math.max(8, y - rect.height - 10);
    tipEl.style.left = left + "px";
    tipEl.style.top = top + "px";
  };
  document.addEventListener("mouseover", ev => {
    const target = ev.target.closest("[data-tip]");
    if (!target || !target.dataset.tip) { hide(); return; }
    if (target === activeEl) return;
    hide();
    activeEl = target;
    lastX = ev.clientX; lastY = ev.clientY;
    timer = setTimeout(() => {
      if (!activeEl || !document.body.contains(activeEl)) return;
      tipEl.textContent = activeEl.dataset.tip;
      place(lastX, lastY);
    }, 160);
  });
  document.addEventListener("mousemove", ev => {
    lastX = ev.clientX; lastY = ev.clientY;
    if (shown) place(lastX, lastY);
  });
  document.addEventListener("mouseout", ev => {
    if (activeEl && (!ev.relatedTarget || !activeEl.contains(ev.relatedTarget))) hide();
  });
  document.addEventListener("mousedown", hide);
  document.addEventListener("scroll", hide, true);
}

// ========== VS Code 风格无边框标题栏交互 ==========
function initWindowFrame() {
  const bar = $("topbar");
  if (!bar) return;
  const isInteractive = el => !!el.closest("button, select, input, label, .pop-menu, .win-ctrls");
  bar.addEventListener("mousedown", ev => {
    if (ev.button !== 0 || ev.detail >= 2 || isInteractive(ev.target)) return;
    invoke("win_action", { act: "drag" }).catch(() => {});
  });
  bar.addEventListener("dblclick", ev => {
    if (isInteractive(ev.target)) return;
    invoke("win_action", { act: "max" }).then(isMax => {
      document.body.classList.toggle("is-max", !!isMax);
    }).catch(() => {});
  });
  on("winMin", () => invoke("win_action", { act: "min" }));
  on("winMax", async () => {
    const isMax = await invoke("win_action", { act: "max" });
    document.body.classList.toggle("is-max", !!isMax);
  });
  on("winClose", () => invoke("win_action", { act: "close" }));
  invoke("win_action", { act: "is_max" }).then(isMax => {
    document.body.classList.toggle("is-max", !!isMax);
  }).catch(() => {});
}

// ========== 论文级黑白双底色曲线配色规范（对齐四篇小论文定版色板） ==========
const SG_PALETTE = {
  light: {
    ref: "#C83E37",   // 给定/参考值：论文朱砂红 (虚线)
    meas: "#1D3557",  // 实测/跟随值：论文藏青蓝 (实线)
    a: "#1D3557",     // 第一套 ABC 实线：藏青蓝 / 琥珀橙 / 松石青
    b: "#D97706",
    c: "#1B786E",
    u: "#C83E37",     // 第二套 UVW 虚线：朱砂红 / 森林绿 / 皇家紫
    v: "#2E7D32",
    w: "#6D3B9E",
    extra: ["#1D3557", "#C83E37", "#1B786E", "#D97706", "#6D3B9E", "#2E7D32"]
  },
  dark: {
    ref: "#FF6B6B",   // 给定/参考值：高亮珊瑚朱红 (虚线)
    meas: "#38BDF8",  // 实测/跟随值：高亮冰川蓝 (实线)
    a: "#38BDF8",     // 第一套 ABC 实线：冰川蓝 / 琥珀金 / 薄荷青
    b: "#FBBF24",
    c: "#2DD4BF",
    u: "#FF6B6B",     // 第二套 UVW 虚线：珊瑚红 / 荧光翠绿 / 薰衣草紫
    v: "#4ADE80",
    w: "#C084FC",
    extra: ["#38BDF8", "#FF6B6B", "#2DD4BF", "#FBBF24", "#C084FC", "#4ADE80"]
  }
};
function activePalette(mode = theme) {
  return mode === "light" ? SG_PALETTE.light : SG_PALETTE.dark;
}
function resolveOvTraceStyle(tr, mode, idx) {
  const pal = activePalette(mode);
  let color = pal.meas;
  if (tr.role === "ref") color = pal.ref;
  else if (tr.role === "meas") color = pal.meas;
  else if (tr.phase && pal[tr.phase]) color = pal[tr.phase];
  else color = pal.extra[idx % pal.extra.length];
  const dash = tr.dash ? (tr.role === "ref" ? [6, 4] : [5, 3]) : undefined;
  return { color, dash };
}

const syncGroup = uPlot.sync("sg-cctv-sync");
let panes = [];
let paneWidgets = new Map(); // paneId -> { kind, uplots: [{u, defs, box}], ... }

// ========== 信号智能匹配（兼容新版 demo 与老版 FT/RESO） ==========
const BUILTIN_SIGNALS = [
  { key: "builtin:rpm",    zh: "实测转速 n_meas (rpm)", en: "Measured Speed n_meas (rpm)", unit: "rpm", get: p => p?.rpm },
  { key: "builtin:torque", zh: "轴端扭矩 (N·m)",        en: "Shaft Torque (N·m)",          unit: "N·m", get: p => p?.meter_valid ? p.torque : null },
  { key: "builtin:time",   zh: "运行时间 (s)",          en: "Elapsed Time (s)",            unit: "s",   get: p => p?.t }
];

function findBioSignal(names) {
  const sigs = model?.signals || [];
  const lowerNames = names.map(n => n.toLowerCase());
  // 1. 优先匹配 1 kHz 双缓冲遥测解包（无撕裂、最稳）
  for (const want of lowerNames) {
    const hit = sigs.find(s => {
      const leaf = (s.name || s.block.split("/").pop() || "").toLowerCase();
      return leaf === want && (s.block.includes("TELEMETRY_UNPACK/") || s.block.includes("FAST_TELEMETRY/"));
    });
    if (hit) return "bio:" + hit.block;
  }
  // 2. 匹配 CONTROL/* 中的 TestPoint 或显式信号名
  for (const want of lowerNames) {
    const hit = sigs.find(s => {
      const sn = (s.name || "").toLowerCase();
      const leaf = (s.block.split("/").pop() || "").toLowerCase();
      return (sn === want || leaf === want) && s.block.startsWith("CONTROL/");
    });
    if (hit) return "bio:" + hit.block;
  }
  // 3. 全局兜底匹配
  for (const want of lowerNames) {
    const hit = sigs.find(s => {
      const sn = (s.name || "").toLowerCase();
      const leaf = (s.block.split("/").pop() || "").toLowerCase();
      return sn === want || leaf === want;
    });
    if (hit) return "bio:" + hit.block;
  }
  return null;
}

function bioDisplayName(s) {
  if (s.name && s.name.trim()) return s.name.trim();
  return s.block.split("/").pop() || s.block;
}

function sortedCustomSignals() {
  const obsList = (model?.host_lists?.obs || []).map(x => x.toLowerCase());
  const sigs = (model?.signals || []).filter(s => s.rows * s.cols === 1);
  const scored = sigs.map(s => {
    const nm = bioDisplayName(s).toLowerCase();
    let rank = 3;
    if (obsList.includes(nm)) rank = 0;
    else if (s.test_point) rank = 1;
    else if (s.block.startsWith("CONTROL/")) rank = 2;
    return { s, rank, nm };
  });
  scored.sort((a, b) => a.rank - b.rank || a.nm.localeCompare(b.nm));
  const seen = new Set();
  const out = [];
  for (const { s, rank } of scored) {
    const k = "bio:" + s.block;
    if (seen.has(k)) continue;
    seen.add(k);
    const prefix = rank === 0 ? "★ " : rank === 1 ? "⦿ " : s.block.startsWith("CONTROL/") ? "· " : "[HW] ";
    out.push({ key: k, label: `${prefix}${bioDisplayName(s)} (${s.block})`, short: bioDisplayName(s), rank });
  }
  for (const b of BUILTIN_SIGNALS) {
    out.push({ key: b.key, label: lang === "en" ? b.en : b.zh, short: lang === "en" ? b.en : b.zh, rank: 4 });
  }
  return out;
}

function isThreePhaseModel(m = model) {
  const initHit = (m?.init || []).find(([k]) => k === "NUM_PHASES");
  if (initHit && Number(String(initHit[1]).trim()) === 3) return true;
  return /(^|_)(three_phase|3phase|3ph)(_|$)/i.test(m?.name || "");
}

function resolvePresetTraces(pane) {
  const pal = activePalette(theme);
  const is3ph = isThreePhaseModel();
  const mk = (sigKey, label, color, dash = null) => sigKey ? { signal: sigKey, label, color, dash } : null;
  switch (pane.preset) {
    case "speed": {
      const nRef = findBioSignal(["n_ref", "clamp_speed_ref", "exp_speed_target_rpm"]);
      const out = [
        mk("builtin:rpm", "n_meas", pal.meas),
        mk(nRef, "n_ref", pal.ref, [6, 4])
      ].filter(Boolean);
      return { groups: [{ title: "", traces: out }] };
    }
    case "iq": {
      const out = [
        mk(findBioSignal(["iq_meas", "iq"]), "iq", pal.meas),
        mk(findBioSignal(["iq_ref"]), "iq_ref", pal.ref, [6, 4])
      ].filter(Boolean);
      return { groups: [{ title: "", traces: out.length ? out : [mk("builtin:rpm", "n_meas", pal.meas)] }] };
    }
    case "id": {
      const out = [
        mk(findBioSignal(["id_meas", "id"]), "id", pal.meas),
        mk(findBioSignal(["id_ref"]), "id_ref", pal.ref, [6, 4])
      ].filter(Boolean);
      return { groups: [{ title: "", traces: out.length ? out : [mk("builtin:rpm", "n_meas", pal.meas)] }] };
    }
    case "phase": {
      const abc = [
        mk(findBioSignal(["ia"]), "ia", pal.a),
        mk(findBioSignal(["ib"]), "ib", pal.b),
        mk(findBioSignal(["ic"]), "ic", pal.c)
      ].filter(Boolean);
      if (is3ph) return { groups: [{ title: "", traces: abc }] };
      const uvw = [
        mk(findBioSignal(["iu"]), "iu", pal.u, [5, 3]),
        mk(findBioSignal(["iv"]), "iv", pal.v, [5, 3]),
        mk(findBioSignal(["iw"]), "iw", pal.w, [5, 3])
      ].filter(Boolean);
      if (pane.split && abc.length && uvw.length) {
        return { groups: [{ title: "ABC", traces: abc }, { title: "UVW", traces: uvw }] };
      }
      return { groups: [{ title: "", traces: [...abc, ...uvw] }] };
    }
    case "duty": {
      const abc = [
        mk(findBioSignal(["duty_a"]), "duty_a", pal.a),
        mk(findBioSignal(["duty_b"]), "duty_b", pal.b),
        mk(findBioSignal(["duty_c"]), "duty_c", pal.c)
      ].filter(Boolean);
      if (is3ph) return { groups: [{ title: "", traces: abc }] };
      const uvw = [
        mk(findBioSignal(["duty_u"]), "duty_u", pal.u, [5, 3]),
        mk(findBioSignal(["duty_v"]), "duty_v", pal.v, [5, 3]),
        mk(findBioSignal(["duty_w"]), "duty_w", pal.w, [5, 3])
      ].filter(Boolean);
      if (pane.split && abc.length && uvw.length) {
        return { groups: [{ title: "ABC", traces: abc }, { title: "UVW", traces: uvw }] };
      }
      return { groups: [{ title: "", traces: [...abc, ...uvw] }] };
    }
    case "torque": {
      return {
        groups: [{
          title: "",
          traces: [mk("builtin:torque", "Torque (N·m)", pal.meas)]
        }]
      };
    }
    case "custom": {
      const raw = pane.customSignals || [];
      const list = raw.map((sigKey, i) => ({
        signal: sigKey,
        label: signalLabel(sigKey),
        color: raw.length === 2 ? (i === 0 ? pal.meas : pal.ref) : pal.extra[i % pal.extra.length],
        dash: raw.length === 2 && i === 1 ? [5, 3] : null,
        removable: true
      }));
      return { groups: [{ title: "", traces: list }] };
    }
    default:
      return { groups: [] };
  }
}

function defaultPanesForModel() {
  const is3ph = isThreePhaseModel();
  const ix = findBioSignal(["ix"]);
  const iy = findBioSignal(["iy"]);
  const ud = findBioSignal(["ud_abc_cmd"]);
  const uq = findBioSignal(["uq_abc_cmd"]);
  const iqFf = findBioSignal(["iq_ff_a"]);
  const iqPi = findBioSignal(["iq_pi_a"]);
  return [
    { id: "p1", preset: "speed" },
    { id: "p2", preset: "iq" },
    { id: "p3", preset: "id" },
    { id: "p4", preset: "phase", split: false },
    { id: "p5", preset: "duty", split: false },
    { id: "p6", preset: "gauge_rpm", min: 0, max: 1200, safeMax: 100 },
    { id: "p7", preset: "torque" },
    { id: "p8", preset: "custom", customSignals: is3ph ? [ud, uq].filter(Boolean) : [ix, iy].filter(Boolean) },
    { id: "p9", preset: "custom", customSignals: is3ph ? [iqFf, iqPi].filter(Boolean) : [ud, uq].filter(Boolean) }
  ];
}

function visiblePaneList() {
  if (maximizedPaneId) {
    const hit = panes.find(p => p.id === maximizedPaneId);
    if (hit) return [hit];
    maximizedPaneId = null;
  }
  const n = layoutMode === "1x1" ? 1 : layoutMode === "1x2" ? 2 : layoutMode === "2x2" ? 4 : (layoutMode === "3x2" || layoutMode === "1p5") ? 6 : 9;
  return panes.slice(0, n);
}

function collectActiveBioKeys() {
  const keys = [];
  const add = k => { if (k && k.startsWith("bio:") && !keys.includes(k)) keys.push(k); };
  // 订阅全部 9 个分屏槽位信号，运行中自由切换 1×1 / 2×2 / 1+5 / 3×3 均有实时曲线
  for (const pane of panes) {
    if (pane.preset === "stat" && pane.statSignal) add(pane.statSignal);
    else if (pane.preset !== "gauge_rpm") {
      const { groups } = resolvePresetTraces(pane);
      for (const g of groups) for (const tr of g.traces) add(tr.signal);
    }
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
    if (idx >= 0) {
      return p => (Array.isArray(p?.extra) && idx < p.extra.length) ? (p.extra[idx] ?? null) : null;
    }
  }
  return () => null;
}

function signalLabel(sigKey) {
  const b = BUILTIN_SIGNALS.find(x => x.key === sigKey);
  if (b) return lang === "en" ? b.en : b.zh;
  if (sigKey && sigKey.startsWith("bio:")) {
    const bp = sigKey.slice(4);
    const hit = (model?.signals || []).find(s => s.block === bp);
    return hit ? bioDisplayName(hit) : (bp.split("/").pop() || bp);
  }
  return sigKey || "—";
}

// ========== 渲染监控分屏画布 ==========
let dragPaneId = null;

function renderDashboard(preserveUi = false) {
  const prevVis = new Map();
  if (preserveUi) {
    for (const [id, w] of paneWidgets.entries()) {
      if (w.uplots) prevVis.set(id, w.uplots.map(up => up.u.series.slice(1).map(s => s.show)));
    }
  }

  for (const w of paneWidgets.values()) {
    if (w.uplots) w.uplots.forEach(up => up.u?.destroy());
  }
  paneWidgets.clear();

  const grid = $("cctvGrid");
  grid.replaceChildren();
  const activeLayout = maximizedPaneId ? "1x1" : layoutMode;
  grid.className = "cctv-grid layout-" + activeLayout;

  document.querySelectorAll("#layoutBar button").forEach(b => {
    b.classList.toggle("active", !maximizedPaneId && b.dataset.layout === layoutMode);
  });

  const cs = getComputedStyle(document.documentElement);
  const gridStroke = cs.getPropertyValue("--grid-line").trim() || "#262d3b";
  const axisStroke = cs.getPropertyValue("--axis-txt").trim() || "#8d99ae";

  const visible = visiblePaneList();
  const customOpts = sortedCustomSignals();

  visible.forEach((pane, slotIdx) => {
    const el = make("article", grid, null, "cctv-pane");
    el.dataset.paneId = pane.id;

    // 标题栏：编号 + 选择题下拉 + 可选合并/分两组或自定义下拉 + 图例开关 + 全屏按钮
    const head = make("header", el, null, "pane-head");
    head.draggable = true;
    head.ondragstart = ev => {
      dragPaneId = pane.id;
      ev.dataTransfer.effectAllowed = "move";
    };
    el.ondragover = ev => {
      if (dragPaneId && dragPaneId !== pane.id) {
        ev.preventDefault();
        el.classList.add("drag-over");
      }
    };
    el.ondragleave = () => el.classList.remove("drag-over");
    el.ondrop = ev => {
      el.classList.remove("drag-over");
      if (!dragPaneId || dragPaneId === pane.id) return;
      ev.preventDefault();
      const a = panes.findIndex(p => p.id === dragPaneId);
      const b = panes.findIndex(p => p.id === pane.id);
      if (a >= 0 && b >= 0) {
        [panes[a], panes[b]] = [panes[b], panes[a]];
        persist();
        renderDashboard(true);
      }
      dragPaneId = null;
    };
    head.ondblclick = ev => {
      if (ev.target.closest("select, button, input")) return;
      maximizedPaneId = maximizedPaneId === pane.id ? null : pane.id;
      renderDashboard(true);
    };

    make("span", head, `#${slotIdx + 1}`, "pane-idx");

    const sel = make("select", head, null, "pane-preset");
    sel.dataset.tip = "画面观测选择题：可切换转速、q/d 轴电流、相电流、PWM 占空比、扭矩、转速表盘或自定义信号；拖拽标题栏可互换画面位置";
    const is3ph = isThreePhaseModel();
    const presetOrder = ["speed", "iq", "id", "phase", "duty", "torque", "gauge_rpm", "stat", "custom"];
    for (const k of presetOrder) {
      const label = (k === "phase" && is3ph) ? t("preset.phase3") : t("preset." + k);
      sel.add(new Option(label, k));
    }
    sel.value = pane.preset;
    sel.onchange = () => {
      pane.preset = sel.value;
      if (pane.preset === "gauge_rpm" && !Number.isFinite(pane.max)) {
        pane.min = 0; pane.max = 1200; pane.safeMax = 100;
      }
      if (pane.preset === "stat" && !pane.statSignal) pane.statSignal = "builtin:rpm";
      if (pane.preset === "custom" && !Array.isArray(pane.customSignals)) pane.customSignals = [];
      persist();
      renderDashboard(true);
    };

    // 相电流 / 占空比专属：六相模型支持合并 vs ABC/UVW 分两组切换（单三相自动隐藏）
    if (!is3ph && (pane.preset === "phase" || pane.preset === "duty")) {
      const tog = make("div", head, null, "pane-split-tog");
      tog.dataset.tip = "合并：六相曲线同框对比（第一套 ABC 实线 + 第二套 UVW 虚线）\n分两组：ABC 与 UVW 上下分框独立显示";
      const bMerge = make("button", tog, t("phase.merge"), !pane.split ? "active" : "");
      const bSplit = make("button", tog, t("phase.split"), pane.split ? "active" : "");
      bMerge.onclick = () => { pane.split = false; persist(); renderDashboard(true); };
      bSplit.onclick = () => { pane.split = true; persist(); renderDashboard(true); };
    }

    // 自定义观测 / 实时数字卡专属下拉
    if (pane.preset === "custom") {
      const csel = make("select", head, null, "pane-custom-sel");
      csel.add(new Option(lang === "en" ? "+ Add Signal…" : "+ 添加观测信号…", ""));
      for (const o of customOpts) csel.add(new Option(o.label, o.key));
      csel.onchange = () => {
        if (!csel.value) return;
        pane.customSignals = pane.customSignals || [];
        if (!pane.customSignals.includes(csel.value)) {
          pane.customSignals.push(csel.value);
          persist();
          renderDashboard(true);
        }
        csel.value = "";
      };
    } else if (pane.preset === "stat") {
      const ssel = make("select", head, null, "pane-custom-sel");
      for (const o of customOpts) ssel.add(new Option(o.label, o.key));
      ssel.value = pane.statSignal || "builtin:rpm";
      ssel.onchange = () => {
        pane.statSignal = ssel.value;
        persist();
        renderDashboard(true);
      };
    }

    const legBox = make("div", head, null, "w-legend");

    const zBtn = make("button", head, maximizedPaneId === pane.id ? "🗗" : "⛶", "pane-zoom-btn");
    zBtn.dataset.tip = maximizedPaneId === pane.id ? "退回多画面分屏（或双击标题栏）" : "全屏放大当前画面（或双击标题栏）";
    zBtn.onclick = () => {
      maximizedPaneId = maximizedPaneId === pane.id ? null : pane.id;
      renderDashboard(true);
    };

    const body = make("div", el, null, "pane-body");

    if (pane.preset === "gauge_rpm") {
      renderGaugePane(pane, body, el);
    } else if (pane.preset === "stat") {
      renderStatPane(pane, body, el);
    } else {
      renderPlotPane(pane, body, legBox, el, gridStroke, axisStroke, prevVis.get(pane.id));
    }
  });

  updateAllLive(data.length ? data.at(-1) : null);
  requestAnimationFrame(resizeAllCharts);
}

function renderGaugePane(pane, container, el) {
  const body = make("div", container, null, "gauge-body");
  const min = Number.isFinite(pane.min) ? pane.min : 0;
  const max = Number.isFinite(pane.max) && pane.max > min ? pane.max : 1200;
  const mid = (min + max) / 2;
  const safeMax = Number.isFinite(pane.safeMax) ? pane.safeMax : 100;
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
    `<path class="g-val" stroke="#3b82f6" d="M 36.3 119 A 62 62 0 1 1 143.7 119" stroke-dasharray="260" stroke-dashoffset="260" />` +
    safePathHtml +
    `<g class="g-needle-grp" transform="rotate(-120 90 88)"><line x1="90" y1="88" x2="90" y2="34" class="g-needle" /><circle cx="90" cy="88" r="5" class="g-hub" /></g>` +
    `<text x="18" y="128" class="g-tick">${min}</text>` +
    `<text x="90" y="14" text-anchor="middle" class="g-tick">${Number(mid.toFixed(1))}</text>` +
    `<text x="164" y="128" text-anchor="end" class="g-tick g-tick-edit" data-edit-max="1">${max}</text>`;
  body.append(svg);

  const maxTick = svg.querySelector("[data-edit-max]");
  if (maxTick) {
    maxTick.onclick = ev => {
      ev.stopPropagation();
      body.querySelector(".inline-range-pop")?.remove();
      const pop = make("div", body, null, "inline-range-pop");
      make("span", pop, "Max:");
      const inp = make("input", pop);
      inp.type = "number"; inp.step = "any"; inp.value = String(max);
      const ok = make("button", pop, "✓", "primary");
      const commit = () => {
        const v = Number(inp.value);
        if (Number.isFinite(v) && v > min) {
          pane.max = v; persist(); renderDashboard(true);
        } else pop.remove();
      };
      ok.onclick = commit;
      inp.onkeydown = e => { if (e.key === "Enter") commit(); if (e.key === "Escape") pop.remove(); };
      inp.focus(); inp.select();
    };
  }

  const read = make("div", body, null, "gauge-read");
  const out = make("output", read, "0.0");
  out.style.color = "var(--accent-hi)";
  make("em", read, "rpm");

  paneWidgets.set(pane.id, {
    kind: "gauge", pane, el, out,
    arc: svg.querySelector(".g-val"),
    needle: svg.querySelector(".g-needle-grp"),
    get: resolveSignalGetter("builtin:rpm")
  });
}

function renderStatPane(pane, container, el) {
  const sigKey = pane.statSignal || "builtin:rpm";
  const body = make("div", container, null, "stat-body");
  const main = make("div", body, null, "stat-main");
  const out = make("output", main, "—");
  const unit = BUILTIN_SIGNALS.find(b => b.key === sigKey)?.unit || "";
  make("em", main, unit);

  const svgNS = "http://www.w3.org/2000/svg";
  const spark = document.createElementNS(svgNS, "svg");
  spark.setAttribute("class", "stat-spark");
  spark.setAttribute("viewBox", "0 0 200 42");
  spark.setAttribute("preserveAspectRatio", "none");
  const poly = document.createElementNS(svgNS, "polyline");
  poly.setAttribute("fill", "none");
  poly.setAttribute("stroke", "#3b82f6");
  poly.setAttribute("stroke-width", "1.8");
  spark.append(poly);
  body.append(spark);

  const foot = make("div", body, null, "stat-foot");
  make("span", foot, signalLabel(sigKey));
  const rangeSpan = make("span", foot, "—");
  paneWidgets.set(pane.id, {
    kind: "stat", pane, el, out, poly, rangeSpan,
    get: resolveSignalGetter(sigKey)
  });
}

function renderPlotPane(pane, container, legBox, el, gridStroke, axisStroke, savedVisGroups) {
  const { groups } = resolvePresetTraces(pane);
  const splitMode = groups.length > 1;
  const wrap = make("div", container, null, splitMode ? "plot-split-wrap" : "plot-body");
  const uplots = [];

  groups.forEach((grp, gIdx) => {
    const plotBox = splitMode ? make("div", wrap, null, "plot-sub") : wrap;
    if (splitMode && grp.title) make("span", plotBox, grp.title, "plot-sub-tag");

    const pal = activePalette(theme);
    const defs = grp.traces.map((tr, i) => ({
      signal: tr.signal,
      label: tr.label,
      get: resolveSignalGetter(tr.signal),
      stroke: tr.color || pal.extra[i % pal.extra.length],
      width: tr.dash ? 1.75 : 1.75,
      dash: tr.dash || undefined,
      removable: !!tr.removable,
      show: true
    }));
    const savedVis = savedVisGroups?.[gIdx];
    if (savedVis && savedVis.length === defs.length) {
      defs.forEach((d, idx) => { d.show = savedVis[idx]; });
    }

    const scales = { x: { time: false }, y: { auto: true } };
    const axisStyle = { stroke: axisStroke, font: "10px Consolas", grid: { stroke: gridStroke, width: 1 }, ticks: { show: false }, gap: 4 };
    const axes = [
      { ...axisStyle, size: 20, values: (_, v) => v.map(x => Number(x).toFixed(1) + "s") },
      { ...axisStyle, scale: "y", size: 44 }
    ];

    const tip = make("div", plotBox, null, "plot-hover-tip");
    tip.hidden = true;
    plotBox.addEventListener("mouseleave", () => { tip.hidden = true; });

    const u = new uPlot({
      width: Math.max(180, plotBox.clientWidth || 320),
      height: Math.max(80, plotBox.clientHeight || 160),
      legend: { show: false },
      cursor: { sync: { key: syncGroup.key }, drag: { x: true, y: false } },
      scales, axes,
      series: [{}, ...defs.map(d => ({ label: d.label, stroke: d.stroke, width: d.width, dash: d.dash, show: d.show !== false }))],
      hooks: {
        setSelect: [self => { if (self.select.width > 4) manualZoomed = true; }],
        setCursor: [self => {
          const idx = self.cursor.idx;
          if (idx == null || !data.length || idx < 0 || idx >= data.length || self.cursor.left < 0) {
            tip.hidden = true;
            return;
          }
          const row = data[idx];
          let html = `<div class="pht-t">t = ${Number(row.t).toFixed(3)} s</div>`;
          let shownAny = false;
          defs.forEach((d, i) => {
            if (!self.series[i + 1]?.show) return;
            const v = d.get(row);
            const vs = Number.isFinite(v) ? (Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(3)) : "—";
            html += `<div class="pht-row"><i class="${d.dash ? "is-dash" : ""}" style="color:${d.stroke}"></i><span>${d.label}</span><b>${vs}</b></div>`;
            shownAny = true;
          });
          if (!shownAny) { tip.hidden = true; return; }
          tip.innerHTML = html;
          tip.hidden = false;
          const overRect = self.over.getBoundingClientRect();
          const boxRect = plotBox.getBoundingClientRect();
          const cx = (overRect.left - boxRect.left) + self.cursor.left;
          const cy = (overRect.top - boxRect.top) + Math.max(4, self.cursor.top);
          const tw = tip.offsetWidth || 120;
          const th = tip.offsetHeight || 48;
          let left = cx + 12;
          if (left + tw > plotBox.clientWidth - 6) left = Math.max(6, cx - tw - 12);
          const top = Math.min(Math.max(6, cy - th / 2), Math.max(6, plotBox.clientHeight - th - 6));
          tip.style.left = left + "px";
          tip.style.top = top + "px";
        }]
      }
    }, colsFor(data, defs), plotBox);
    applyTimeWindow(u, data);

    // 仿 MATLAB 图例点击显隐单条曲线（实线/虚线真实呈现 + 悬浮配色规则说明）
    defs.forEach((d, idx) => {
      const btn = make("button", legBox);
      btn.dataset.tip = `${d.label}（${d.dash ? "虚线 · 给定参考 / 第二套 UVW" : "实线 · 实测跟随 / 第一套 ABC"}）\n单击可隐藏或显示该曲线`;
      const sw = make("i", btn, null, d.dash ? "is-dash" : "");
      sw.style.color = d.stroke;
      btn.append(d.label);
      if (d.show === false) btn.classList.add("off");
      btn.onclick = ev => {
        ev.stopPropagation();
        const vis = !u.series[idx + 1].show;
        u.setSeries(idx + 1, { show: vis });
        btn.classList.toggle("off", !vis);
      };
      if (d.removable) {
        const rm = make("span", btn, "×", "trace-rm");
        rm.onclick = ev => {
          ev.stopPropagation();
          pane.customSignals = (pane.customSignals || []).filter(k => k !== d.signal);
          persist();
          renderDashboard(true);
        };
      }
    });

    uplots.push({ u, defs, box: plotBox });
  });

  paneWidgets.set(pane.id, { kind: "plot", pane, el, uplots });
}

function colsFor(rows, defs) {
  if (!rows.length) return [[0, 1], ...defs.map(() => [null, null])];
  return [rows.map(x => x.t), ...defs.map(d => rows.map(p => d.get(p) ?? null))];
}

function applyTimeWindow(u, rows) {
  if (manualZoomed || !rows.length) return;
  const tMax = rows[rows.length - 1].t;
  if (timeWinMode === "roll") {
    const win = Math.max(0.5, timeWinSec);
    const minX = Math.max(0, tMax - win);
    const maxX = Math.max(minX + win, tMax);
    u.setScale("x", { min: minX, max: maxX });
  } else {
    u.setScale("x", { min: 0, max: Math.max(1, tMax) });
  }
}

function getParamVecByLeaf(leafName) {
  const e = (model?.params || []).find(p => {
    const lf = p.block ? p.block.split("/").pop() : p.name;
    return lf === leafName || p.name === leafName;
  });
  if (!e) return null;
  const v = params[e.id] && params[e.id].length ? params[e.id] : e.default_val;
  return v && v.length ? v : null;
}

function computeRecipeDurationFromVals(speeds, repeats, torques) {
  if (!speeds || !repeats || !torques || speeds.length !== repeats.length || speeds.length !== torques.length) return null;
  const n = speeds.length;
  const stage = getParamVecByLeaf("EXP_STAGE_HOLD_S");
  const motion = getParamVecByLeaf("EXP_MOTION_TABLE");
  const prep = getParamVecByLeaf("EXP_PREP_EVENTS_S");
  const timing = getParamVecByLeaf("EXP_TIMING_S");
  const tPrep = prep && prep.length >= 6 ? prep[5] : 2.0;
  const zeroHold = timing && timing.length >= 2 ? timing[1] : 1.0;
  const gapRep = timing && timing.length >= 3 ? timing[2] : 2.0;
  const gapSpd = timing && timing.length >= 4 ? timing[3] : 3.0;
  let tSmall = 0, tGaps = 0, enabled = 0;
  for (let i = 0; i < n; i++) {
    const rep = repeats[i];
    if (!Number.isFinite(rep) || rep <= 0) continue;
    enabled++;
    tGaps += Math.max(rep - 1, 0) * (zeroHold + gapRep - tPrep);
    const a = motion && motion.length >= 2 * n ? motion[i] : 500;
    const d = motion && motion.length >= 2 * n ? motion[n + i] : 150;
    if (!(a > 0 && d > 0)) return null;
    const motionT = speeds[i] / a + speeds[i] / d;
    const h0 = stage && stage.length >= 3 * n ? stage[i] : 6.0;
    const h1 = stage && stage.length >= 3 * n ? stage[n + i] : 8.0;
    const h2 = stage && stage.length >= 3 * n ? stage[2 * n + i] : 2.0;
    const holdT = torques[i] > 1e-9 ? (h0 + h1 + h2) : h0;
    tSmall += rep * (tPrep + motionT + holdT);
  }
  if (!enabled) return null;
  tGaps += Math.max(enabled - 1, 0) * (zeroHold + gapSpd - tPrep);
  const total = tSmall + tGaps + zeroHold;
  return Number.isFinite(total) && total > 0 && total < 1e8 ? total : null;
}

function computeOnlineRecipeStopTime() {
  const speeds = getParamVecByLeaf("EXP_SPEED_RPM");
  const repeats = getParamVecByLeaf("EXP_REPEAT_COUNT");
  const torques = getParamVecByLeaf("EXP_TORQUE_PCT");
  return computeRecipeDurationFromVals(speeds, repeats, torques);
}

function resolveTotalDuration(point = null) {
  const online = computeOnlineRecipeStopTime();
  if (Number.isFinite(online) && online > 0) return online;
  if (Number.isFinite(point?.stop_t) && point.stop_t > 0 && point.stop_t < 1e8) return point.stop_t;
  if (Number.isFinite(targetStopTime) && targetStopTime > 0 && targetStopTime < 1e8) return targetStopTime;
  if (Number.isFinite(model?.stop_time) && model.stop_time > 0 && model.stop_time < 1e8) return model.stop_time;
  return null;
}

// ========== 左下角状态机实验工况快捷卡片（支持多套加载方案增删改查） ==========
let recipeDirty = false;
let stagedRecipe = null;
const LOAD_PRESETS_KEY = "sgLoadPresets_v1";
const DEFAULT_LOAD_PRESETS = [
  { id: "noload", name: "空载", vals: [0, 0, 0] },
  { id: "3ph", name: "单三相", vals: [0, 0, 0] },
  { id: "dual_3ph", name: "双三相", vals: [0, 75, 103] },
  { id: "ft_5ph", name: "五相容错", vals: [0, 74, 101] }
];
const BUILTIN_PRESET_EN = {
  noload: "No-Load",
  "3ph": "Single 3-Phase",
  dual_3ph: "Dual 3-Phase",
  ft_5ph: "5-Phase FT"
};
function displayPresetName(p) {
  if (!p) return "";
  if (lang === "en" && BUILTIN_PRESET_EN[p.id]) return BUILTIN_PRESET_EN[p.id];
  return p.name;
}

function loadSavedLoadPresets() {
  const raw = safeJsonParse(localStorage.getItem(LOAD_PRESETS_KEY), null);
  if (Array.isArray(raw) && raw.length) {
    const clean = raw.filter(p => p && typeof p.id === "string" && typeof p.name === "string" && Array.isArray(p.vals) && p.vals.length === 3 && p.vals.every(Number.isFinite));
    if (clean.length) {
      const byId = new Map();
      const extras = [];
      for (const p of clean) {
        if (p.id === "noload" || p.name === "空载") {
          byId.set("noload", { id: "noload", name: "空载", vals: [0, 0, 0] });
        } else if (p.id === "3ph" || p.id === "3ph_1nm" || p.name.includes("单三相")) {
          const v = sameVec3(p.vals, [0, 38, 52]) ? [0, 0, 0] : p.vals.slice();
          byId.set("3ph", { id: "3ph", name: "单三相", vals: v });
        } else if (p.id === "dual_3ph" || p.id === "norm_2nm" || p.name === "正常双三相" || p.name === "双三相") {
          byId.set("dual_3ph", { id: "dual_3ph", name: "双三相", vals: p.vals.slice() });
        } else if (p.id === "ft_5ph" || p.id === "ft_2nm" || p.name === "容错五相" || p.name === "五相容错") {
          byId.set("ft_5ph", { id: "ft_5ph", name: "五相容错", vals: p.vals.slice() });
        } else {
          extras.push({ id: p.id, name: p.name, vals: p.vals.slice() });
        }
      }
      const merged = DEFAULT_LOAD_PRESETS.map(d => byId.get(d.id) || { id: d.id, name: d.name, vals: d.vals.slice() });
      merged.push(...extras);
      localStorage.setItem(LOAD_PRESETS_KEY, JSON.stringify(merged));
      return merged;
    }
  }
  return DEFAULT_LOAD_PRESETS.map(p => ({ id: p.id, name: p.name, vals: p.vals.slice() }));
}
let loadPresets = loadSavedLoadPresets();
let selectedLoadPresetId = "noload";
function saveLoadPresetsToStorage() {
  localStorage.setItem(LOAD_PRESETS_KEY, JSON.stringify(loadPresets));
}
function sameVec3(a, b) {
  return a && b && a.length === 3 && b.length === 3 && [0, 1, 2].every(i => Math.abs(Number(a[i]) - Number(b[i])) <= 1e-6);
}
function currentLoadInputs() {
  return [0, 1, 2].map(i => Number($("rcpLoadPct" + i)?.value));
}
function renderLoadPresetSelect(preferId = undefined) {
  const sel = $("rcpLoadPreset");
  if (!sel) return;
  const cur = currentLoadInputs();
  const validCur = cur.every(v => Number.isFinite(v) && v >= 0 && v <= 200);
  if (preferId !== undefined) selectedLoadPresetId = preferId;
  let active = selectedLoadPresetId ? loadPresets.find(p => p.id === selectedLoadPresetId) : null;
  if (!active && validCur) {
    active = loadPresets.find(p => sameVec3(p.vals, cur)) || null;
    if (active) selectedLoadPresetId = active.id;
  }
  sel.replaceChildren();
  if (!active && validCur) {
    sel.add(new Option(`${lang === "en" ? "Custom" : "自定义"} (${cur.join("/")})`, "__custom__"));
  }
  for (const p of loadPresets) {
    const edited = active && active.id === p.id && validCur && !sameVec3(p.vals, cur);
    const label = edited
      ? `${displayPresetName(p)} * (${cur.join("/")})`
      : `${displayPresetName(p)} (${p.vals.join("/")})`;
    sel.add(new Option(label, p.id));
  }
  sel.value = active ? active.id : (sel.options[0]?.value || "");
}

function findParamEntryByLeaf(leafName) {
  return (model?.params || []).find(p => {
    const lf = p.block ? p.block.split("/").pop() : p.name;
    return lf === leafName || p.name === leafName;
  }) || null;
}

function getRecipeMaxSpeed() {
  const v = getParamVecByLeaf("EXP_SPEED_MAX_RPM");
  return v && Number.isFinite(v[0]) && v[0] > 0 ? v[0] : 1000;
}

function setRecipeStatus(text, cls = "") {
  const el = $("rcpStatus");
  if (!el) return;
  el.textContent = text;
  el.className = "rcp-st" + (cls ? " " + cls : "");
}

function refreshRecipeCardVisuals() {
  const slotsWrap = $("rcpSlotsWrap");
  if (!slotsWrap || slotsWrap.hidden) return;
  const lockedUi = running || saving || pending;
  const speeds = [], repeats = [], torques = [];
  for (let i = 0; i < 3; i++) {
    const sEl = $("rcpSpd" + i), rEl = $("rcpRep" + i), pEl = $("rcpLoadPct" + i);
    const row = $("rcpRow" + i);
    const s = Number(sEl.value), r = Number(rEl.value), p = Number(pEl.value);
    speeds.push(s); repeats.push(r); torques.push(p);
    row.classList.toggle("is-skip", !(r > 0));
    sEl.disabled = lockedUi;
    rEl.disabled = lockedUi;
    pEl.disabled = lockedUi;
    pEl.classList.toggle("has-load", Number.isFinite(p) && p > 1e-9);
  }
  const sel = $("rcpLoadPreset");
  if (sel) sel.disabled = lockedUi;
  if ($("btnLoadPresetSave")) $("btnLoadPresetSave").disabled = lockedUi;
  if ($("btnLoadPresetAdd")) $("btnLoadPresetAdd").disabled = lockedUi;
  if ($("btnLoadPresetDel")) $("btnLoadPresetDel").disabled = lockedUi || !sel || sel.value === "__custom__";

  const dur = computeRecipeDurationFromVals(speeds, repeats, torques);
  if (!running) {
    show("hudTotal", dur ? `/ ${dur.toFixed(1)} s` : "/ — s");
  }
  $("btnApplyRecipe").disabled = lockedUi;
  $("btnSaveRecipeInit").disabled = lockedUi || !path;
  if (running || saving) {
    setRecipeStatus(lang === "en" ? "🔒 Locked while running" : "🔒 运行中已锁定");
  }
}

function syncRecipeCardFromModel() {
  const slotsWrap = $("rcpSlotsWrap");
  if (!slotsWrap) return;
  const pSpd = findParamEntryByLeaf("EXP_SPEED_RPM");
  const pRep = findParamEntryByLeaf("EXP_REPEAT_COUNT");
  const pTrq = findParamEntryByLeaf("EXP_TORQUE_PCT");
  const ok = !!(pSpd && pRep && pTrq && pSpd.rows * pSpd.cols === 3 && pRep.rows * pRep.cols === 3 && pTrq.rows * pTrq.cols === 3);
  slotsWrap.hidden = !ok;
  if (!ok) {
    updateHud(data.length ? data.at(-1) : null);
    return;
  }
  const speeds = getParamVecByLeaf("EXP_SPEED_RPM") || [200, 500, 1000];
  const repeats = getParamVecByLeaf("EXP_REPEAT_COUNT") || [1, 1, 0];
  const torques = getParamVecByLeaf("EXP_TORQUE_PCT") || [0, 0, 0];
  const maxRpm = getRecipeMaxSpeed();
  for (let i = 0; i < 3; i++) {
    $("rcpSpd" + i).max = String(maxRpm);
    $("rcpSpd" + i).value = String(speeds[i] ?? 0);
    $("rcpRep" + i).value = String(repeats[i] ?? 0);
    $("rcpLoadPct" + i).value = String(torques[i] ?? 0);
  }
  const matched = loadPresets.find(p => sameVec3(p.vals, torques));
  renderLoadPresetSelect(matched ? matched.id : null);
  recipeDirty = false;
  if (stagedRecipe) {
    setRecipeStatus(lang === "en" ? "Staged (auto on load)" : "已暂存(加载生效)", "dirty");
  } else if (loaded && syncedIds.has(pSpd.id)) {
    setRecipeStatus(lang === "en" ? "Synced to target" : "已同步目标机", "ok");
  } else {
    setRecipeStatus(lang === "en" ? "Model defaults" : "默认初值");
  }
  refreshRecipeCardVisuals();
}

function readRecipeCardValues() {
  const maxRpm = getRecipeMaxSpeed();
  const speeds = [], repeats = [], torques = [];
  for (let i = 0; i < 3; i++) {
    const s = Number($("rcpSpd" + i).value);
    const r = Number($("rcpRep" + i).value);
    const p = Number($("rcpLoadPct" + i).value);
    if (!Number.isFinite(s) || s < 0 || s > maxRpm) throw Error(`第 ${i + 1} 档转速需在 0～${maxRpm} rpm 之间`);
    if (!Number.isFinite(r) || r < 0 || !Number.isInteger(r)) throw Error(`第 ${i + 1} 档运行次数需为非负整数`);
    if (r > 0 && s <= 0) throw Error(`第 ${i + 1} 档次数 > 0 时，目标转速必须 > 0 rpm`);
    if (!Number.isFinite(p) || p < 0 || p > 200) throw Error(`第 ${i + 1} 档加载百分比需在 0～200 之间`);
    speeds.push(s); repeats.push(r); torques.push(p);
  }
  if (!repeats.some(r => r > 0)) throw Error("至少需要保留一档运行次数 ≥ 1");
  return { speeds, repeats, torques };
}

function formatRecipeSummary() {
  const speeds = getParamVecByLeaf("EXP_SPEED_RPM");
  const repeats = getParamVecByLeaf("EXP_REPEAT_COUNT");
  const torques = getParamVecByLeaf("EXP_TORQUE_PCT");
  if (!speeds || !repeats || !torques) return "";
  const segs = [];
  for (let i = 0; i < speeds.length; i++) {
    if (!(repeats[i] > 0)) continue;
    const ld = torques[i] > 1e-9 ? `加载 ${torques[i]}%` : "空载";
    segs.push(`${speeds[i]} rpm×${repeats[i]} (${ld})`);
  }
  const dur = computeRecipeDurationFromVals(speeds, repeats, torques);
  return segs.length ? `${segs.join(" → ")}${dur ? ` · 预计 ${dur.toFixed(1)} s` : ""}` : "";
}

async function applyRecipeValues({ speeds, repeats, torques }, silent = false) {
  if (running || saving) throw Error("防呆拦截：运行中严禁修改实验工况，请先安全停机");
  const pSpd = findParamEntryByLeaf("EXP_SPEED_RPM");
  const pRep = findParamEntryByLeaf("EXP_REPEAT_COUNT");
  const pTrq = findParamEntryByLeaf("EXP_TORQUE_PCT");
  if (!pSpd || !pRep || !pTrq) throw Error("当前模型不含状态机实验工况参数");
  const dur = computeRecipeDurationFromVals(speeds, repeats, torques);
  if (loaded) {
    await writeParam(pSpd.id, speeds);
    await writeParam(pRep.id, repeats);
    await writeParam(pTrq.id, torques);
    if (Number.isFinite(dur) && dur > 0) {
      const r = await request("set_stop_time", { stop_time: dur });
      if (Number.isFinite(r?.stop_time) && r.stop_time > 0) targetStopTime = r.stop_time;
    }
    stagedRecipe = null;
    recipeDirty = false;
    setRecipeStatus(lang === "en" ? "Applied ✓" : "已应用 ✓", "ok");
    renderTable();
    updateHud(data.length ? data.at(-1) : null);
    if (!silent) log(`实验工况已免编译应用：${formatRecipeSummary()}`);
  } else {
    params[pSpd.id] = speeds.slice();
    params[pRep.id] = repeats.slice();
    params[pTrq.id] = torques.slice();
    stagedRecipe = { speeds: speeds.slice(), repeats: repeats.slice(), torques: torques.slice() };
    recipeDirty = false;
    setRecipeStatus(lang === "en" ? "Staged (auto on load)" : "已暂存(加载生效)", "dirty");
    renderTable();
    updateHud(data.length ? data.at(-1) : null);
    if (!silent) log(`实验工况已暂存（加载目标机后自动下发）：${formatRecipeSummary()}`);
  }
  refreshRecipeCardVisuals();
}

async function flushStagedRecipeIfAny() {
  if (!loaded || !stagedRecipe) return;
  const pendingRcp = stagedRecipe;
  await applyRecipeValues(pendingRcp, true);
  log(`已自动应用暂存的实验工况：${formatRecipeSummary()}`);
}

function openNewLoadPresetDialog() {
  const vals = currentLoadInputs();
  if (!vals.every(v => Number.isFinite(v) && v >= 0 && v <= 200)) throw Error("三档加载百分比需为 0～200 之间的有效数字");
  show("loadPresetPreview", lang === "en"
    ? `Save current 3-slot load values [${vals.join(", ")}]% as a named preset.`
    : `将当前三档加载百分比 [${vals.join(", ")}]% 保存为一套命名方案。`);
  $("loadPresetName").value = "";
  $("loadPresetDialog").showModal();
  $("loadPresetName").focus();
}

function initRecipeCardBindings() {
  const markDirty = (syncPreset = false) => {
    recipeDirty = true;
    setRecipeStatus(lang === "en" ? "Pending *" : "未应用 *", "dirty");
    if (syncPreset) renderLoadPresetSelect();
    refreshRecipeCardVisuals();
  };
  for (let i = 0; i < 3; i++) {
    $("rcpSpd" + i).oninput = () => markDirty(false);
    $("rcpRep" + i).oninput = () => markDirty(false);
    $("rcpLoadPct" + i).oninput = () => markDirty(true);
    for (const el of [$("rcpSpd" + i), $("rcpRep" + i), $("rcpLoadPct" + i)]) {
      el.onkeydown = ev => {
        if (ev.key === "Enter") $("btnApplyRecipe").click();
      };
    }
  }
  $("rcpLoadPreset").onchange = () => {
    const id = $("rcpLoadPreset").value;
    if (id === "__custom__") { selectedLoadPresetId = null; return; }
    const hit = loadPresets.find(p => p.id === id);
    if (!hit) return;
    selectedLoadPresetId = hit.id;
    for (let i = 0; i < 3; i++) $("rcpLoadPct" + i).value = String(hit.vals[i]);
    markDirty(false);
    renderLoadPresetSelect(hit.id);
    refreshRecipeCardVisuals();
  };
  on("btnLoadPresetSave", () => {
    const vals = currentLoadInputs();
    if (!vals.every(v => Number.isFinite(v) && v >= 0 && v <= 200)) throw Error("三档加载百分比需为 0～200 之间的有效数字");
    const curId = $("rcpLoadPreset").value !== "__custom__" ? $("rcpLoadPreset").value : selectedLoadPresetId;
    const hit = loadPresets.find(p => p.id === curId);
    if (!hit) { openNewLoadPresetDialog(); return; }
    hit.vals = vals.slice();
    saveLoadPresetsToStorage();
    renderLoadPresetSelect(hit.id);
    refreshRecipeCardVisuals();
    log(`已更新加载方案「${displayPresetName(hit)}」→ [${vals.join(", ")}]%`);
  });
  on("btnLoadPresetAdd", () => openNewLoadPresetDialog());
  on("saveLoadPresetOk", () => {
    const name = $("loadPresetName").value.trim();
    if (!name) return;
    const vals = currentLoadInputs();
    if (!vals.every(v => Number.isFinite(v) && v >= 0 && v <= 200)) throw Error("三档加载百分比需为 0～200 之间的有效数字");
    const existing = loadPresets.find(p => p.name === name);
    let targetId;
    if (existing) {
      existing.vals = vals.slice();
      targetId = existing.id;
    } else {
      targetId = "u_" + Date.now();
      loadPresets.push({ id: targetId, name, vals: vals.slice() });
    }
    saveLoadPresetsToStorage();
    $("loadPresetDialog").close();
    renderLoadPresetSelect(targetId);
    refreshRecipeCardVisuals();
    log(`已保存加载方案「${name}」[${vals.join(", ")}]%`);
  });
  $("loadPresetName").onkeydown = ev => { if (ev.key === "Enter") $("saveLoadPresetOk").click(); };
  on("btnLoadPresetDel", async () => {
    const curId = $("rcpLoadPreset").value;
    const idx = loadPresets.findIndex(p => p.id === curId);
    if (idx < 0) return;
    const name = loadPresets[idx].name;
    if (!await confirmAction("删除加载方案", `确认删除加载方案「${name} (${loadPresets[idx].vals.join("/")})」？`, "删除")) return;
    loadPresets.splice(idx, 1);
    if (!loadPresets.length) loadPresets.push({ id: "noload", name: "空载", vals: [0, 0, 0] });
    saveLoadPresetsToStorage();
    renderLoadPresetSelect(loadPresets[0].id);
    refreshRecipeCardVisuals();
    log(`已删除加载方案「${name}」`);
  });
  on("btnApplyRecipe", () => work(async () => {
    const vals = readRecipeCardValues();
    await applyRecipeValues(vals, false);
  }));
  on("btnSaveRecipeInit", () => work(async () => {
    if (!path) throw Error("请先打开模型");
    const { speeds, repeats, torques } = readRecipeCardValues();
    let updated = await invoke("update_init_var", { path, varName: "EXP_SPEED_RPM", newExpr: `[${speeds.join(" ")}]` });
    updated = await invoke("update_init_var", { path, varName: "EXP_REPEAT_COUNT", newExpr: `[${repeats.join(" ")}]` });
    updated = await invoke("update_init_var", { path, varName: "EXP_TORQUE_PCT", newExpr: `[${torques.join(" ")}]` });
    model.init = updated.init;
    model.stop_time = updated.stop_time;
    for (const [leaf, vec] of [["EXP_SPEED_RPM", speeds], ["EXP_REPEAT_COUNT", repeats], ["EXP_TORQUE_PCT", torques]]) {
      const e = findParamEntryByLeaf(leaf);
      if (e) e.default_val = vec.slice();
    }
    if (loaded) await applyRecipeValues({ speeds, repeats, torques }, true);
    else {
      const pSpd = findParamEntryByLeaf("EXP_SPEED_RPM");
      const pRep = findParamEntryByLeaf("EXP_REPEAT_COUNT");
      const pTrq = findParamEntryByLeaf("EXP_TORQUE_PCT");
      if (pSpd && pRep && pTrq) {
        params[pSpd.id] = speeds.slice();
        params[pRep.id] = repeats.slice();
        params[pTrq.id] = torques.slice();
      }
      recipeDirty = false;
      setRecipeStatus(lang === "en" ? "Saved to init.m" : "已存默认", "ok");
    }
    renderTable();
    refreshRecipeCardVisuals();
    log(`实验工况已存为 init.m 默认值：${formatRecipeSummary()}`);
  }));
}

function updateHud(point) {
  const rpm = point?.rpm;
  show("hudRpm", Number.isFinite(rpm) ? rpm.toFixed(1) : "—");
  const safeTag = $("hudSafeTag");
  if (Number.isFinite(rpm)) {
    const isSafe = Math.abs(rpm) <= 100;
    safeTag.textContent = isSafe ? "≤100 安全" : ">100 禁急停";
    safeTag.className = "safe-tag " + (isSafe ? "safe" : "unsafe");
  } else {
    safeTag.textContent = "—";
    safeTag.className = "safe-tag";
  }
  show("hudTorque", point?.meter_valid && Number.isFinite(point.torque) ? point.torque.toFixed(2) : "—");

  const elapsed = Number.isFinite(point?.exec_t) ? point.exec_t : (Number.isFinite(point?.t) ? point.t : 0);
  const total = resolveTotalDuration(point);
  const wrap = $("hudProgWrap"), fill = $("hudProgFill");
  show("hudTime", elapsed.toFixed(1));
  if (Number.isFinite(total) && total > 0) {
    const pct = Math.max(0, Math.min(100, (elapsed / total) * 100));
    show("hudTotal", `/ ${total.toFixed(1)} s`);
    show("hudPct", `(${Math.round(pct)}%)`);
    if (fill) fill.style.width = `${pct.toFixed(1)}%`;
    if (wrap) {
      wrap.classList.toggle("is-free", false);
      wrap.classList.toggle("is-armed", armedStop && running);
      wrap.classList.toggle("is-done", !running && elapsed > 0 && currentPhase !== "Idle");
    }
  } else {
    show("hudTotal", "/ ∞ s");
    show("hudPct", "");
    if (fill) fill.style.width = running ? "35%" : "0%";
    if (wrap) {
      wrap.classList.toggle("is-free", running);
      wrap.classList.toggle("is-armed", armedStop && running);
      wrap.classList.toggle("is-done", !running && elapsed > 0 && currentPhase !== "Idle");
    }
  }
}

function updateAllLive(point) {
  updateHud(point);
  const rows = data;
  for (const w of paneWidgets.values()) {
    if (w.kind === "gauge") {
      const val = point ? w.get(point) : NaN;
      w.out.textContent = Number.isFinite(val) ? val.toFixed(1) : "—";
      const min = Number.isFinite(w.pane.min) ? w.pane.min : 0;
      const max = Number.isFinite(w.pane.max) && w.pane.max > min ? w.pane.max : 1200;
      const raw = min >= 0 ? Math.abs(val) : val;
      const clamped = Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : min;
      const frac = Math.max(0, Math.min(1, (clamped - min) / (max - min)));
      w.needle.setAttribute("transform", `rotate(${(-120 + frac * 240).toFixed(1)} 90 88)`);
      w.arc.setAttribute("stroke-dashoffset", String((260 * (1 - frac)).toFixed(1)));
    } else if (w.kind === "stat") {
      const val = point ? w.get(point) : NaN;
      w.out.textContent = Number.isFinite(val) ? val.toFixed(2) : "—";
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
          w.poly.setAttribute("points", pts.map((y, idx) => `${(idx * 200 / (pts.length - 1)).toFixed(1)},${(38 - ((y - mn) / span) * 34).toFixed(1)}`).join(" "));
          w.rangeSpan.textContent = `${mn.toFixed(1)} ~ ${mx.toFixed(1)}`;
        }
      }
    }
  }
}

function resizeAllCharts() {
  for (const w of paneWidgets.values()) {
    if (w.uplots) {
      for (const up of w.uplots) {
        const cw = up.box.clientWidth, ch = up.box.clientHeight;
        if (cw > 60 && ch > 40) up.u.setSize({ width: cw, height: ch });
      }
    }
  }
}
new ResizeObserver(resizeAllCharts).observe($("cardCanvas"));

function refreshPlotsNow() {
  for (const w of paneWidgets.values()) {
    if (w.uplots) {
      for (const up of w.uplots) {
        up.u.setData(colsFor(data, up.defs), false);
        applyTimeWindow(up.u, data);
      }
    }
  }
}

function resetZoom() {
  manualZoomed = false;
  refreshPlotsNow();
}
on("fit", resetZoom);

// ========== 监控分屏 & 自定义时间窗控件 ==========
document.querySelectorAll("#layoutBar button").forEach(btn => {
  btn.onclick = () => {
    layoutMode = localStorage.sgLayout = btn.dataset.layout;
    maximizedPaneId = null;
    renderDashboard(true);
  };
});
function syncTimeWinUi() {
  $("btnWinRoll").classList.toggle("active", timeWinMode === "roll");
  $("btnWinFull").classList.toggle("active", timeWinMode === "full");
  $("timeWinSec").disabled = timeWinMode !== "roll";
  $("timeWinSec").value = String(timeWinSec);
}
on("btnWinRoll", () => {
  timeWinMode = localStorage.sgTimeWinMode = "roll";
  manualZoomed = false;
  syncTimeWinUi();
  refreshPlotsNow();
});
on("btnWinFull", () => {
  timeWinMode = localStorage.sgTimeWinMode = "full";
  manualZoomed = false;
  syncTimeWinUi();
  refreshPlotsNow();
});
$("timeWinSec").onchange = () => {
  const v = Number($("timeWinSec").value);
  if (Number.isFinite(v) && v >= 0.5 && v <= 3600) {
    timeWinSec = v;
    localStorage.sgTimeWinSec = String(v);
    manualZoomed = false;
    refreshPlotsNow();
  } else {
    $("timeWinSec").value = String(timeWinSec);
  }
};

// ========== 3 路独立停机存盘勾（默认全不选，仅本次会话保持） ==========
function syncSaveChecks() {
  $("chkSaveSg").checked = saveSg;
  $("chkSaveDyn").checked = saveDyn;
  $("chkSaveScope").checked = saveScope;
}
$("chkSaveSg").onchange = () => { saveSg = $("chkSaveSg").checked; };
$("chkSaveDyn").onchange = () => { saveDyn = $("chkSaveDyn").checked; };
$("chkSaveScope").onchange = () => { saveScope = $("chkSaveScope").checked; sync(); };

// ========== 侧栏/抽屉折叠与分割条 ==========
on("btnToggleSidebar", () => { $("leftPane").classList.toggle("collapsed"); requestAnimationFrame(resizeAllCharts); });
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

// ========== 参数防呆分类与底部抽屉 ==========
function isRecipeParam(e) {
  const list = model?.host_lists?.recipe || [];
  const leaf = e.block ? e.block.split("/").pop() : e.name;
  if (list.includes(e.name) || list.includes(leaf)) return true;
  if (/^EXP_|^cfg_(speed|repeat|stage|torque|motion|prep|timing|zero|batch)/i.test(leaf) || /^EXP_/i.test(e.name)) return true;
  if (e.block.includes("STATE_MACHINE/")) return true;
  return false;
}
function isGainParam(e) {
  if (isRecipeParam(e)) return false;
  const list = model?.host_lists?.gains || [];
  const leaf = e.block ? e.block.split("/").pop() : e.name;
  if (list.includes(leaf) || list.includes(e.name)) return true;
  if ((/pi_speed$/i.test(e.block) && ["P", "I"].includes(e.name))
    || /ctrl_param/i.test(leaf)
    || /^(kp_spd|ki_spd|motion_ff_enable|kp_id|ki_id|kp_iq|ki_iq|kd_mpcc|kq_mpcc|kff_mpcc|umax_ratio|ki_d|ki_q|ui_ratio)$/i.test(leaf)) {
    return true;
  }
  const b = (e.block || "").toLowerCase();
  const lf = (leaf || "").toLowerCase();
  const nm = (e.name || "").toLowerCase();
  if (e.rows * e.cols === 1
    && (b.startsWith("control/speed_loop/") || b.startsWith("control/current_loop/"))
    && !b.includes("/id_ref") && !b.includes("/iq_ref") && !b.includes("/ref_match")
    && !/^(vdc|rs|ld|lq|psif|p|ts_i|ts_spd|i_max|n_wrong_dir_trip_rpm|id_set|g_iq_ref|spd_u_lim)$/.test(lf)
    && ["value", "gain", "p", "i", "d"].includes(nm)) {
    return true;
  }
  return false;
}
function buildInitEntries() {
  const rows = model?.init || [];
  const explicit = model?.host_lists?.build || [];
  if (explicit.length) {
    return rows.filter(([k]) => explicit.includes(k));
  }
  const rx = /^(Ts_i|Ts_spd|Vdc|Rs|Ld|Lq|psif|p|G_IQ_REF|SPD_U_LIM|ID_SET|I_MAX|N_WRONG_DIR_TRIP_RPM|T_CAL|V_to_I_scale|FF_)/;
  const filtered = rows.filter(([k]) => rx.test(k));
  return filtered.length ? filtered : rows;
}

async function readParams(ids) {
  if (!ids.length) return;
  if (!loaded) throw Error("请先连接真机并加载应用");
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
  if (!loaded) throw Error("请先连接真机并加载应用");
  if (pending || saving) throw Error("当前忙碌，禁止下发参数");
  const e = model.params[id - 1];
  if (running && !isGainParam(e)) throw Error("防呆拦截：运行中仅允许修改控制器增益，严禁修改转速配方、测速或保护参数");
  if (running && runGainLocked) throw Error("防呆拦截：运行中调参已锁定，如需微调请先点击「运行已锁」解锁");
  const seq = loadSeq;
  const expected = e.rows * e.cols;
  if (value.length !== expected || !value.every(Number.isFinite)) throw Error(`${e.name} 需要 ${expected} 个有效数字`);
  if (!syncedIds.has(id)) await readParams([id]);
  if (seq !== loadSeq) return;
  const r = await request("set_param", {
    index: id, value, block: e.block || "", name: e.name || "",
    allow_running_gain: running && !runGainLocked && isGainParam(e)
  });
  if (seq !== loadSeq) return;
  if (!r.verified) throw Error("参数写入后回读不一致");
  params[id] = [r.value].flat();
  syncedIds.add(id);
  const leaf = e.block ? e.block.split("/").pop() : e.name;
  if (["EXP_SPEED_RPM", "EXP_REPEAT_COUNT", "EXP_TORQUE_PCT"].includes(leaf) || ["EXP_SPEED_RPM", "EXP_REPEAT_COUNT", "EXP_TORQUE_PCT"].includes(e.name)) {
    syncRecipeCardFromModel();
  }
  updateHud(data.length ? data.at(-1) : null);
  log(`${e.block || "Workspace"} / ${e.name} → [${params[id].join(", ")}]`);
}

function fmtCompact(arr) {
  if (!arr || !arr.length) return "—";
  if (arr.length <= 4) return arr.map(v => Number(v.toPrecision(6))).join(", ");
  return `[${arr.slice(0, 3).map(v => Number(v.toPrecision(5))).join(", ")} … (${arr.length})]`;
}

function renderBuildCfgTable() {
  const tbody = $("buildCfgBody");
  tbody.replaceChildren();
  const rows = buildInitEntries();
  show("buildCfgCount", rows.length);
  const q = $("paramSearch").value.trim();
  const disabled = running || saving || !path;
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    if (!fuzzy(`${k} ${v}`, q)) continue;
    const tr = make("tr", frag);
    tr.dataset.tip = tipForInitVar(k);
    make("td", tr, k, "td-name");
    make("td", tr, v, "td-def");
    const tdEdit = make("td", tr);
    const wrap = make("div", tdEdit, null, "val-inline");
    const inp = make("input", wrap);
    inp.value = v;
    inp.disabled = disabled;
    const tdAct = make("td", tr);
    const btn = make("button", tdAct, t("btn.saveInit"), "btn-write warn");
    btn.disabled = disabled;

    const doSaveInit = safe(async () => {
      if (running || saving) throw Error("运行中严禁修改底层编译配置");
      const nextVal = inp.value.trim();
      if (!nextVal || nextVal === v) return;
      const updated = await invoke("update_init_var", { path, name: k, value: nextVal });
      selectModel(updated, true);
      log(`已写入 init.m：${k} = ${nextVal}（需重新编译并加载后生效）`);
      const goBuild = await confirmAction(
        lang === "en" ? "Rebuild Required (init.m Updated)" : "已写入 init.m（需重新编译并加载）",
        lang === "en"
          ? `${k} = ${nextVal} saved to init.m.\nCompile-time settings require Build & Load to take effect on TargetPC1.\nRun Build & Load now?`
          : `变量 ${k} 已更新为 ${nextVal} 并写回 init.m。\n底层编译期参数必须重新「编译并加载」后才会在 Speedgoat 真机生效。\n\n是否立即执行编译并加载？`,
        lang === "en" ? "Build & Load Now" : "立即编译并加载"
      );
      if (goBuild) {
        if (!connected) {
          log("当前未连接目标机：请先在左上角连接 Speedgoat 目标机，再点击顶栏「编译并加载」", true);
        } else {
          await work(() => doBuild(true, true));
        }
      }
    });
    inp.onkeydown = ev => { if (ev.key === "Enter") doSaveInit(); };
    btn.onclick = doSaveInit;
  }
  if (!frag.childNodes.length) {
    const tr = make("tr", frag);
    make("td", tr, t("st.noInit"), "td-path").colSpan = 4;
  }
  tbody.append(frag);
  refreshRecipeCardVisuals();
}

function renderPresets() {
  const box = $("presets"); box.replaceChildren();
  if (!view?.presets?.length) return;
  view.presets.forEach((p, idx) => {
    const chip = make("span", box, null, "preset-chip");
    const applyBtn = make("button", chip, p.name);
    applyBtn.disabled = running || saving || !loaded;
    applyBtn.onclick = safe(() => work(async () => {
      if (!p.rows.length) return;
      if (p.rows.some(r => r.name !== model.params[r.id - 1]?.name || r.block !== model.params[r.id - 1]?.block)) throw Error("预设与当前模型不匹配");
      if (!await confirmAction(`应用预设「${p.name}」`, p.rows.map(r => `${r.name} → [${r.value.join(", ")}]`).join("\n"))) return;
      await readParams(p.rows.map(r => r.id));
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
  $("tabGains").classList.toggle("active", tableTab === "gains");
  $("tabRecipeOnline").classList.toggle("active", tableTab === "recipeOnline");
  $("tabBuildCfg").classList.toggle("active", tableTab === "buildCfg");
  $("tabAll").classList.toggle("active", tableTab === "all");
  $("tabLog").classList.toggle("active", tableTab === "log");

  const gainIds = (model.params || []).filter(e => !isRecipeParam(e) && (isGainParam(e) || view?.pins?.includes(e.id)));
  const recipeIds = (model.params || []).filter(e => isRecipeParam(e));
  show("gainCount", gainIds.length);
  show("recipeOnlineCount", recipeIds.length);
  show("buildCfgCount", buildInitEntries().length);
  show("paramCount", model.params.length);

  // 运行防误触锁按钮与横幅
  const lockBtn = $("btnRunGainLock");
  lockBtn.hidden = !running || (tableTab !== "gains" && tableTab !== "all");
  lockBtn.textContent = runGainLocked ? "🔒 运行已锁" : "🔓 已解锁增益";
  lockBtn.className = "xs-btn lock-btn " + (runGainLocked ? "locked" : "unlocked");

  const banner = $("lockBanner");
  if ((running || saving) && tableTab === "recipeOnline") {
    banner.hidden = false;
    banner.textContent = "🔒 运行中严禁修改目标转速与实验工况配方（如 1000→200 rpm），请先点击「安全停机」待停稳后再改。";
  } else if ((running || saving) && tableTab === "buildCfg") {
    banner.hidden = false;
    banner.textContent = "🔒 运行中严禁修改 init.m 底层编译配置，请先安全停机。";
  } else {
    banner.hidden = true;
  }

  $("paramTable").hidden = tableTab === "buildCfg" || tableTab === "log";
  $("buildCfgTable").hidden = tableTab !== "buildCfg";
  $("sysLogBody").hidden = tableTab !== "log";
  if (tableTab === "log") { renderSysLog(); return; }
  if (tableTab === "buildCfg") { renderBuildCfgTable(); return; }

  const tbody = $("paramBody"); tbody.replaceChildren();
  const q = $("paramSearch").value.trim();
  const frag = document.createDocumentFragment();
  let count = 0;

  const sourceList = tableTab === "gains" ? gainIds : tableTab === "recipeOnline" ? recipeIds : model.params;

  for (const e of sourceList) {
    if (tableTab === "all" && selectedPrefix && !q) {
      if (selectedPrefix === "__workspace__") { if (e.block) continue; }
      else if (!e.block.startsWith(selectedPrefix + "/") && e.block !== selectedPrefix) continue;
    }
    if (!fuzzy(`${e.id} ${e.block} ${e.name} ${e.kind} ${e.symbol}`, q)) continue;
    if (++count > 200 && !q) break;

    const isGain = isGainParam(e);
    const lockedByRun = running && (!isGain || runGainLocked);
    const canWrite = loaded && !saving && !pending && !lockedByRun;

    const tr = make("tr", frag);
    tr.dataset.pid = String(e.id);
    tr.dataset.tip = tipForParam(e);
    const tdStar = make("td", tr, null, "col-star");
    const pin = view?.pins?.includes(e.id);
    const star = make("button", tdStar, pin ? "★" : "☆", "star" + (pin ? " pinned" : ""));
    star.onclick = () => {
      view.pins = pin ? view.pins.filter(i => i !== e.id) : [...view.pins, e.id];
      persist(); renderTable();
    };
    make("td", tr, e.block || "Workspace (init.m)", "td-path");
    make("td", tr, e.name, "td-name");
    make("td", tr, `${e.rows}×${e.cols}`, "td-dim");
    make("td", tr, fmtCompact(e.default_val), "td-def").title = e.default_val?.join(", ") || "";

    const tdVal = make("td", tr);
    const wrap = make("div", tdVal, null, "val-inline");
    const total = e.rows * e.cols;
    const curVals = params[e.id] || [];
    let getVals;
    const tdAct = make("td", tr);
    const stText = lockedByRun ? t("st.runLocked") : syncedIds.has(e.id) ? t("st.synced") : (loaded ? t("st.ready") : t("st.locked"));
    const stCls = lockedByRun ? "st-lock" : syncedIds.has(e.id) ? "st-ok" : "st-idle";
    const stSpan = make("span", tdAct, stText, stCls);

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
        inp.onkeydown = ev => { if (ev.key === "Enter") doCommit(); };
        cells.push(inp);
      }
      getVals = () => cells.map(c => { const v = c.value.trim(); return v === "" ? NaN : Number(v); });
    } else {
      const inp = make("input", wrap);
      inp.value = curVals.join(" ");
      inp.placeholder = total === 1 ? "数值" : "空格分隔";
      inp.disabled = !canWrite;
      inp.onkeydown = ev => { if (ev.key === "Enter") doCommit(); };
      getVals = () => inp.value.trim().split(/[\s,，;]+/).filter(Boolean).map(Number);
    }
    const wBtn = make("button", wrap, t("btn.write"), "btn-write");
    wBtn.disabled = !canWrite;
    wBtn.onclick = doCommit;
  }
  if (!frag.childNodes.length) {
    const tr = make("tr", frag);
    make("td", tr, t("st.noParam"), "td-path").colSpan = 7;
  }
  tbody.append(frag);
  refreshRecipeCardVisuals();
}

on("tabGains", () => { tableTab = "gains"; renderTable(); });
on("tabRecipeOnline", () => { tableTab = "recipeOnline"; renderTable(); });
on("tabBuildCfg", () => { tableTab = "buildCfg"; renderTable(); });
on("tabAll", () => { tableTab = "all"; renderTable(); });
on("tabLog", () => { tableTab = "log"; renderTable(); });
on("btnRunGainLock", () => {
  runGainLocked = !runGainLocked;
  renderTable();
  log(runGainLocked ? "已重新锁定运行中调参" : "已解锁运行中控制器增益微调（转速工况配方仍保持死锁）");
});
$("paramSearch").oninput = renderTable;
on("readPinned", () => work(async () => {
  const ids = (model.params || []).filter(e => isGainParam(e) || isRecipeParam(e) || view.pins.includes(e.id)).map(e => e.id);
  await readParams(ids);
  renderTable();
  log(`已从目标机回读 ${ids.length} 项在线参数`);
}));
on("snapshot", async () => {
  const ids = (model.params || []).filter(e => !isRecipeParam(e) && (isGainParam(e) || view.pins.includes(e.id))).map(e => e.id);
  if (!ids.length) throw Error("暂无可保存的控制器调参项");
  $("presetName").value = ""; $("presetDialog").showModal(); $("presetName").focus();
});
on("savePresetOk", () => {
  const name = $("presetName").value.trim();
  if (!name) return;
  const ids = (model.params || []).filter(e => !isRecipeParam(e) && (isGainParam(e) || view.pins.includes(e.id))).map(e => e.id);
  const rows = ids.filter(id => params[id]?.length).map(id => {
    const e = model.params[id - 1];
    return { id, block: e.block, name: e.name, value: params[id].slice() };
  });
  if (!rows.length) throw Error("当前参数暂无有效值");
  view.presets.push({ name, rows });
  persist(); renderPresets(); $("presetDialog").close();
  log(`已保存参数预设「${name}」（${rows.length} 项）`);
});
on("reset", () => work(async () => {
  if (running) throw Error("运行中禁止一键恢复初值，请先安全停机");
  const ids = (model.params || []).filter(e => !isRecipeParam(e) && (isGainParam(e) || view.pins.includes(e.id))).map(e => e.id);
  for (const id of ids) {
    if (initial[id]?.length) {
      if (loaded) await writeParam(id, initial[id]);
      else params[id] = initial[id].slice();
    }
  }
  renderTable(); log("已恢复控制器参数初值");
}));

// ========== 左侧变量浏览器 + 仅 CONTROL 筛选 + 拖拽信号到画面 ==========
function hasControlLayer() {
  return (model?.params || []).some(p => p.block.startsWith("CONTROL/"))
    || (model?.signals || []).some(s => s.block.startsWith("CONTROL/"));
}
function buildSubsystemTree() {
  const root = { name: t("st.allSubsystems"), prefix: "", count: 0, children: new Map() };
  const filterCtrl = controlOnlyFilter && hasControlLayer();
  let wsCount = 0;
  for (const p of model.params) {
    if (filterCtrl && p.block && !p.block.startsWith("CONTROL/")) continue;
    root.count++;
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
  const hasCtrl = hasControlLayer();
  $("btnLayerFilter").hidden = !hasCtrl;
  $("btnLayerFilter").classList.toggle("active", controlOnlyFilter);
  $("btnLayerFilter").textContent = controlOnlyFilter ? "仅 CONTROL" : "全部层级";

  const body = $("treeBody"); body.replaceChildren();
  const q = $("treeSearch").value.trim();

  if (expTab === "signals") {
    const frag = document.createDocumentFragment();
    let shown = 0;
    const sorted = [...(model.signals || [])].sort((a, b) => Number(b.test_point) - Number(a.test_point));
    for (const s of sorted) {
      if (hasCtrl && controlOnlyFilter && !q && !s.block.startsWith("CONTROL/")) continue;
      if (!fuzzy(`${s.id} ${s.block} ${s.name}`, q)) continue;
      if (++shown > 250 && !q) break;
      const row = make("div", frag, null, "sig-row");
      row.onmousedown = ev => {
        if (running || saving || ev.button !== 0) return;
        startPointerSignalDrag(s, ev);
      };
      const meta = make("div", row, null, "sig-meta");
      const nameDiv = make("div", meta, null, "sig-name");
      nameDiv.append(bioDisplayName(s));
      if (s.test_point) make("span", nameDiv, "TP", "tp-badge");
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
    row.dataset.tip = tipForSubsystem(node.name, node.prefix);
    const arrow = make("span", row, hasKids ? (open ? "▾" : "▸") : "·", "tree-arrow");
    if (hasKids && node.prefix) {
      arrow.onclick = ev => {
        ev.stopPropagation();
        if (expandedNodes.has(node.prefix)) expandedNodes.delete(node.prefix);
        else expandedNodes.add(node.prefix);
        renderTree();
      };
    }
    make("span", row, node.name, "tree-label");
    make("span", row, String(node.count), "tree-cnt");
    row.onclick = () => {
      selectedPrefix = node.prefix;
      if (node.prefix) tableTab = "all";
      renderTree(); renderTable();
    };
    if (hasKids && open) for (const child of node.children.values()) addNode(child, depth + 1);
  }
  addNode(tree, 0);
  body.append(frag);
}
on("expTree", () => { expTab = "tree"; renderTree(); });
on("expSignals", () => { expTab = "signals"; renderTree(); });
on("btnLayerFilter", () => { controlOnlyFilter = !controlOnlyFilter; renderTree(); });
$("treeSearch").oninput = renderTree;

let dragSig = null, dragGhost = null, dragMoved = false, dragStartX = 0, dragStartY = 0;
function startPointerSignalDrag(s, ev) {
  dragSig = s; dragMoved = false; dragStartX = ev.clientX; dragStartY = ev.clientY;
}
window.addEventListener("mousemove", ev => {
  if (!dragSig) return;
  if (!dragMoved && Math.hypot(ev.clientX - dragStartX, ev.clientY - dragStartY) < 6) return;
  dragMoved = true;
  if (!dragGhost) dragGhost = make("div", document.body, `+ ${bioDisplayName(dragSig)}`, "drag-ghost");
  dragGhost.style.left = (ev.clientX + 12) + "px";
  dragGhost.style.top = (ev.clientY + 12) + "px";
  const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".cctv-pane");
  document.querySelectorAll(".cctv-pane").forEach(el => el.classList.toggle("drop-target", el === hit));
});
window.addEventListener("mouseup", ev => {
  if (!dragSig) return;
  const s = dragSig, moved = dragMoved;
  dragSig = null; dragMoved = false;
  dragGhost?.remove(); dragGhost = null;
  document.querySelectorAll(".cctv-pane").forEach(el => el.classList.remove("drop-target"));
  if (!moved || running || saving) return;
  const hitEl = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".cctv-pane");
  if (!hitEl) return;
  const pane = panes.find(p => p.id === hitEl.dataset.paneId);
  if (!pane) return;
  const sigKey = "bio:" + s.block;
  if (pane.preset === "stat") {
    pane.statSignal = sigKey;
  } else {
    pane.preset = "custom";
    pane.customSignals = pane.customSignals || [];
    if (!pane.customSignals.includes(sigKey)) pane.customSignals.push(sigKey);
  }
  persist();
  renderDashboard(true);
  log(`已将观测信号 ${bioDisplayName(s)} 添加至画面`);
});

// ========== 模型加载、连接真机与上电防呆检查 ==========
function persist() {
  if (key && view) {
    view.panes = panes;
    localStorage.setItem(key, JSON.stringify(view));
  }
}
function fuzzy(s, q) {
  if (!q) return true;
  s = s.toLowerCase(); let j = 0;
  for (const c of q.toLowerCase().replace(/\s/g, "")) { j = s.indexOf(c, j) + 1; if (!j) return false; }
  return true;
}

function selectModel(m, keepPanes = false) {
  model = m;
  key = "sgbench_v6:" + (path || "empty");
  selectedPrefix = "";
  const defaultPins = m.params.filter(isGainParam).map(e => e.id);
  const speedSigBlock = autoSpeedPath(m);

  const saved = safeJsonParse(localStorage.getItem(key), null);
  view = saved && typeof saved === "object" ? saved : {
    pins: defaultPins, speed: speedSigBlock, tail: "", presets: [], panes: null
  };
  view.speed = speedSigBlock;
  if (!Array.isArray(view.pins) || !view.pins.length) view.pins = defaultPins;
  if (!Array.isArray(view.presets)) view.presets = [];
  view.pins = view.pins.filter(id => model.params[id - 1]);

  if (!keepPanes) {
    const validPanes = Array.isArray(view.panes) && view.panes.length === 9 ? view.panes : null;
    panes = validPanes || defaultPanesForModel();
    if (validPanes) {
      const retired = new Set(["builtin:shaft", "builtin:power"]);
      let migrated = false;
      for (const pane of panes) {
        if (Array.isArray(pane.customSignals) && pane.customSignals.some(k => retired.has(k))) {
          pane.customSignals = pane.customSignals.filter(k => !retired.has(k));
          migrated = true;
        }
        if (retired.has(pane.statSignal)) {
          pane.statSignal = pane.statSignal === "builtin:shaft" ? "builtin:rpm" : "builtin:torque";
          migrated = true;
        }
      }
      if (migrated) persist();
    }
  }
  runSignalPaths = null;
  updateSaveDirHints();

  params = {}; initial = {}; syncedIds = new Set();
  for (const p of m.params) {
    if (p.default_val && p.default_val.length === p.rows * p.cols) {
      params[p.id] = p.default_val.slice();
      initial[p.id] = p.default_val.slice();
    }
  }

  stagedRecipe = null;
  recipeDirty = false;
  updateCurModelBadge();
  show("sigCount", m.signals.length);
  renderTree(); renderPresets(); renderTable(); sync(); syncRecipeCardFromModel();
  renderDashboard(keepPanes);
}

function updateCurModelBadge() {
  const el = $("curModelBadge");
  if (!el) return;
  if (!path) {
    el.textContent = t("opt.selectModel");
    el.classList.add("is-empty");
    el.dataset.tip = "当前未选择模型；点击此处或右侧「选择模型」选取 .slx，也可直接将 .slx 拖进窗口";
  } else {
    el.textContent = `${model.name}.slx${model.irq ? " · IRQ" : ""}`;
    el.classList.remove("is-empty");
    el.dataset.tip = `当前模型：${model.name}.slx\n路径：${path}\n点击可重新选择其他 .slx 模型`;
  }
}

async function openModelPath(file) {
  const seq = ++loadSeq;
  if (!file) { path = ""; loaded = false; selectModel(emptyModel()); return false; }
  try {
    const meta = await invoke("inspect", { path: file });
    if (seq !== loadSeq) return false;
    path = file;
    localStorage.sgLastModelPath = file;
    loaded = connected && targetAppName === meta.name;
    const tpCount = meta.signals.filter(s => s.test_point).length;
    if (!meta.signals.length && !meta.params.length) {
      log(`已打开 ${meta.name}（新改名或未编译模型 · 连接目标机后点击「编译并加载」即可一键生成并下载）`);
    } else {
      log(`已加载 ${meta.name}：${meta.signals.length} 信号（${tpCount} TestPoint）/ ${meta.params.length} 参数${meta.needs_rebuild ? " · 检测到未编译改动" : " · .mldatx 已最新"}`);
    }
    selectModel(meta);
    return true;
  } catch (e) {
    if (seq !== loadSeq) return false;
    path = file; loaded = false;
    log("尚未检测到 bio/pt 编译表（连接真机后点击「编译并加载」即可生成）· " + e, true);
    selectModel(emptyModel(file.split("\\").pop().replace(/\.slx$/i, "")));
    return false;
  }
}

on("open", async () => {
  if (running || saving || pending) { log("运行或归档中禁止切换模型", true); return; }
  const file = await T.dialog.open({
    multiple: false,
    defaultPath: modelDirOf(path) || undefined,
    filters: [{ name: "Simulink 模型 (.slx)", extensions: ["slx"] }]
  });
  if (file) await openModelPath(file);
});
if ($("curModelBadge")) {
  $("curModelBadge").onclick = () => { if (!running && !saving && !pending) $("open").click(); };
}

// ========== 工程控制：Connect（带开机智能 Load/Build 提醒）/ Build / Load / Start / Stop ==========
async function syncTargetAppStatus() {
  if (!connected || !path || running) return;
  if (model.needs_rebuild) {
    const yes = await confirmAction(
      "检测到模型或 init.m 有未编译修改",
      `当前模型 ${model.name} 的 .slx 或 init.m 比本地 .mldatx 更新（或缺少编译包）。\n是否立即执行「编译并加载」？`,
      "立即编译并加载"
    );
    if (yes) await doBuild(true, true);
  } else if (model.has_mldatx && targetAppName !== model.name) {
    const yes = await confirmAction(
      "目标机未加载当前应用（无需重编译）",
      `Speedgoat 目标机刚上电或当前运行的是「${targetAppName || "loader"}」。\n本地已有最新编译包 ${model.name}.mldatx，是否立即 3 秒快速加载？`,
      "快速加载 (.mldatx)"
    );
    if (yes) await doLoadOnly(true);
  }
}

on("connect", () => work(async () => {
  if (connected) {
    if (running || saving) throw Error("运行或归档期间禁止断开连接，请先安全停机");
    show("connectLabel", lang === "en" ? "Disconnecting…" : "断开中…");
    await request("disconnect");
    connected = loaded = running = saving = armedStop = false; targetAppName = ""; targetStopTime = null;
    log("已断开 Speedgoat TargetPC1");
  } else {
    show("connectLabel", lang === "en" ? "Connecting…" : "连接中…");
    log("正在后台无弹窗启动 R2019a 并连接 TargetPC1 (192.168.7.1) …");
    try {
      const r = await request("connect");
      connected = true;
      targetAppName = String(r?.target_app || "");
      targetStopTime = Number.isFinite(r?.stop_time) && r.stop_time > 0 ? r.stop_time : null;
      const isRun = /run/i.test(String(r?.status || ""));
      running = isRun;
      sync();
      if (path && !isRun) {
        try {
          const ir = await request("inspect_model", { path });
          loaded = !!ir?.loaded;
          if (loaded) {
            const ids = (model.params || []).filter(e => isGainParam(e) || isRecipeParam(e)).map(e => e.id);
            if (ids.length) await readParams(ids).catch(() => {});
            syncRecipeCardFromModel();
          }
        } catch (ie) {
          loaded = targetAppName === model.name;
          log("模型状态同步提示 · " + ie, true);
        }
      } else {
        loaded = !!path && targetAppName === model.name;
      }
      if (isRun) { locked = true; runGainLocked = true; setPhase("Running"); }
      sync();
      log(`TargetPC1 已连接 · 状态: ${r?.status || "stopped"} · 当前应用: ${targetAppName || "空"}`);
      if (!isRun) setTimeout(() => safe(syncTargetAppStatus)(), 60);
    } catch (e) {
      log(String(e), true);
      if (!$("action")?.open) await confirmAction("Speedgoat 目标机连接失败", String(e), "知道了");
      return;
    }
  }
  renderTable();
}));

async function doBuild(andLoad, skipConfirm = false) {
  if (!skipConfirm && !await confirmAction("编译并加载 (Build & Load)", `将自动运行 init.m 并通过无弹窗 R2019a 编译：\n${path}`)) return;
  loaded = false; renderTable(); log("正在后台无弹窗运行 init.m 并编译模型 …");
  await request("inspect_model", { path });
  const r = await request("build_model");
  if (r.generated) selectModel(await invoke("inspect", { path: r.generated }), true);
  if (andLoad) {
    log("编译完成，正在下载 .mldatx 至 TargetPC1 …");
    const lr = await request("load_app");
    targetAppName = String(lr?.target_app || model.name);
    targetStopTime = Number.isFinite(lr?.stop_time) && lr.stop_time > 0 ? lr.stop_time : targetStopTime;
    loaded = true;
    const ids = (model.params || []).filter(e => isGainParam(e) || isRecipeParam(e)).map(e => e.id);
    if (ids.length) await readParams(ids);
    await flushStagedRecipeIfAny();
    syncRecipeCardFromModel();
    renderTable();
    log("编译并加载完成，在线参数已回读");
  } else log("编译完成");
}

async function doLoadOnly(skipConfirm = false) {
  if (!skipConfirm && !await confirmAction("快速加载应用 (.mldatx)", `将本地已编译的 ${model.name}.mldatx 快速加载至 TargetPC1（约 3 秒）？`)) return;
  loaded = false; renderTable(); log("正在加载 .mldatx 至 TargetPC1 …");
  await request("inspect_model", { path });
  const lr = await request("load_app");
  targetAppName = String(lr?.target_app || model.name);
  targetStopTime = Number.isFinite(lr?.stop_time) && lr.stop_time > 0 ? lr.stop_time : targetStopTime;
  loaded = true;
  const ids = (model.params || []).filter(e => isGainParam(e) || isRecipeParam(e)).map(e => e.id);
  if (ids.length) await readParams(ids);
  await flushStagedRecipeIfAny();
  syncRecipeCardFromModel();
  renderTable();
  log("应用快速加载完成，在线参数已回读");
}

on("build", () => work(() => doBuild(true)));
$("buildMore").onclick = ev => { ev.stopPropagation(); $("buildMenu").hidden = !$("buildMenu").hidden; $("stopMenu").hidden = $("settingsMenu").hidden = true; };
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
      if (r.had_round) { saving = true; sync(); log("目标机已停，正在收尾 …"); }
      else { running = saving = false; sync(); renderTable(); log("目标机已停止"); }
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
$("stopMore").onclick = ev => { ev.stopPropagation(); $("stopMenu").hidden = !$("stopMenu").hidden; $("buildMenu").hidden = $("settingsMenu").hidden = true; };
on("menuArmStop", () => { $("stopMenu").hidden = true; return doStop({ arm: true }); });
on("menuCancelArm", () => { $("stopMenu").hidden = true; return doStop({ cancel_arm: true }); });
on("menuForceStop", () => { $("stopMenu").hidden = true; openForceDialog(); });
on("armFromDlg", () => { $("confirmStop").close(); return doStop({ arm: true }); });
on("force", async () => { if (!$("isolated").checked) return; $("confirmStop").close(); await doStop({ confirmed: true }); });

on("start", () => work(async () => {
  const startSeq = loadSeq;
  if (recipeDirty && $("rcpSlotsWrap") && !$("rcpSlotsWrap").hidden) {
    const vals = readRecipeCardValues();
    await applyRecipeValues(vals, true);
  }
  if (saveScope && !rtmConnected) throw Error("已勾选保存示波器数据，请先在左上角连接 RTM2054 示波器（或取消勾选示波器）");
  const speedPath = autoSpeedPath(model);
  const rcpSummary = formatRecipeSummary();
  const effSaveDyn = saveDyn && !!port;
  const dynSaveText = effSaveDyn ? (dynLive ? "DYN-200 扭矩传感器" : "DYN-200（无数据时自动跳过）") : null;
  const saveSummary = [saveSg ? "Speedgoat 10kHz" : null, dynSaveText, saveScope ? "RTM2054 示波器" : null].filter(Boolean).join(" + ") || "仅屏幕查看（不保存文件）";
  if (!await confirmAction("启动实验", `模型：${model.name}${rcpSummary ? `\n实验工况：${rcpSummary}` : ""}\n停机安全门限：≤ 100 rpm（自动绑定 ${speedPath ? speedPath.split("/").pop() : "n_meas"}）\n保存数据：${saveSummary}\n保存目录：${effectiveSaveRoot()}${saveScope ? "\n\n示波器测零期间请确保电机静止。" : ""}`, "启动实验")) return;
  if (startSeq !== loadSeq || !loaded) { log("模型状态已变化，本次启动已取消", true); return; }

  samples = []; data = []; armedStop = false; manualZoomed = false;
  runGainLocked = true; // 每次启动实验自动重新锁死运行中调参防误触
  const bioKeys = collectActiveBioKeys();
  runSignalPaths = bioKeys.map(k => k.slice(4));
  const rpcSignals = runSignalPaths.map(bp => {
    const entry = model.signals.find(s => s.block === bp);
    return entry && entry.rows * entry.cols > 1 ? bp + "/s1" : bp;
  });
  renderDashboard(false); locked = true;
  log(saveScope ? "示波器测零与预触发布防中 …" : "正在启动 Speedgoat 实时实验 …");
  const gains = scopeChannels.map(ch => scopeGains[ch] || 100);
  const stopTimeEst = computeOnlineRecipeStopTime();
  await stopZero();
  renderStage(null);
  const dir = await request("start", {
    model_dir: modelDirOf(path), model_name: model.name,
    custom_save_dir: customSaveDir || null,
    save_sg: saveSg, save_dyn: effSaveDyn, save_scope: saveScope,
    scope_addr: scopeAddr, scope_channels: scopeChannels, gain: gains,
    speed: speedPath, tail: "", signals: rpcSignals,
    stop_time: Number.isFinite(stopTimeEst) && stopTimeEst > 0 ? stopTimeEst : null
  }).catch(e => {
    if (saveScope) renderStage({ stage: "error", warn: true });
    throw e;
  });
  last = dir || "";
  updateSaveDirHints();
  running = true;
  renderTable(); renderTree(); renderPresets(); refreshRecipeCardVisuals();
  log("运行中 · " + (dir || "实时监看模式（不落盘）"));
  setPhase("Running");
}));

async function openActiveSaveFolder() {
  const target = last || (customSaveDir ? customSaveDir : (modelDirOf(path) ? `${modelDirOf(path)}\\file_scopes` : ""));
  if (!target) throw Error("请先选择模型或指定固定保存文件夹");
  await invoke("open_folder", { path: target });
}
on("btnSaveDir", openActiveSaveFolder);
if ($("btnSaveDirMore")) {
  $("btnSaveDirMore").onclick = ev => {
    ev.stopPropagation();
    $("saveDirMenu").hidden = !$("saveDirMenu").hidden;
    $("buildMenu").hidden = $("stopMenu").hidden = $("settingsMenu").hidden = true;
  };
}
on("menuOpenSaveDir", async () => { $("saveDirMenu").hidden = true; await openActiveSaveFolder(); });
on("menuOpenOverview", async () => { $("saveDirMenu").hidden = true; if (!running && !saving && !pending) await browseAndOpenOverview(); });
on("btnOverview", async () => {
  if (running || saving || pending) return;
  if (last) await openRunOverview(last, { autoExportPng: false });
  else await browseAndOpenOverview();
});

// ========== CC 级实验录波总览弹窗与出版级白底/黑底 PNG 导出 ==========
let ovState = { dir: "", data: null, mode: "light", uplots: [], zoom: null };
let ovReqSeq = 0;
let ovZoomTimer = null;
const ovSyncGroup = uPlot.sync("sg-overview-sync");

function destroyOverviewPlots() {
  for (const up of ovState.uplots) {
    try { up.u.destroy(); } catch (_) {}
  }
  ovState.uplots = [];
}

function setOvStatus(text = "", err = false) {
  const el = $("ovStatus");
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle("err", !!err);
}

function fmtTimeTick(val, span) {
  const dec = span < 0.005 ? 5 : span < 0.05 ? 4 : span < 1.5 ? 3 : 1;
  return Number(val).toFixed(dec);
}

function alignPanelSeriesForUplot(traces) {
  if (!traces.length) return [[0, 1]];
  // Strictly check element-by-element timestamp equality (H1: independent min-max decimation has different extremum timestamps).
  let same = true;
  const t0 = traces[0].t || [];
  for (let k = 1; k < traces.length && same; k++) {
    const tk = traces[k].t || [];
    if (tk.length !== t0.length) { same = false; break; }
    for (let i = 0; i < t0.length; i++) {
      if (tk[i] !== t0[i]) { same = false; break; }
    }
  }
  if (same) {
    return [t0.length ? t0 : [0, 1], ...traces.map(tr => tr.y?.length ? tr.y : [null, null])];
  }
  const timeSet = new Set();
  for (const tr of traces) for (const tv of (tr.t || [])) timeSet.add(tv);
  const allT = Array.from(timeSet).sort((a, b) => a - b);
  if (!allT.length) return [[0, 1], ...traces.map(() => [null, null])];
  const idxMap = new Map();
  allT.forEach((v, i) => idxMap.set(v, i));
  const ys = traces.map(tr => {
    const arr = new Array(allT.length).fill(null);
    const tt = tr.t || [], yy = tr.y || [];
    for (let i = 0; i < tt.length; i++) {
      const p = idxMap.get(tt[i]);
      if (p != null) arr[p] = yy[i];
    }
    return arr;
  });
  return [allT, ...ys];
}

function scheduleOverviewZoom(x0, x1) {
  clearTimeout(ovZoomTimer);
  ovZoomTimer = setTimeout(() => {
    ovZoomTimer = null;
    reloadOverviewZoom(x0, x1);
  }, 15);
}

function renderOverviewGrid() {
  destroyOverviewPlots();
  const grid = $("ovGrid");
  if (!grid || !ovState.data) return;
  const ov = ovState.data;
  const mode = ovState.mode;
  const isWhite = mode === "light";
  grid.className = "ov-grid " + (isWhite ? "ov-paper-white" : "ov-paper-dark") + (ov.panels.length === 1 ? " ov-single" : "");
  $("btnOvWhite").classList.toggle("active", isWhite);
  $("btnOvDark").classList.toggle("active", !isWhite);
  grid.replaceChildren();

  const axisStroke = isWhite ? "#334155" : "#94a3b8";
  const gridStroke = isWhite ? "#dce4ee" : "#262d3b";

  ov.panels.forEach((panel, pIdx) => {
    const isLastOdd = ov.panels.length > 1 && ov.panels.length % 2 === 1 && pIdx === ov.panels.length - 1;
    const card = make("section", grid, null, "ov-card" + (isLastOdd ? " ov-span2" : ""));
    const head = make("div", card, null, "ov-card-head");
    make("span", head, panel.tag || "", "ov-tag");
    const title = lang === "en" ? (panel.title_en || panel.title_zh) : panel.title_zh;
    make("span", head, panel.unit ? `${title} (${panel.unit})` : title);
    if (panel.subtitle) make("span", head, `· ${panel.subtitle}`, "ov-sub");
    const leg = make("div", head, null, "ov-leg");
    const box = make("div", card, null, "ov-plot");

    const traces = panel.traces || [];
    const uData = alignPanelSeriesForUplot(traces);
    const styled = traces.map((tr, i) => ({ ...tr, ...resolveOvTraceStyle(tr, mode, i) }));

    const tip = make("div", box, null, "plot-hover-tip");
    tip.hidden = true;
    box.addEventListener("mouseleave", () => { tip.hidden = true; });

    const axisStyle = { stroke: axisStroke, font: "10.5px Consolas", grid: { stroke: gridStroke, width: 1 }, ticks: { show: false }, gap: 4 };
    const u = new uPlot({
      width: Math.max(300, box.clientWidth || 560),
      height: Math.max(165, box.clientHeight || 195),
      legend: { show: false },
      cursor: { sync: { key: ovSyncGroup.key }, drag: { x: true, y: false, setScale: false } },
      scales: { x: { time: false }, y: { auto: true } },
      axes: [
        {
          ...axisStyle,
          size: 22,
          values: (self, v) => {
            const span = Math.abs((self.scales.x.max ?? 1) - (self.scales.x.min ?? 0)) || 1;
            return v.map(x => fmtTimeTick(x, span) + "s");
          }
        },
        { ...axisStyle, scale: "y", size: 48 }
      ],
      series: [
        {},
        ...styled.map(s => ({
          label: s.label,
          stroke: s.color,
          width: 1.65,
          dash: s.dash,
          spanGaps: true
        }))
      ],
      hooks: {
        setSelect: [self => {
          if (self.select.width <= 6) return;
          const x0 = self.posToVal(self.select.left, "x");
          const x1 = self.posToVal(self.select.left + self.select.width, "x");
          self.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
          if (Number.isFinite(x0) && Number.isFinite(x1) && x1 - x0 > 1e-5) {
            scheduleOverviewZoom(x0, x1);
          }
        }],
        setCursor: [self => {
          const idx = self.cursor.idx;
          if (idx == null || idx < 0 || idx >= uData[0].length || self.cursor.left < 0) {
            tip.hidden = true;
            return;
          }
          const tv = uData[0][idx];
          let html = `<div class="pht-t">t = ${Number(tv).toFixed(4)} s</div>`;
          let any = false;
          styled.forEach((s, i) => {
            if (!self.series[i + 1]?.show) return;
            const v = uData[i + 1][idx];
            if (!Number.isFinite(v)) return;
            html += `<div class="pht-row"><i class="${s.dash ? "is-dash" : ""}" style="color:${s.color}"></i><span>${s.label}</span><b>${Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(3)}</b></div>`;
            any = true;
          });
          if (!any) { tip.hidden = true; return; }
          tip.innerHTML = html;
          tip.hidden = false;
          const overRect = self.over.getBoundingClientRect();
          const boxRect = box.getBoundingClientRect();
          const cx = (overRect.left - boxRect.left) + self.cursor.left;
          const cy = (overRect.top - boxRect.top) + Math.max(4, self.cursor.top);
          const tw = tip.offsetWidth || 125;
          let left = cx + 12;
          if (left + tw > box.clientWidth - 6) left = Math.max(6, cx - tw - 12);
          tip.style.left = left + "px";
          tip.style.top = Math.min(Math.max(6, cy - 20), Math.max(6, box.clientHeight - 58)) + "px";
        }]
      }
    }, uData, box);

    box.ondblclick = () => { if (ovState.zoom) reloadOverviewZoom(null, null); };

    styled.forEach((s, idx) => {
      const btn = make("button", leg);
      btn.dataset.tip = `${s.label}（${s.dash ? "虚线 · 给定参考 / 第二套 UVW" : "实线 · 实测跟随 / 第一套 ABC"}）\n单击可隐藏或显示该曲线；鼠标在图中水平拖动可局部放大至原采样率`;
      const sw = make("i", btn, null, s.dash ? "is-dash" : "");
      sw.style.color = s.color;
      btn.append(s.label);
      btn.onclick = () => {
        const vis = !u.series[idx + 1].show;
        u.setSeries(idx + 1, { show: vis });
        btn.classList.toggle("off", !vis);
      };
    });

    ovState.uplots.push({ u, box });
  });

  requestAnimationFrame(() => {
    for (const up of ovState.uplots) {
      const w = up.box.clientWidth, h = up.box.clientHeight;
      if (w > 80 && h > 80) up.u.setSize({ width: w, height: h });
    }
  });
}

function niceTicks(minV, maxV, count = 5) {
  if (!Number.isFinite(minV) || !Number.isFinite(maxV)) return [0, 1];
  if (Math.abs(maxV - minV) < 1e-12) {
    const pad = Math.abs(minV) > 1e-6 ? Math.abs(minV) * 0.2 : 1;
    minV -= pad; maxV += pad;
  }
  const span = maxV - minV;
  const raw = span / Math.max(2, count);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * mag;
  const start = Math.ceil(minV / step) * step;
  const ticks = [];
  for (let v = start; v <= maxV + step * 1e-6; v += step) {
    ticks.push(Math.abs(v) < 1e-12 ? 0 : Number(v.toPrecision(10)));
  }
  return ticks.length >= 2 ? ticks : [minV, maxV];
}

function renderPublicationOverviewCanvas(ov, mode = "light") {
  const isWhite = mode === "light";
  const panels = ov.panels || [];
  const cols = panels.length === 1 ? 1 : 2;
  const rows = Math.ceil(panels.length / cols);
  const W = 2200;
  const padX = 56, headerH = 88, gapX = 52, gapY = 48, cellH = 390, footH = 36;
  const H = headerH + rows * cellH + Math.max(0, rows - 1) * gapY + footH;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  const bg = isWhite ? "#FFFFFF" : "#11141A";
  const cardBg = isWhite ? "#FFFFFF" : "#1D222C";
  const ink = isWhite ? "#111827" : "#E8EDF5";
  const muted = isWhite ? "#475569" : "#94A3B8";
  const frameEdge = isWhite ? "#475569" : "#475569";
  const gridCol = isWhite ? "#DCE4EE" : "#283244";

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Title & source badges
  ctx.fillStyle = ink;
  ctx.font = 'bold 28px "Times New Roman","Microsoft YaHei UI","SimSun",sans-serif';
  ctx.textBaseline = "middle";
  ctx.fillText(`Speedgoat 实验录波总览  ·  ${ov.name || ""}`, padX, 34);
  ctx.fillStyle = muted;
  ctx.font = '18px Consolas,"Microsoft YaHei UI",sans-serif';
  const srcTxt = (ov.sources || []).map(s => s.label).join("   |   ")
    + (ovState.zoom ? `   |   放大窗口 [${ovState.zoom[0].toFixed(3)}, ${ovState.zoom[1].toFixed(3)}] s` : "");
  ctx.fillText(srcTxt, padX, 66);

  const cellW = (W - padX * 2 - (cols - 1) * gapX) / cols;

  panels.forEach((panel, idx) => {
    const isLastOdd = panels.length > 1 && panels.length % 2 === 1 && idx === panels.length - 1;
    const r = Math.floor(idx / cols);
    const c = isLastOdd ? 0 : (idx % cols);
    const x0 = padX + c * (cellW + gapX);
    const y0 = headerH + r * (cellH + gapY);
    const w = isLastOdd ? (W - padX * 2) : cellW;
    const h = cellH;

    // Subplot background
    ctx.fillStyle = cardBg;
    ctx.fillRect(x0, y0, w, h);

    // Header title + legend
    const titleStr = `${panel.tag || ""} ${panel.title_zh}${panel.unit ? ` (${panel.unit})` : ""}`;
    ctx.fillStyle = ink;
    ctx.font = 'bold 20px "Times New Roman","Microsoft YaHei UI","SimSun",sans-serif';
    ctx.textAlign = "left";
    ctx.fillText(titleStr, x0 + 8, y0 + 20);

    const traces = (panel.traces || []).map((tr, i) => ({ ...tr, ...resolveOvTraceStyle(tr, mode, i) }));
    // Right-aligned legend with solid/dashed strokes
    ctx.font = '17px "Times New Roman",Consolas,sans-serif';
    let lx = x0 + w - 12;
    for (let i = traces.length - 1; i >= 0; i--) {
      const tr = traces[i];
      const tw = ctx.measureText(tr.label).width;
      lx -= tw;
      ctx.fillStyle = ink;
      ctx.textAlign = "left";
      ctx.fillText(tr.label, lx, y0 + 20);
      lx -= 32;
      ctx.save();
      ctx.strokeStyle = tr.color;
      ctx.lineWidth = 3.0;
      if (tr.dash) ctx.setLineDash(tr.dash.map(v => v * 1.4));
      ctx.beginPath();
      ctx.moveTo(lx, y0 + 20);
      ctx.lineTo(lx + 24, y0 + 20);
      ctx.stroke();
      ctx.restore();
      lx -= 16;
    }

    // Plot area rectangle
    const px = x0 + 82, py = y0 + 44, pw = w - 98, ph = h - 94;

    // Compute data bounds
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (const tr of traces) {
      const tt = tr.t || [], yy = tr.y || [];
      for (let i = 0; i < tt.length; i++) {
        const tv = tt[i], yv = yy[i];
        if (!Number.isFinite(tv) || !Number.isFinite(yv)) continue;
        if (tv < xMin) xMin = tv;
        if (tv > xMax) xMax = tv;
        if (yv < yMin) yMin = yv;
        if (yv > yMax) yMax = yv;
      }
    }
    if (!Number.isFinite(xMin) || xMax <= xMin) { xMin = 0; xMax = 1; }
    if (!Number.isFinite(yMin)) { yMin = -1; yMax = 1; }
    const yPad = Math.abs(yMax - yMin) > 1e-9 ? (yMax - yMin) * 0.08 : (Math.abs(yMin) > 1e-6 ? Math.abs(yMin) * 0.2 : 1);
    yMin -= yPad; yMax += yPad;

    const mapX = v => px + ((v - xMin) / (xMax - xMin)) * pw;
    const mapY = v => py + ph - ((v - yMin) / (yMax - yMin)) * ph;

    // Grid & ticks
    const yTicks = niceTicks(yMin, yMax, 4);
    const xTicks = niceTicks(xMin, xMax, 6);
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1.0;
    for (const yv of yTicks) {
      const yy = mapY(yv);
      if (yy < py || yy > py + ph) continue;
      ctx.beginPath(); ctx.moveTo(px, yy); ctx.lineTo(px + pw, yy); ctx.stroke();
    }

    // Clipped waveforms
    ctx.save();
    ctx.beginPath();
    ctx.rect(px, py, pw, ph);
    ctx.clip();
    for (const tr of traces) {
      const tt = tr.t || [], yy = tr.y || [];
      if (tt.length < 2) continue;
      ctx.strokeStyle = tr.color;
      ctx.lineWidth = tr.role === "ref" ? 2.4 : (traces.length >= 6 ? 1.7 : 2.1);
      ctx.setLineDash(tr.dash ? tr.dash.map(v => v * 1.5) : []);
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < tt.length; i++) {
        if (!Number.isFinite(tt[i]) || !Number.isFinite(yy[i])) { started = false; continue; }
        const cx = mapX(tt[i]), cy = mapY(yy[i]);
        if (!started) { ctx.moveTo(cx, cy); started = true; }
        else ctx.lineTo(cx, cy);
      }
      ctx.stroke();
    }
    ctx.restore();

    // Axes box & inward ticks
    ctx.strokeStyle = frameEdge;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(px, py, pw, ph);

    ctx.fillStyle = ink;
    ctx.font = '16px "Times New Roman",Consolas,sans-serif';
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const yv of yTicks) {
      const yy = mapY(yv);
      if (yy < py - 1 || yy > py + ph + 1) continue;
      ctx.beginPath(); ctx.moveTo(px, yy); ctx.lineTo(px + 6, yy); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(px + pw, yy); ctx.lineTo(px + pw - 6, yy); ctx.stroke();
      ctx.fillText(String(Number(yv.toPrecision(5))).replace("-", "−"), px - 8, yy);
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const xv of xTicks) {
      const xx = mapX(xv);
      if (xx < px - 1 || xx > px + pw + 1) continue;
      ctx.beginPath(); ctx.moveTo(xx, py + ph); ctx.lineTo(xx, py + ph - 6); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(xx, py); ctx.lineTo(xx, py + 6); ctx.stroke();
      ctx.fillText(fmtTimeTick(xv, xMax - xMin), xx, py + ph + 7);
    }
    ctx.fillStyle = muted;
    ctx.font = '17px "Times New Roman","Microsoft YaHei UI","SimSun",sans-serif';
    ctx.fillText("时间 (s)", px + pw / 2, py + ph + 28);
  });

  return canvas;
}

async function reloadOverviewZoom(tMin, tMax) {
  if (!ovState.dir) return;
  const seq = ++ovReqSeq;
  const targetDir = ovState.dir;
  const nextZoom = (tMin != null && tMax != null) ? [tMin, tMax] : null;
  setOvStatus(nextZoom
    ? `正在按原采样率读取 [${tMin.toFixed(4)}, ${tMax.toFixed(4)}] s 高清切片…`
    : "正在复位全程波形…");
  try {
    const ov = await invoke("load_run_overview", { dir: targetDir, tMin, tMax });
    if (seq !== ovReqSeq || !$("overviewDialog").open) return;
    ovState.dir = targetDir;
    ovState.zoom = nextZoom;
    ovState.data = ov;
    const warnTxt = ov.warnings?.length ? ` · 提示：${ov.warnings.join("；")}` : "";
    setOvStatus((nextZoom
      ? `高清局部放大：[${tMin.toFixed(4)}, ${tMax.toFixed(4)}] s（双击或点「复位全程」返回）`
      : "") + warnTxt);
    renderOverviewGrid();
  } catch (e) {
    if (seq !== ovReqSeq || !$("overviewDialog").open) return;
    setOvStatus(String(e), true);
  }
}

async function openRunOverview(dir, { autoExportPng = false } = {}) {
  if (!dir || running || saving || pending) return;
  const dlg = $("overviewDialog");
  const seq = ++ovReqSeq;
  clearTimeout(ovZoomTimer);
  ovState.zoom = null;
  show("ovTitle", `实验录波总览 · ${dir.split(/[\\/]/).filter(Boolean).pop() || dir}`);
  $("ovBadges").replaceChildren();
  destroyOverviewPlots();
  $("ovGrid").replaceChildren();
  setOvStatus("正在解析实验录波文件（首次读取旧版 -v7.3 .mat 需无窗口解包几秒）…");
  if (!dlg.open) dlg.showModal();
  try {
    const ov = await invoke("load_run_overview", { dir, tMin: null, tMax: null });
    if (seq !== ovReqSeq || !dlg.open) return;
    ovState.dir = dir;
    ovState.zoom = null;
    ovState.data = ov;
    show("ovTitle", `实验录波总览 · ${ov.name}`);
    const badges = $("ovBadges");
    badges.replaceChildren();
    for (const s of (ov.sources || [])) {
      const cls = s.id === "DYN" ? "ov-badge dyn" : s.id === "RTM" ? "ov-badge rtm" : "ov-badge";
      make("span", badges, s.label, cls);
    }
    const warnTxt = ov.warnings?.length ? `提示：${ov.warnings.join("；")}` : "";
    setOvStatus(warnTxt);
    renderOverviewGrid();
    if (autoExportPng) {
      try {
        const canvas = renderPublicationOverviewCanvas(ov, "light");
        const pngData = canvas.toDataURL("image/png");
        const outPath = dir.replace(/[\\/]+$/, "") + "\\overview.png";
        await invoke("save_overview_png", { path: outPath, pngBase64: pngData });
        if (seq === ovReqSeq && dlg.open) {
          setOvStatus(`✓ 已自动生成高清白底论文风总览图：${outPath}${warnTxt ? " · " + warnTxt : ""}`);
        }
        log(`已自动生成录波总览图：${outPath}`);
      } catch (pe) {
        log("自动导出 overview.png 提示 · " + pe, true);
      }
    }
  } catch (e) {
    if (seq !== ovReqSeq || !dlg.open) return;
    setOvStatus(String(e), true);
    log("打开录波总览失败 · " + e, true);
  }
}

async function browseAndOpenOverview() {
  const picked = await T.dialog.open({
    directory: true,
    multiple: false,
    defaultPath: last || (modelDirOf(path) ? `${modelDirOf(path)}\\file_scopes` : undefined)
  });
  if (picked) await openRunOverview(picked, { autoExportPng: false });
}

on("btnOvWhite", () => { ovState.mode = "light"; renderOverviewGrid(); });
on("btnOvDark", () => { ovState.mode = "dark"; renderOverviewGrid(); });
on("btnOvReset", () => reloadOverviewZoom(null, null));
on("btnOvBrowse", browseAndOpenOverview);
on("btnOvOpenDir", async () => { if (ovState.dir) await invoke("open_folder", { path: ovState.dir }); });
on("btnOvExportPng", async () => {
  if (!ovState.data) return;
  const suffix = ovState.mode === "light" ? "overview_white" : "overview_dark";
  const dest = await T.dialog.save({
    defaultPath: `${ovState.data.name || "run"}_${suffix}.png`,
    filters: [{ name: "PNG 高清图片", extensions: ["png"] }]
  });
  if (!dest) return;
  const canvas = renderPublicationOverviewCanvas(ovState.data, ovState.mode);
  const saved = await invoke("save_overview_png", { path: dest, pngBase64: canvas.toDataURL("image/png") });
  setOvStatus(`✓ 已另存高清 PNG：${saved}`);
  log(`已导出高清总览图：${saved}`);
});
$("overviewDialog").addEventListener("close", destroyOverviewPlots);
on("menuSaveFollow", () => {
  $("saveDirMenu").hidden = true;
  customSaveDir = "";
  localStorage.removeItem("sgCustomSaveDir");
  last = "";
  updateSaveDirHints();
  log(`保存目录已设为：默认跟随当前模型 (${effectiveSaveRoot()})`);
});
on("menuSaveCustom", async () => {
  $("saveDirMenu").hidden = true;
  const picked = await T.dialog.open({
    directory: true,
    multiple: false,
    defaultPath: customSaveDir || modelDirOf(path) || undefined
  });
  if (picked) {
    customSaveDir = picked;
    localStorage.sgCustomSaveDir = picked;
    last = "";
    updateSaveDirHints();
    log(`已指定固定保存文件夹：${picked}`);
  }
});
on("retry", async () => { await request("retry_export"); log("已重新导出 File Scope"); $("retry").hidden = true; });

// ========== 外设设置（含左侧行内 DYN-200 串口快捷切换） ==========
options("baud", [9600, 14400, 19200, 38400, 57600, 115200], 19200);
options("mode", [[3, t("opt.mode3")], [0, t("opt.mode0")]], 3);
options("td", [0, 1, 2, 3, 4], 2);
for (let i = 1; i <= 4; i++) options("ch" + i, [[100, "100 mV/A"], [10, "10 mV/A"]], scopeGains[i] || 100);
function currentMeterCfg() {
  return Object.fromEntries(["baud", "mode", "td"].map(k => [k, +$(k).value]));
}
let meterCfg = currentMeterCfg();
async function connectDynPort(nextPort, silent = false, cfg = meterCfg) {
  try {
    await request("meter", { port: nextPort, cfg });
  } catch (e) {
    port = "";
    dynLive = false;
    sync();
    throw e;
  }
  port = nextPort;
  dynLive = false;
  if ($("inlinePort") && port) $("inlinePort").value = port;
  if ($("port")) $("port").value = port;
  sync();
  if (!silent) log(port ? `DYN-200 串口已打开 (${port})，等待传感器有效数据帧…` : "DYN-200 扭矩传感器已断开");
  if (port) {
    const openedPort = port;
    setTimeout(() => {
      if (port === openedPort && !dynLive) {
        log(`DYN-200 串口 (${openedPort}) 已打开，但暂未收到传感器数据帧（黄灯提醒：请核对 24V 电源、显示屏及 RS485 接线）`, true);
      }
    }, 1500);
  }
}
let portScan = 0;
async function fillPorts(announce = false) {
  const scan = ++portScan;
  const icons = document.querySelectorAll("#btnRefreshPortInline .ico-refresh, #refreshPorts .ico-refresh");
  if (announce) icons.forEach(el => el.classList.add("spin"));
  try {
    const avail = await invoke("ports");
    if (scan !== portScan) return;
    const picked = $("dynDialog").open ? $("port").value : port;
    const list = port && !avail.includes(port) ? [port, ...avail] : avail;
    options("port", [["", t("opt.portOff")], ...list], picked);
    options("inlinePort", list.length ? list : [["", t("dynDlg.empty")]], port || $("inlinePort").value);
    if (announce) log(t("dynDlg.refreshed", { ports: avail.join(", ") || t("dynDlg.empty") }));
  } catch (e) {
    log(t("dynDlg.failed") + " · " + e, true);
  } finally {
    if (announce) setTimeout(() => icons.forEach(el => el.classList.remove("spin")), 550);
  }
}
on("refreshPorts", () => fillPorts(true));
on("btnRefreshPortInline", () => fillPorts(true));
$("inlinePort").onmousedown = () => { if (!port && !running && !saving && !pending) fillPorts(); };
on("btnConnDyn", () => work(async () => {
  try {
    if (port) {
      await connectDynPort("", false);
    } else {
      const picked = $("inlinePort")?.value || "";
      if (!picked) throw Error("未检测到可用 USB 串口，请检查 DYN-200 USB 串口线后重试");
      show("btnConnDyn", lang === "en" ? "Connecting…" : "连接中…");
      await connectDynPort(picked, false);
    }
  } catch (e) {
    log(String(e), true);
    if (!$("action")?.open) await confirmAction("DYN-200 扭矩传感器连接失败", `${e}\n\n若提示「错误 31 / 设备没有发挥作用」，请拔下 DYN-200 的 USB 串口线重插一次再试。`, "知道了");
  }
}));
on("btnConnRtm", () => work(async () => {
  try {
    if (rtmConnected) {
      rtmConnected = false;
      sync();
      log("已断开 RTM2054 示波器");
    } else {
      show("btnConnRtm", lang === "en" ? "Connecting…" : "连接中…");
      log(`正在检测 RTM2054 示波器 (${scopeAddr}) …`);
      await stopZero();
      const idn = await testScope(scopeAddr);
      rtmConnected = true;
      sync();
      log(t("rtmDlg.tested", { idn }));
    }
  } catch (e) {
    log(String(e), true);
    if (!$("action")?.open) await confirmAction("RTM2054 示波器连接失败", String(e), "知道了");
  }
}));
async function openDynDialog() {
  $("settingsMenu").hidden = true;
  if (running || saving || pending) return;
  await fillPorts();
  if (running || saving || pending) return;
  for (const [key, val] of Object.entries(meterCfg)) $(key).value = String(val);
  $("port").value = port || $("inlinePort").value;
  sync();
  $("dynDialog").showModal();
}
on("lblDyn", openDynDialog);
on("menuDynCfg", openDynDialog);
on("applyDyn", () => work(async () => {
  const cfg = currentMeterCfg();
  const next = $("port").value;
  if (next !== port || (port && JSON.stringify(cfg) !== JSON.stringify(meterCfg))) {
    await connectDynPort(next, true, cfg);
  }
  meterCfg = cfg;
  $("dynDialog").close();
  log(t("dynDlg.applied"));
}));

const selectedChannels = () => [1, 2, 3, 4].filter(i => $("en" + i).checked);
const dialogAddress = () => $("scopeAddr").value.trim() || "192.168.8.2:5025";
const validChannels = list => list.length >= 1 && list.length <= 3;
const formatMa = ma => Number.isFinite(ma) ? (ma >= 0 ? "+" : "") + ma.toFixed(1) + " mA" : "—";
const zeroSummary = list => list.map(([ch, ma]) => "CH" + ch + " " + formatMa(ma)).join(" / ");
const clipSummary = list => list.map(([ch, ratio]) => "CH" + ch + " " + (ratio * 100).toFixed(4) + "%").join(" / ");
let lastZeros = [], lastClips = [], scopeStage = null;
let testedAddr = "", zeroWanted = false, zeroActive = false;
let zeroGeneration = 0, zeroQueue = Promise.resolve();

function renderStage(stage, announce = true) {
  scopeStage = stage;
  const bar = $("rtmStagePill");
  bar.hidden = !stage;
  if (!stage) return;
  if (stage.stage === "arming") { lastZeros = []; lastClips = []; }
  if (stage.zeros) lastZeros = stage.zeros;
  if (stage.clips) lastClips = stage.clips;
  const warn = stage.warn || stage.stage === "clip_warn" || stage.stage === "error";
  const vars = {
    zeros: zeroSummary(lastZeros),
    clips: clipSummary(lastClips.filter(([, ratio]) => ratio > 1e-5)),
    ch: stage.text?.match(/CH[1-4]/)?.[0] || ""
  };
  let text = stage.text;
  if (lang === "en" || !text) {
    text = t("scope." + stage.stage, vars);
    if (stage.stage === "armed" && warn) text += " · " + t("scope.drift");
  }
  bar.textContent = text;
  bar.classList.toggle("is-warn", !!warn);
  if (announce) log(text, !!warn);
}
function rtmStatus(text = "", err = false) {
  show("rtmStatus", text);
  $("rtmStatus").hidden = !text;
  $("rtmStatus").classList.toggle("err", err);
}
function renderZero(readings = []) {
  const box = $("rtmZeroReadouts");
  box.replaceChildren();
  const channels = selectedChannels();
  for (const ch of channels) {
    const ma = readings.find(r => r.ch === ch)?.ma;
    const level = !Number.isFinite(ma) ? "" : Math.abs(ma) > 200 ? " bad" : Math.abs(ma) > 50 ? " warn" : " ok";
    const chip = make("div", box, null, "zero-chip" + level);
    make("span", chip, "CH" + ch);
    make("strong", chip, formatMa(ma));
  }
  syncScopeControls();
}
function syncScopeControls() {
  const busy = running || saving || pending;
  const valid = validChannels(selectedChannels());
  for (let i = 1; i <= 4; i++) $("en" + i).disabled = $("ch" + i).disabled = busy;
  const button = $("btnScopeZeroLive");
  button.textContent = t(zeroWanted ? "rtmDlg.stop" : "rtmDlg.start");
  button.classList.toggle("btn-stop", zeroWanted);
  button.classList.toggle("btn-start", !zeroWanted);
  button.disabled = busy || (!zeroWanted && !valid);
  $("scopeAddr").disabled = busy || zeroWanted;
  $("applyRtm").disabled = busy || !valid;
  $("btnTestRtmDlg").disabled = busy;
}
function updateTrigHint() {
  const en = selectedChannels();
  const idle = [1, 2, 3, 4].find(i => !en.includes(i));
  show("trigHint", validChannels(en) ? t("trig.hint", { chs: en.join("/"), idle }) : t("trig.err"));
  $("trigHint").classList.toggle("invalid", !validChannels(en));
}
function openRtmDialog() {
  $("settingsMenu").hidden = true;
  if (running || saving || pending) return;
  testedAddr = "";
  $("scopeAddr").value = scopeAddr;
  for (let i = 1; i <= 4; i++) {
    $("en" + i).checked = scopeChannels.includes(i);
    $("ch" + i).value = String(scopeGains[i] || 100);
  }
  show("rtmZeroHint", [
    lastZeros.length ? t("rtmDlg.previous", { zeros: zeroSummary(lastZeros) }) : "",
    lastClips.length ? t("rtmDlg.clip", { clips: clipSummary(lastClips) }) : ""
  ].filter(Boolean).join("\n"));
  rtmStatus();
  updateTrigHint();
  renderZero();
  $("rtmDialog").showModal();
}
for (const id of ["btnCfgRtm", "lblRtm", "menuRtmCfg"]) on(id, openRtmDialog);

function zeroError(error) {
  zeroWanted = zeroActive = false;
  const text = t("rtmDlg.failed") + " · " + error;
  log(text, true);
  rtmStatus(text, true);
  renderZero();
}

// Serialize restarts and close so a delayed start cannot outlive the dialog.
function changeZero(wanted) {
  const generation = ++zeroGeneration;
  zeroWanted = wanted;
  zeroActive = false;
  const channels = selectedChannels();
  const start = wanted && validChannels(channels);
  const config = { addr: dialogAddress(), scope_channels: channels, gain: channels.map(ch => +$("ch" + ch).value) };
  renderZero();
  if (wanted) rtmStatus(start ? t("rtmDlg.starting") : t("trig.err"), !start);
  zeroQueue = zeroQueue.then(async () => {
    if (generation !== zeroGeneration) return;
    if (start) await request("scope_zero_start", config);
    else await request("scope_zero_stop");
    if (generation !== zeroGeneration) return;
    zeroActive = start;
    if (start || !wanted) {
      const msg = t(start ? "rtmDlg.active" : "rtmDlg.ended");
      rtmStatus(msg);
      log(msg);
    }
  }).catch(e => {
    if (generation === zeroGeneration) zeroError(e);
  });
  return zeroQueue;
}
function stopZero() {
  return zeroWanted ? changeZero(false) : zeroQueue;
}
on("btnScopeZeroLive", () => changeZero(!zeroWanted));
$("rtmDialog").addEventListener("close", stopZero);
$("scopeAddr").oninput = () => { testedAddr = ""; rtmStatus(); };
for (let i = 1; i <= 4; i++) {
  $("en" + i).onchange = $("ch" + i).onchange = () => {
    updateTrigHint();
    if (zeroWanted) changeZero(true);
    else renderZero();
  };
}
async function testScope(addr) {
  const { idn } = await request("probe_scope", { addr });
  if (!idn?.includes("RTM2054")) throw Error(t("rtmDlg.mismatch") + " · " + idn);
  return idn;
}
on("btnTestRtmDlg", () => work(async () => {
  await stopZero();
  const addr = dialogAddress();
  testedAddr = "";
  rtmStatus(t("rtmDlg.testing"));
  try {
    const idn = await testScope(addr);
    if (!$("rtmDialog").open) return;
    testedAddr = addr;
    const msg = t("rtmDlg.tested", { idn });
    log(msg);
    rtmStatus(msg);
  } catch (e) {
    if (addr === scopeAddr) rtmConnected = false;
    rtmStatus(String(e), true);
    log(String(e), true);
  }
}));
on("applyRtm", () => work(async () => {
  const channels = selectedChannels();
  if (!validChannels(channels)) throw Error(t("trig.err"));
  await stopZero();
  if (!$("rtmDialog").open) return;
  const addr = dialogAddress();
  rtmConnected = addr === testedAddr || (addr === scopeAddr && rtmConnected);
  scopeAddr = localStorage.scopeAddr = addr;
  scopeChannels = channels;
  localStorage.scopeChannels = JSON.stringify(channels);
  for (let i = 1; i <= 4; i++) scopeGains[i] = +$("ch" + i).value;
  localStorage.scopeGains = JSON.stringify(scopeGains);
  $("rtmDialog").close();
  log(t("rtmDlg.applied"));
}));

// ========== 设置菜单与语言切换 ==========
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
  applyFpsMode(fpsMode, false);

  const modeVal = $("mode").value || "3";
  options("mode", [[3, t("opt.mode3")], [0, t("opt.mode0")]], modeVal);
  updateCurModelBadge();
  updateSaveDirHints();
  if ($("port").options.length && $("port").options[0].value === "") $("port").options[0].text = t("opt.portOff");
  if ($("inlinePort")?.options.length && $("inlinePort").options[0].value === "") $("inlinePort").options[0].text = lang === "en" ? "No COM" : "无串口";

  setPhase(currentPhase);
  if (model && view) {
    renderTree(); renderTable(); renderDashboard(true);
  }
  updateTrigHint(); sync();
  if (scopeStage) renderStage(scopeStage, false);
  if (announce) log(t("log.langSwitched"));
}

$("settingsBtn").onclick = ev => {
  ev.stopPropagation();
  $("buildMenu").hidden = $("stopMenu").hidden = true;
  $("settingsMenu").hidden = !$("settingsMenu").hidden;
};
on("menuLangZh", () => { $("settingsMenu").hidden = true; applyLang("zh", true); });
on("menuLangEn", () => { $("settingsMenu").hidden = true; applyLang("en", true); });
on("menuThemeDark", () => { $("settingsMenu").hidden = true; applyTheme("dark"); });
on("menuThemeLight", () => { $("settingsMenu").hidden = true; applyTheme("light"); });
on("menuFpsVsync", () => { $("settingsMenu").hidden = true; applyFpsMode("vsync", true); });
on("menuFps60", () => { $("settingsMenu").hidden = true; applyFpsMode("60hz", true); });
on("menuResetLayout", () => {
  $("settingsMenu").hidden = true;
  layoutMode = localStorage.sgLayout = "2x2";
  maximizedPaneId = null;
  panes = defaultPanesForModel();
  persist(); renderDashboard(false);
  log(t("log.layoutReset"));
});

on("menuHelp", () => { $("settingsMenu").hidden = true; $("helpDialog").showModal(); });
on("menuCheckUpd", async () => {
  $("settingsMenu").hidden = true;
  $("checkUpdDialog").showModal();
  if (running || saving || pending) { show("aboutUpdStatus", "运行或归档期间暂不检查更新"); return; }
  show("aboutUpdStatus", lang === "en" ? "Checking GitHub Releases…" : "正在检查 GitHub Releases…");
  await checkUpdate(false, true);
});
on("menuAuthor", () => {
  $("settingsMenu").hidden = true;
  $("author").showModal();
});
on("btnAboutCheckUpd", async () => {
  if (running || saving || pending) { show("aboutUpdStatus", "运行或归档期间暂不检查更新"); return; }
  show("aboutUpdStatus", lang === "en" ? "Checking GitHub Releases…" : "正在检查 GitHub Releases…");
  await checkUpdate(false, true);
});

// ========== 防呆状态同步 ==========
function sync() {
  const busy = running || saving || pending;
  for (const k of ["open", "install", "retry", "menuDynCfg", "menuRtmCfg", "btnOverview", "btnSaveDir", "btnSaveDirMore", "btnAboutCheckUpd", "chkSaveSg", "chkSaveDyn", "chkSaveScope", "reset", "btnCfgRtm"]) {
    if ($(k)) $(k).disabled = busy;
  }
  $("inlinePort").disabled = $("btnRefreshPortInline").disabled = busy || !!port;
  $("applyDyn").disabled = $("refreshPorts").disabled = busy;
  if ($("rtmDialog").open) syncScopeControls();
  $("connect").disabled = busy;
  $("connect").classList.toggle("is-conn", connected);
  show("connectLabel", connected ? t("btn.disconnect") : t("btn.connect"));
  if ($("btnConnDyn")) {
    $("btnConnDyn").disabled = busy;
    $("btnConnDyn").classList.toggle("is-conn", !!port);
    $("btnConnDyn").textContent = port ? t("btn.disconnect") : t("btn.connect");
  }
  if ($("btnConnRtm")) {
    $("btnConnRtm").disabled = busy;
    $("btnConnRtm").classList.toggle("is-conn", rtmConnected);
    $("btnConnRtm").textContent = rtmConnected ? t("btn.disconnect") : t("btn.connect");
  }
  $("build").disabled = $("buildMore").disabled = busy || !path || !connected;
  $("buildDot").hidden = !(path && model.needs_rebuild);
  $("start").disabled = busy || !loaded;
  $("stop").disabled = (!running && !connected) || saving || stopBusy;
  $("stopMore").disabled = $("stop").disabled;
  if ($("buildMore").disabled) $("buildMenu").hidden = true;
  if ($("stopMore").disabled) $("stopMenu").hidden = true;
  $("readPinned").hidden = !loaded;

  $("stop").classList.toggle("armed", armedStop && running);
  show("stopLabel", armedStop && running ? t("btn.waitStop") : t("btn.stop"));
  $("armBadge").hidden = !(armedStop && running);
  $("menuCancelArm").hidden = !armedStop;
  $("lamp").className = "led" + (running ? " on" : "");

  show("sbModel", model.name);
  $("ledTarget").className = "led" + (connected ? " on" : "");
  $("ledDyn").className = "led" + (port ? (dynLive ? " on" : " warn") : "");
  $("dynDlgLed").className = $("ledDyn").className;
  show("dynDlgState", t(!port ? "dynDlg.off" : dynLive ? "dynDlg.locked" : "dynDlg.open", { port }));
  if (!dynLive) {
    show("dynDlgTq", "—");
    if (!port && !running) show("hudTorque", "—");
  }
  $("ledRtm").className = "led" + (rtmConnected ? " on" : "");
}

async function work(fn) {
  if (pending) return;
  pending = true; sync(); renderTable();
  try { return await fn(); } finally { pending = false; sync(); renderTable(); }
}

// ========== 在线更新 ==========
let updater = null, checkingUpdate = false;
function releaseUpdater() {
  if (updater && typeof updater.close === "function") updater.close().catch(() => {});
  updater = null;
}
$("update").addEventListener("close", () => {
  if ($("update").returnValue !== "installing") releaseUpdater();
});
async function checkUpdate(silent, fromAbout = false) {
  if (checkingUpdate || $("update").open) return;
  checkingUpdate = true;
  try {
    if (!silent) log("检查 GitHub Releases 更新中 …");
    const next = await T.updater.check({ timeout: 12000 });
    if (!next) {
      if (fromAbout) show("aboutUpdStatus", t("log.upToDate"));
      if (!silent) log(t("log.upToDate"));
      return;
    }
    if ($("update").open) { if (typeof next.close === "function") next.close().catch(() => {}); return; }
    releaseUpdater();
    updater = next;
    show("version", t("app.title") + " v" + updater.version);
    show("notes", updater.body || "发现新版本，点击下方按钮自动更新并重启。");
    if (fromAbout && $("checkUpdDialog")) $("checkUpdDialog").close();
    if (!running && !pending && !saving) $("update").showModal();
  } catch (e) {
    if (fromAbout) show("aboutUpdStatus", "检查失败 · " + e);
    if (!silent) log("更新检查失败 · " + e, true);
  } finally { checkingUpdate = false; }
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

// ========== 启动初始化（支持跟随屏幕 / 60 Hz 刷新率控制） ==========
let paintScheduled = false;
let lastPaintMs = 0;
function scheduleFramePaint() {
  if (paintScheduled) return;
  paintScheduled = true;
  const tick = now => {
    if (fpsMode === "60hz" && now - lastPaintMs < 16.2) {
      requestAnimationFrame(tick);
      return;
    }
    paintScheduled = false;
    lastPaintMs = now;
    data = samples;
    updateAllLive(samples.at(-1));
    refreshPlotsNow();
  };
  requestAnimationFrame(tick);
}

async function init() {
  await invoke("trace", { stage: "init" });
  initWindowFrame();
  initTooltips();
  initRecipeCardBindings();
  applyTheme(theme);
  applyLang(lang, false);
  syncSaveChecks();
  syncTimeWinUi();
  initSplitters();
  await fillPorts();
  scannedModels = await invoke("scan_models", { root: null });

  await T.event.listen("drag-state", ({ payload }) => { $("dropOverlay").hidden = !payload; });
  await T.event.listen("file-drop", safe(async ({ payload: dropped }) => {
    if (running || saving || pending) { log("运行或归档中禁止切换模型", true); return; }
    await openModelPath(dropped);
  }));

  await T.event.listen("info", ({ payload }) => log(String(payload), false));
  await T.event.listen("scope_stage", ({ payload }) => renderStage(payload));
  await T.event.listen("scope_zero_live", ({ payload }) => {
    if (!zeroActive || !$("rtmDialog").open) return;
    if (!payload.active) zeroError(payload.error);
    else renderZero(payload.readings);
  });
  await T.event.listen("meter_lost", async () => {
    port = "";
    dynLive = false;
    show("hudTorque", "—");
    sync();
    await fillPorts();
  });

  await T.event.listen("meter_live", ({ payload: m }) => {
    if (!m?.valid || !port) return;
    const wasLive = dynLive;
    dynLive = true;
    if (!wasLive) {
      sync();
      log(`DYN-200 已锁定有效数据帧 (${port}) · 当前扭矩 ${Number.isFinite(m.torque) ? m.torque.toFixed(2) : "—"} N·m`);
    }
    if (!running) {
      show("hudTorque", Number.isFinite(m.torque) ? m.torque.toFixed(2) : "—");
    }
    show("dynDlgTq", Number.isFinite(m.torque) ? m.torque.toFixed(2) : "—");
  });

  await T.event.listen("samples", ({ payload: batch }) => {
    if (!Array.isArray(batch) || !batch.length) return;
    samples.push(...batch);
    const p = batch.at(-1);
    const lock = !(Number.isFinite(p.rpm) && Math.abs(p.rpm) <= 100);
    if (locked !== lock) { locked = lock; sync(); }
    scheduleFramePaint();
  });

  await T.event.listen("armed_triggered", ({ payload: rpm }) => {
    armedStop = false; saving = true; sync();
    log(`转速降至 ${Number(rpm).toFixed(1)} rpm（≤100 rpm），预约安全停机已自动触发`);
  });
  await T.event.listen("fault", ({ payload }) => {
    locked = true;
    if (String(payload).includes("已断开")) {
      connected = loaded = running = saving = armedStop = false; targetAppName = "";
      setPhase("Link Lost");
    }
    sync(); renderTable(); log(payload, true);
  });
  await T.event.listen("saving", () => { saving = true; sync(); setPhase("Saving"); });
  await T.event.listen("saved", ({ payload: r }) => {
    running = saving = armedStop = false; runGainLocked = true;
    sync(); renderTable(); renderTree(); renderPresets();
    if (!r.saved_any) {
      setPhase("Done");
      $("confirmStop").close(); $("retry").hidden = true;
      log("实验已安全停机（本次未勾选保存数据，波形保留在当前画面供查看）");
    } else {
      setPhase(r.errors.length ? "Partial" : "Saved");
      $("confirmStop").close(); $("retry").hidden = !r.errors.length;
      if (r.dir) last = r.dir;
      log((r.errors.length ? r.errors.join(" · ") : "批次已归档") + " · " + r.dir, !!r.errors.length);
      if (r.dir) {
        setTimeout(() => safe(openRunOverview)(r.dir, { autoExportPng: true }), 120);
      }
    }
  });

  const state = await invoke("ready");
  if (state.preview_overview) {
    await openRunOverview(state.preview_overview, { autoExportPng: false });
  } else if (state.preview_model) {
    await openModelPath(state.preview_model);
  } else {
    let opened = false;
    const lastModel = localStorage.sgLastModelPath || "";
    if (lastModel) {
      opened = await openModelPath(lastModel);
      if (!opened) localStorage.removeItem("sgLastModelPath");
    }
    if (!opened) {
      const demoItem = scannedModels.find(m => m.name === "normal_demo" && m.has_meta)
        || scannedModels.find(m => m.name === "ft_demo" && m.has_meta)
        || scannedModels.find(m => m.name === "test_demo" && m.has_meta)
        || scannedModels.find(m => m.has_meta);
      if (demoItem) {
        await openModelPath(demoItem.path);
      } else {
        selectModel(emptyModel());
      }
    }
  }
  setPhase("Idle");
  if (!state.smoke && !state.preview_model) checkUpdate(true);
}

init().catch(async e => {
  log("初始化失败 · " + e, true);
  await invoke("trace", { stage: String(e.stack || e) });
  await invoke("ready");
});

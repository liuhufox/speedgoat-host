# Speedgoat 上位机

面向 Speedgoat 实时目标机（MATLAB R2019a / Simulink Real-Time）半实物电机实验台架的原生桌面总控软件，基于 **Rust + Tauri v2 + WebView2 + 内嵌 uPlot** 构建。

**作者**：高晨皓  
**当前版本**：`v0.5.0`（2026-12-24）

---

## 核心特性

1. **彻底取代 `slrtexplr` 与散落脚本**：内置统一的后台无弹窗 R2019a SLRT 守护内核（`matlab_driver/`），模型目录只需保留 `.slx` 与 `init.m`，不再需要逐个目录维护 `aa / bb / cc / dd / ee / ff / gg` 脚本。
2. **任意模型通用自动解析（BIO + PT）**：纯 Rust 毫秒级解析 Simulink 生成的 `*bio.m` 信号表与 `*pt.m` 可调参数表，自动识别标量（如 PI 模块的 `P`/`I`、Gain、限幅）、一维向量（`1×N`）、二维矩阵（`M×N`）与工作区全局变量。支持全局模糊搜索、`★` 钉选常用参数台、分格数字矩阵编辑与多组命名参数预设一键切换（写入后自动回读校验）。
3. **硬件安全联锁（≤ 100 rpm 停机保护 + 预约自动停机）**：针对互补输出 CPLD 直接停波触发桥臂主动短路过流的风险，运行期实时监测实测机械转速信号；`|n_meas| ≤ 100 rpm` 时点击 `Stop` 立即停机，高于 `100 rpm` 时支持一键预约「等待转速降至 ≤ 100 rpm 自动停机」，仅在确认断开交流与直流母线强电并二次勾选后才允许强制急停。
4. **多源同步采集与自动归档**：
   - **DYN-200 转矩仪**：Rust 原生串口被动只读（`DTR=false, RTS=false`，零写入），支持模式 3（8 字节）与模式 0（6 字节），Modbus CRC16 连续三帧锁定帧头，100 Hz 实时同屏绘制扭矩/转速曲线，按实验轮次自动保存含启动前 2 s 至停机后 0.2 s 尾段的 UTF-8 BOM CSV、JSON 与原始字节流。
   - **R&S RTM2054 示波器**：原生 Raw TCP `5025` 端口直连（免装 NI-VISA），强制 `CHAN:COUP DCL`（DC 1 MΩ）与 `20 MHz` 带宽，支持自定义 1–3 个采集通道（默认 `CH2/3/4`，自动留出闲置通道作 `15 V` 永不自触发源），静止自动测零、模型启动瞬间 `*TRG` 强制录 20 s、无终止符高速二进制块回读，并由纯 Rust 直接生成 MATLAB Level 5 `data.mat`。
   - **Speedgoat File Scope**：停机自动拉取并保存标准 `.mat`；自动识别含 `pwm_adc_sync` 高速 10 kHz IRQ FIFO 的模型并调用完整解包。
5. **同步实时波形与双游标分析**：内嵌 `uPlot` 高性能画布，支持实时滚动监控、批次回放、框选缩放，以及 `A / B` 双游标区间 **`Δt`、`Δy`、`Mean`（稳态均值）、`RMS`（有效值）与 `Pk-Pk`（峰峰值）** 实时统计。
6. **现代 Bento 卡片式工作台与中英双语切换**：采用 12 列可自由编排的现代化圆角卡片画布，支持**圆弧表盘卡**（点击上限数字即可直接修改量程如 `1200 → 1800`）、**数字趋势卡**（含实时微缩趋势线）与**多曲线示波器卡**（数量不限，每张卡片支持叠加多条子波形）。右键任意卡片或点右上角按钮即可自定义显示信号、量程、尺寸、颜色与形态；默认**简体中文**界面，右上角「⚙ 设置 → 语言 / Language」一键实时切换 **简体中文 / English** 与 **深色现代 / 清爽亮色** 双主题。
7. **内置离线模拟台架**：顶部一键切换「离线仿真台架」，无需连接硬件即可体验扫角对齐 → 加速 → 空载 → 突加载 → 减速全流程波形、在线修改速度环 `P/I` 参数观察响应变化及高速禁停拦截。
8. **在线自动更新**：集成 Tauri v2 签名更新器与 NSIS 静默覆盖安装，启动自动检测 GitHub Releases 新版本并一键更新重启。

---

## 安装与使用

- **直接安装（推荐）**：前往本仓库 [Releases](https://github.com/liuhufox/speedgoat-host/releases) 下载 `SpeedgoatHost_0.5.0_x64-setup.exe` 安装运行（仅约 `2 MB`，支持后续在线一键更新）。
- **便携单文件**：也可直接下载单文件 `SpeedgoatHost.exe`（约 `5.6 MB`），拷至任意 Windows 10/11 电脑双击运行。

### 从源码构建

环境要求：Windows 10/11 x64、Rust 稳定版（MSVC）、Edge WebView2 Runtime、真机模式需本机已安装 MATLAB R2019a 与 Speedgoat IO Blockset。

```powershell
# 运行单元测试
cargo test --manifest-path src-tauri/Cargo.toml

# 构建 Release 与 NSIS 安装包
cargo tauri build --bundles nsis
```

## 开源许可

本项目以 MIT 许可证开源；内嵌的 `uPlot` 波形库遵循其原始开源许可证（见 `ui/vendor/uPlot-LICENSE.txt`）。

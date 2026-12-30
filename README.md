<p align="center">
  <img src="build/icon.png" width="72" height="72" alt="Agent Manager" />
</p>

<h1 align="center">Agent Manager</h1>

<p align="center">
  <strong>安全、可逆地清理 DSH / Antigravity / Codex 磁盘占用的 Windows 桌面工具</strong><br />
  先只读统计、再分级审阅、清理前做 SHA-256 校验进隔离区，随时一键原位还原。
</p>

<p align="center">
  <a href="../../releases">下载 Windows 安装包</a> ·
  <a href="#权限与数据流清单">权限与数据流</a> ·
  <a href="#常见问题faq">常见问题</a> ·
  <a href="docs/ARCHITECTURE.md">架构说明</a>
</p>

---

<!-- TODO(v1.0.0): 实机安装验收后，在此处补充 docs/screenshots/overview.png 与 demo.gif 演示图 -->
> **适用对象**：在 Windows 10 / 11（x64）上使用 **DSH（DeepSeek Harness）**、**Antigravity**、**Codex** 等桌面/CLI AI 编程助手，发现 C 盘被缓存、附件、升级残留安装包和历史工作区越塞越满的个人用户。

## 核心能力

### 1. 主功能：可逆的 AI 工具磁盘清理
- **不擅自扫盘**：首次打开会先弹出「快速开箱设置」窗口，让你确认隔离区存放盘符（避开 C 盘）与偏好；只有你点击「开始本机深度扫描」后，软件才会开始只读统计。
- **免手动填路径**：自动识别 `~/.dsh`（含桌面端升级残留安装包）、`~/.gemini`（含 CLI 与全局配置）、`~/.codex`（含微软商店版数据包）以及三端历史记录/规则中引用的工作区与共用运行时缓存。
- **清楚告诉你“能不能删”**：支持按风险级别分类（建议清理 / 待确认 / 已保护）、按类型分组折叠、多维度（建议清理优先 / 修改时间 / 体积 / 重要度）排序与图片/目录预览。
- **看不懂文件用途？三种方式自选**：
  - **免费网页版（默认）**：一键复制脱敏摘要并打开 DeepSeek 网页版，由你自己粘贴提问，本软件不代发请求；
  - **本机 Ollama**：自动探测 `127.0.0.1:11434`，完全离线解读；
  - **自备 API 接口（费用按你的服务商计）**：填写兼容 OpenAI 格式的接口与 Key，直接给出「明确结论 + 大白话原因 + 删除影响」。
- **SHA-256 安全隔离区**：所有低风险清理均先复制到你指定的隔离区并做 SHA-256 双向校验，校验通过后才移出原文件，支持随时一键原位还原（含同名冲突保护）。密钥、凭据、核心配置与运行中数据库默认硬锁定，禁止读取或删除。

### 2. 辅助工具：代理节点稳定性测速（纯只读）
> 针对使用代理访问境外 AI 服务的用户，「节点」指你当前的网络出口/代理链路。
- 检测当前代理拓扑、出口区域、目标站点可达性、连接复用 `HEAD` 连续延迟（RTT）、双连接稳态内存流测速（上限 `4 MB`，不落盘）与长连接保活。
- 将 `403 / 429` 风控限流计入失败率，并把下载速度仅作为参考项（避免低延迟、0 丢包的好节点被误判为不可用）。全程绝不修改系统代理设置。

### 3. 辅助工具：AI 资产健康巡检（纯只读）
> 「AI 资产」指你在本机维护的规则文档（`AGENTS.md`）、技能包（`SKILL.md`）、知识库索引（`INDEX.md`）以及 MCP / 插件 / Hooks 配置。
- 自动检查断链、漏登索引、软链风险、跨端重名与同步时间差，跳过所有 `env` 与密钥字段。
- 调用本机 Ollama 或自备 API 时，可把本地检出的问题按「真故障 / 跨端漂移 / 历史交接与备份误报」归类，并为每类生成可直接复制给对应 Agent 二次核实修正的指令（先确认再改，不擅自改写你的文件）。

---

## 下载与安装（Windows 10 / 11 x64）

1. 前往 **[Releases](../../releases)** 页面，下载 `Agent-Manager-Setup-1.0.0.exe`（简体中文安装向导，支持自选安装路径与标准卸载）。
2. （可选）在 PowerShell 中核对下载文件是否完整未损坏：
   ```powershell
   Get-FileHash "$env:USERPROFILE\Downloads\Agent-Manager-Setup-1.0.0.exe" -Algorithm SHA256
   ```
   > **安全说明**：同一 Release 页面提供的 `SHA-256` 仅用于验证下载文件在传输中未被损坏或替换，**不等同于商业代码签名或第三方构建来源认证**。如果你更在意完全可控，也可以直接从下方源码自行构建运行。

---

## 权限与数据流清单

| 维度 | 具体说明 |
| :--- | :--- |
| **扫描范围** | `~/.dsh`、`~/.gemini`、`~/.codex`、`AppData` 中对应客户端与升级残留、商店版 `Packages`、三端历史记录/规则引用的工作区，以及你手动添加的目录。 |
| **绝不读取 / 修改** | 密钥、凭据文件、配置文件中的 `env` 字段、运行中核心数据库、系统代理注册表。 |
| **默认联网行为** | 无后台驻留、无开机自启、无遥测上报、无自动定时清理。联网仅在你主动点击「节点测速」（会请求目标站点以及 `Cloudflare trace`、`ipapi.co`、`ipinfo.io` 用于出口地区探测，对方可见你的出口 IP）或使用「本机 Ollama 以外的 AI 总结/查探」时触发；默认「去 DeepSeek 网页问」只把脱敏摘要写入剪贴板并打开浏览器，由你手动决定是否发送。 |
| **卸载后残留清理** | 标准卸载程序不会自动删除用户数据以防误丢隔离区里的文件备份。如需彻底清除本机痕迹，卸载后手动删除：<br />1. 配置与缓存：`%APPDATA%\agent-manager`<br />2. 你自定义的隔离区目录（如 `D:\AgentManager_Quarantine`，请先确认里面没有需要还原的文件）。 |

---

## 常见问题（FAQ）

<details>
<summary><b>为什么 Edge 提示「很少人下载」或 Windows SmartScreen 弹出安全警告？</b></summary>

本项目为个人非商用项目，暂未购买昂贵的商业代码签名证书。新发布的未签名 `.exe` 普遍会触发 SmartScreen 提示。
- 如果你信任本仓库源码，可先核对 `SHA-256` 确认下载完整，在 Edge 下载条点击 `...` →「保留」→「显示更多」→「仍然保留」，运行安装器时点击「更多信息」→「仍要运行」。
- 如果你对未签名安装包有顾虑，强烈建议直接按下方步骤从源码本地构建运行。
</details>

<details>
<summary><b>项目是开源的吗？能用在公司或商业产品里吗？</b></summary>

严格来说，本项目采用 `PolyForm Noncommercial 1.0.0`（**source-available / 源码可见、非商用**），**不属于 OSI 认证的开源协议**：允许个人免费使用、学习、修改与非商用分发；未经作者书面许可禁止任何商业用途。
</details>

<details>
<summary><b>需要花钱买 AI API Key 才能用吗？</b></summary>

不需要。磁盘扫描、预览、隔离与还原完全免费且纯本地运行。需要 AI 解读文件时，默认提供免费的「复制脱敏摘要去网页版问」和「本机 Ollama」两种零费用方案；只有你自己填写第三方付费 API Key 时，才会按你自己的服务商账单计费。
</details>

---

## 从源码运行与验证

前置要求：**Windows 10 / 11（x64）**、**Node.js 20+**。

```powershell
# 安装依赖（PowerShell 5.1 如遇策略限制，可用 npm.cmd 替代 npm）
npm ci

# 类型检查 + 编译
npm run typecheck
npm run build

# 自动化回归验证（写入/还原测试仅在系统临时目录执行）
node scripts/verify_v2.mjs
node scripts/verify_v3.mjs

# 启动桌面应用
npm start
```

### 打包 Windows 可执行文件

```powershell
# 免安装版（产物位于 release\win-unpacked\Agent Manager.exe）
npx electron-builder --win dir --config.electronDist=node_modules/electron/dist --config.directories.output=release

# 向导式安装包（如需规避 Win11 Defender EBUSY，同样附加 electronDist 参数）
npm run dist:installer
```

> **国内网络提示**：可参考 `.npmrc.example` 在本地自建 `.npmrc`（已被 `.gitignore` 忽略，请勿提交）。

详细架构与设计取舍见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 许可证

Copyright (c) 2026 sevenshy  
采用 [`PolyForm Noncommercial 1.0.0`](LICENSE) 协议（SPDX: `PolyForm-Noncommercial-1.0.0`，**source-available / 非商用源码可见**）。个人与非商业用途免费使用、学习、修改与分发；商业用途请提前联系作者获取书面授权。

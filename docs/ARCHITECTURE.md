# Agent Manager 架构与关键设计决策

本文档说明 Agent Manager v1.0.0 的分层结构、核心模块与关键设计取舍。

## 1. 进程分层（Electron 35）

| 层级 | 目录 | 职责 |
| --- | --- | --- |
| 渲染进程（UI） | `src/` | React 19 + TypeScript + Tailwind v4 界面渲染与交互状态，运行于沙箱中，无直接文件系统权限 |
| 预加载桥接 | `electron/preload.ts` | 通过 `contextBridge` 暴露最小白名单 IPC 方法给渲染进程 |
| 主进程（本地服务） | `electron/` | 磁盘只读扫描、隔离区安全执行、进程内存监控、节点测速与 AI 资产核查 |

## 2. 核心服务模块

- **扫描器（`electron/scanners/`）**
  - 按客户端拆分：`dshScanner.ts`、`antigravityScanner.ts`、`codexScanner.ts`、`sharedScanner.ts`、`workspaceScanner.ts`。
  - 通过 `electron/scanners/fsUtils.ts` 与 `electron/services/scanCache.ts` 实现只读遍历、白名单校验与增量哈希缓存。
- **安全隔离区（`electron/services/safeFsExecutor.ts`）**
  - 固定协议：检查硬锁定列表 → 复制至隔离区 → 计算并比对 SHA-256 → 原子写入批次清单 → 移除源文件。
  - 还原流程支持同名冲突保护，确保不会静默覆盖现有文件。
- **节点测速（`electron/services/networkAuditor.ts`）**
  - 纯只读探测代理拓扑、出口区域、目标站点可达性、连续 RTT 压测与长连接保活。
- **AI 资产核查（`electron/services/assetHealthAuditor.ts`）**
  - 本地结构核查：扫描磁盘断链、软链状态、知识库索引漏登与跨端时间差。
  - 可选语义通读：仅在用户主动点击时读取文档脱敏摘要并调用本机 Ollama 或导出检查包。
- **用途识别与脱敏（`purposeAnalyzer.ts` / `aiSummaryService.ts`）**
  - 优先离线规则分析；所有外发文本统一经过 `redactSensitiveText` 脱敏处理。

## 3. 关键设计决策（ADR 摘要）

- **ADR-01 · 安全沙箱边界**：固定 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，拒绝在渲染层直连 Node API。
- **ADR-02 · 响应头上限 128KB**：网络探测 `maxHeaderSize` 设为 `131072`，防止部分站点的大响应头触发解析溢出误判。
- **ADR-03 · 连接复用测真实 RTT**：连续延迟压测优先复用连接发轻量 `HEAD`，并单独标注首次握手耗时 `handshakeMs`，避免冷启动扭曲节点表现。
- **ADR-04 · 直观风险色优先于纯黑白极简**：工作台壳层采用暖浅灰中性色，但完整保留低风险绿、中风险琥珀、高风险珊瑚红与文件类型分类色，强化防误删视觉信号。

# Contributing

感谢关注 Agent Manager！在提交 Issue 或 Pull Request 前，请先阅读以下说明。

## 许可证提醒

本项目采用 [`PolyForm Noncommercial 1.0.0`](LICENSE) 协议。你提交的贡献将默认适用同一非商用协议条款。

## 本地开发流程

前置要求：Windows + Node.js 20+。

```powershell
npm ci
npm run typecheck
npm run build
npm start
```

提交 PR 前请确认以下检查通过：

```powershell
npm run typecheck
npm run build
node scripts/verify_v2.mjs
node scripts/verify_v3.mjs
```

> 说明：`verify_v2.mjs` 中的隔离、还原与清空测试仅在系统临时目录（`os.tmpdir()`）执行，不会修改你的真实工作区或用户配置；未安装部分客户端时会自动跳过对应扫描断言。GitHub Actions CI 目前执行 `typecheck`、`build` 与源码/文档路径检查，不包含需要本地运行环境的 `verify_v2.mjs` / `verify_v3.mjs`。

## 提交规范与红线

- **严禁提交敏感信息**：禁止在代码、注释、测试或文档中写入个人路径/用户名、API Key、Token、密码、完整公网 IP 或真实私聊日志。
- **严禁引入不可逆风险**：涉及文件移除的改动必须走 `safeFsExecutor` 隔离区流程并保留 SHA-256 校验。
- **保持变更克制**：单一 PR 聚焦一个清晰问题，避免混入无关格式调整或构建产物（`dist/`、`release/` 等）。

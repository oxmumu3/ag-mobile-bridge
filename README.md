# ag-mobile-bridge

[![GitHub stars](https://img.shields.io/github/stars/oxmumu3/ag-mobile-bridge?style=flat-square&color=eab308)](https://github.com/oxmumu3/ag-mobile-bridge/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![App Store](https://img.shields.io/badge/App%20Store-AG%20Mobile%20Bridge-111?style=flat-square)](https://apps.apple.com/app/ag-mobile-bridge/id6835076436)

<table>
  <tr>
    <td align="center" width="50%"><img src=".github/images/overview-dark.png" alt="工作区会话总览" width="100%"><br><sub>工作区会话实时总览</sub></td>
    <td align="center" width="50%"><img src=".github/images/chat-markdown.png" alt="结构化代码与交互审阅" width="100%"><br><sub>结构化输出与原位续接</sub></td>
  </tr>
</table>

**AG Mobile Bridge** Mac 端本地统一守护桥 — 让你的 iPhone / iPad 原生 App 直连自己电脑上的 Antigravity 会话与工作区，沿用本机工作区和会话记录。

> **iOS / iPadOS App Store 下载**：
> [AG Mobile Bridge on the App Store](https://apps.apple.com/app/ag-mobile-bridge/id6835076436)

---

## 快速开始 / Quick Start

环境要求：**macOS** · **Node.js `>= 22.16.0`** · **Antigravity (`agy`)**

### 最简单：两步免命令行上手 / 2-Step Zero-CLI Setup（推荐）

1. **在电脑端安装并启动守护桥** —— 复制下面这句直接发给电脑上的 Antigravity（中文 / English 任选其一）：
   - **中文：** `请从 https://github.com/oxmumu3/ag-mobile-bridge 把 Mac 守护桥安装到 ~/.local/share/ag-mobile-bridge，运行 install-agent 启动后台常驻服务，再运行 pair 把 6 位配对码和二维码发给我。`
   - **English:** `Install the Mac companion daemon from https://github.com/oxmumu3/ag-mobile-bridge into ~/.local/share/ag-mobile-bridge, run install-agent to start the background service, then run pair and show me the 6-digit PIN and QR code.`
2. **在手机端按引导配对** —— 在 iPhone 上免费下载 [**AG Mobile Bridge**](https://apps.apple.com/app/ag-mobile-bridge/id6835076436)，打开后跟随引导操作：
   - **同 Wi-Fi**：直接输入 Mac 给出的 **6 位数字配对码**（App 会自动发现同一局域网下的 Mac）；
   - **异地 / 跨网**：扫一下 Mac 终端输出的**二维码**，即自动打通后续 Wi-Fi ↔ 5G 切换重连。

### 可选：手动终端命令 / Manual CLI

```bash
# 通过 GitHub 克隆后长期挂载 LaunchAgent（推荐手动安装方式，零额外依赖）
git clone https://github.com/oxmumu3/ag-mobile-bridge ~/.local/share/ag-mobile-bridge
cd ~/.local/share/ag-mobile-bridge
node ./bin/ag-mobile-bridge.mjs install-agent
node ./bin/ag-mobile-bridge.mjs pair

```

---

## 0.9.0 使用说明

维护者为牛村木木山（`oxmumu3`）。

- 默认连接已打开的电脑端工作台实时同步（`desktop_rpc`），关闭桌面应用时自动回落兼容模式（`acp`）；手机端支持会话置顶、归档、重命名、未读标记与删除，以及不打断主任务的旁路快问（`/btw`）与多工作区附加目录（`additionalDirectories`）。
- 支持手机端远程管理本机 CLI（`1.6.x`）已安装插件（`agy plugin`）、MCP 服务（`agy mcp`）、共享 CLI 服务（`agy server`）与历史会话存储瘦身（`agy conversations compact`），并内置可选的电脑防休眠待命开关（`caffeinate`）。
- 默认逐次确认或只读自动放行工具权限，保留已有明确配置。切换较严格的权限策略后，请等当前后台任务结束再继续。
- 桥端只读桌面会话库。检测到桌面记录回退时，请先查看桥接状态目录下的 `mobile-backups`。桥端不会把备份写回原库，也不会强退桌面应用。
- 手机切换网络（同局域网 Wi-Fi / 蜂窝 5G 远程隧道）时，正在执行的任务可以留在 Mac 上，重连后查看结果。Mac 需要保持联网和运行。
- 单个请求上传与内联多模态预算上限为 64 MiB（按最新附件优先分配），支持图片、音视频、PDF 及 Office / OpenDocument 文档（`.xlsx`/`.docx`/`.pptx` 等保留本机路径供工作区工具按页/表读取），并支持无文字纯附件直发。
- 局域网直连与远程隧道可用性取决于网络和配置。本机开启系统 HTTP 代理或隔离启动器时，桥端仅通过 TLS 实测为 `agy` 子进程选择可用本地回环代理，不修改系统网络设置。可选提醒通道（如 `dot-send`、微信 CLI 或自定义 Webhook）缺省时不影响配对和会话。

## 常用命令 / CLI Commands

```bash
node ./bin/ag-mobile-bridge.mjs install-agent     # 注册并启动 macOS LaunchAgent 常驻守护进程（默认端口 58470）
node ./bin/ag-mobile-bridge.mjs pair              # 在终端展示配对二维码与 6 位 PIN
node ./bin/ag-mobile-bridge.mjs doctor            # 自检守护桥在线状态、隧道连通性与 Antigravity 工作区读取情况
node ./bin/ag-mobile-bridge.mjs serve             # 前台直接运行守护服务（便于调试）
node ./bin/ag-mobile-bridge.mjs uninstall-agent   # 卸载并停止 macOS LaunchAgent
```

### 可选环境变量 / Optional Environment Variables

- `AG_MOBILE_STATE_DIR`：自定义运行状态与日志目录（默认 `~/.gemini/ag-mobile-bridge`）
- `AG_MOBILE_LAUNCH_LABEL`：自定义 macOS LaunchAgent Label（默认 `dev.agmobile.bridge`）
- `AG_MOBILE_UPSTREAM_PROXY` / `AG_ISOLATED_LAUNCHER_APP`：可选传给 `agy acp` 的本地隔离出口代理

---

## 测试 / Development

```bash
npm test
```

---

## 更新日志、问题反馈与支持

- **发布记录**：查看 [GitHub Releases](https://github.com/oxmumu3/ag-mobile-bridge/releases)
- **问题排查与功能建议**：欢迎附环境版本与最小复现到 [GitHub Issues](https://github.com/oxmumu3/ag-mobile-bridge/issues) 留言
- **收藏关注**：如果这个项目帮到了你，欢迎点右上角 **Star** 收藏，方便后续追踪更新

## 开源协议 / License

[MIT](./LICENSE) © 2026 TECHBOOKS LTD

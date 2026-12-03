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

**AG Mobile Bridge** Mac 端本地统一守护桥 — 让你的 iPhone / iPad 原生 App 直连自己电脑上的 Antigravity 会话与工作区，**零第三方云端中转、零会话分叉**。

> **iOS / iPadOS App Store 下载**：
> [AG Mobile Bridge on the App Store](https://apps.apple.com/app/ag-mobile-bridge/id6835076436)

---

## 快速开始 / Quick Start

环境要求：**macOS** · **Node.js `>= 22`** · **Antigravity (`agy`)**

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

# 若已发布至 npmjs，也可直接使用 npx：
# npx ag-mobile-bridge install-agent && npx ag-mobile-bridge pair
```

---

## 核心特性 / Features

- **桌面原会话直续（零分叉副本）**：手机端发出的指令直接落入 Mac 原生会话，锁屏、后台挂机或切 5G 均由 Mac 本地后台续跑不断连。
- **「待确认」全交互卡片**：在手机端直接审阅并回复桌面提问（支持单选 / 多选 / 推荐标记 / 自定义补充）、放行关键工具授权，以及确认实施计划继续执行。
- **双路自愈直连（Wi-Fi mDNS + 5G 加密隧道）**：在家自动走毫秒级局域网 `.local` / Bonjour 寻址；外出切换 5G 时通过 Cloudflare Quick Tunnel / Tailscale Funnel 与 E2EE 端到端加密信标自动自愈连接。
- **ETag `304` 零重解码增量缓存**：列表与对话详情支持 `If-None-Match` 缓存，弱网与 5G 环境下极速响应、省电省流量。
- **隐私零上传**：代码、对话历史与配对凭据均只保存在你自己的 Mac 与 iPhone 钥匙串中，不经过任何自建云端服务器。

---

## 常用命令 / CLI Commands

```bash
ag-mobile-bridge install-agent     # 注册并启动 macOS LaunchAgent 常驻守护进程（默认端口 58470）
ag-mobile-bridge pair              # 在终端展示配对二维码与 6 位 PIN
ag-mobile-bridge doctor            # 自检守护桥在线状态、隧道连通性与 Antigravity 工作区读取情况
ag-mobile-bridge serve             # 前台直接运行守护服务（便于调试）
ag-mobile-bridge uninstall-agent   # 卸载并停止 macOS LaunchAgent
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

- **更新日志与安装包**：查看 [GitHub Releases](https://github.com/oxmumu3/ag-mobile-bridge/releases)
- **问题排查与功能建议**：欢迎附环境版本与最小复现到 [GitHub Issues](https://github.com/oxmumu3/ag-mobile-bridge/issues) 留言
- **收藏关注**：如果这个项目帮到了你，欢迎点右上角 **Star** 收藏，方便后续追踪更新

## oxmumu3 · DSH 生态开源矩阵

| 项目 | 定位 | 核心能力 |
| :--- | :--- | :--- |
| **DSH Dot（桌面 + 手机桥）** | [`oxmumu3/dsh-project-companion`](https://github.com/oxmumu3/dsh-project-companion) | 私人参谋与项目助手：今天首屏、原生会话推进、微信/iOS/Android 全端同步 |
| **发现好插件** | [`oxmumu3/dsh-plugin-finder`](https://github.com/oxmumu3/dsh-plugin-finder) | 按任务目标拼装 14,000+ 社区插件，缺口自动带避坑经验进创造模式补齐 |
| **Dot 记忆总线** | [`oxmumu3/dot-memory`](https://github.com/oxmumu3/dot-memory) | 跨 6 端本机 Agent（Claude/Codex/Antigravity/DSH 等）共享 4KB 活体记忆与实体 Wiki |
| **乐乐家庭助手** | [`oxmumu3/dsh-family-assistant`](https://github.com/oxmumu3/dsh-family-assistant) | 让爸妈在微信里各自拥有专属助手，统一工作台看顾提醒与每日简报 |
| **AI 分身工作台** | [`oxmumu3/ai-twin-starter`](https://github.com/oxmumu3/ai-twin-starter) | 把本机项目与经验提炼成可控数字分身，支持网页扫码体验与敏感越权拦截 |
| **顺带私教** | [`oxmumu3/dsh-incidental-learn`](https://github.com/oxmumu3/dsh-incidental-learn) | 平时干活不打断，只在关键决策点顺手沉淀可复盘的经验手账 |
| **iPhone 系统能力 MCP** | [`oxmumu3/dot-iphone-mcp`](https://github.com/oxmumu3/dot-iphone-mcp) | 零中心服务器让电脑 AI Agent 直连 iPhone 日历/提醒/健康/捷径与灵动岛审批 |
| **DSH 插件避坑经验库** | [`oxmumu3/dsh-plugin-lessons`](https://github.com/oxmumu3/dsh-plugin-lessons) | 公开可核对的 DeepSeek Harness 插件踩坑记录与最佳实践速查库 |
| **DSH 生态精选与客观雷达** | [`oxmumu3/dsh-ecosystem-feed`](https://github.com/oxmumu3/dsh-ecosystem-feed) | 每日自动刷新的 DeepSeek Harness 生态快照与社区精选公共信源 |

---
## 开源协议 / License

[MIT](./LICENSE) © 2026 TECHBOOKS LTD

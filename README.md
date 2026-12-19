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

## 0.8.2 使用说明

维护者为牛村木木山（`oxmumu3`）。

- **双引擎实时同步（默认 `desktop_rpc`）**：当本机运行 Antigravity Desktop（`hub_*.json` / `ls_*.json`，严格排除 `cli_*.json` 与 `subclientType: "cli"`）时，默认通过回环地址 `127.0.0.1` ConnectRPC 直连实时同步会话，无需重开桌面端；桌面端未运行或发生瞬态故障时自动熔断并无感回落标准 `agy acp` 兼容模式，也可随时通过 `set-engine` 或客户端设置页一键切回 `acp`。
- **即时回执与幂等去重**：`session/prompt` 在被引擎受理后立即下发 `ag/prompt_accepted`，并在 `GET /api/sessions/:id` 暴露 `inFlightClientMessageId` 与 `acceptedClientMessageIds`，彻底消除弱网断流导致的「发送结果待核对」误报堆积。
- **双端置顶与归档实时同步（`annotations/*.pbtxt` + `UpdateConversation`）**：只读解析 `~/.gemini/antigravity/annotations/*.pbtxt` 中的 `pinned`、`archived` 与自定义 `title`，确保置顶活跃会话不会被 `limit` 裁掉且已归档会话不挤占工作区计数；新增 `POST /api/sessions/:id/annotations` 直调桌面端官方 `product.v1.ConversationService/UpdateConversation`（桌面端未运行时返回 `503`，绝不私写磁盘文件）。
- **工作区与 Git 接口**：新增受家目录白名单与敏感文件拦截保护的 `GET /api/sessions/:id/files/search`、`GET /api/sessions/:id/files/tree`、`GET /api/sessions/:id/slash-commands`、`POST /api/sessions/:id/git/commit` 与 `POST /api/sessions/:id/git/push`（严禁 `--force`，拒绝分离 HEAD）。
- **子任务聚合与上下文遥测**：从只读 SQLite `parent_conversation_id` 聚合 `subagents[]` 状态，并在桌面 RPC 轮询与 ACP 流中同步 `turnUsage` 与 `ask_question` 交互请求。
- 默认逐次确认工具权限，保留已有明确配置。切换较严格的权限策略后，请等当前后台任务结束再继续。
- 桥端只读桌面会话库。检测到桌面记录回退时，请先查看桥接状态目录下的 `mobile-backups`。桥端不会把备份写回原库，也不会强退桌面应用。
- 手机切换网络时，正在执行的任务可以留在 Mac 上，重连后查看结果。Mac 需要保持联网和运行。
- 每个请求内联附件合计最多 15 MiB。超出预算或客户端能力不匹配时，保留本机文件引用。上传的文件保留在 Mac 的状态目录中，供历史记录引用。
- 局域网直连与远程隧道可用性取决于网络和配置。远程模式可能使用第三方隧道与信标服务。请妥善保管配对码、二维码和配置文件。
- 可选环境变量 `AG_MOBILE_PROXY_MODE=direct` 仅影响子进程，`AG_MOBILE_EXCLUDE_NODES` 为逗号分隔的跳过节点名。微信提醒需要另行安装兼容的命令行程序，可用 `AG_MOBILE_WECHAT_BIN` 指定路径，缺省时不影响配对和会话。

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

## Acknowledgments & Design Inspiration

The architecture and interaction design of `ag-mobile-bridge` v0.8.2 benefited from clean-room design inspiration drawn from the following MIT-licensed open-source projects (zero source code copied; implemented independently in this repository):

- **Multigravity** (`GHSaiMo/antigravity-mobile`, MIT License) — live Desktop ConnectRPC discovery concepts and real-time sync patterns.
- **Porta** (`L1M80/porta`, MIT License) — disk-only conversation warm-loading and ConnectRPC interaction modeling concepts.
- **Sozoro** (MIT License) — mobile companion ergonomics for workspace navigation and turn telemetry.
- **Coucou** (MIT License) — lightweight context indicator and status summary presentation ideas.

See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for directly vendored third-party libraries.

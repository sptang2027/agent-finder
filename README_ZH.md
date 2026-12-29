<div align="center">
  <h1>agent-finder</h1>
  <p><b>面向 AI 编程智能体的时间轴导航与全文检索插件 — 已完整支持 Antigravity 桌面版 + Codex 桌面版（<code>/Applications/ChatGPT.app</code>）+ DeepSeek Harness 桌面版（<code>/Applications/DeepSeek Harness.app</code>）。</b></p>
  <p>右侧边缘悬停鱼眼时间轴、压缩前完整历史找回、同项目跨对话全文检索，内置 4 套统一外观（阿波罗 / 薄荷 / 晴空 / 系统）。<br>零外部依赖 · 零改包保签名 · 纯本机只读零上传。</p>
  <p>
    <a href="./README.md">English</a> ·
    <a href="./README_ZH.md"><b>简体中文</b></a>
  </p>
  <p>
    <a href="#安装方式">安装</a> ·
    <a href="#架构与多端规划">架构与规划</a> ·
    <a href="#隐私与安全">隐私与安全</a> ·
    <a href="#与-agy-plus--agent-mark-无缝共存">AGY Plus / agent-mark 共存</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/theme-apollo.png" alt="agent-finder — 阿波罗主题搜索浮层预览" width="100%" />
  <br />
  <sub><em>阿波罗主题预览（纯虚构演示数据）：当前对话全文检索、关键词高亮、标星筛选与底部主题/语言/快捷键快捷设置。</em></sub>
</p>

---

## 界面与多主题实景预览

右键点击底栏「检索 / Find」按钮或直接点击搜索浮层底栏标签，即可在 **4 套统一外观**（**阿波罗**、**薄荷**、**晴空**、**系统**，默认「阿波罗」）之间切换；选定任一套后，底栏检索按钮、搜索浮层与右侧时间轴会同步保持一致。以下截图均使用纯虚构演示数据渲染，不含任何个人项目与隐私信息：

### 4 套统一外观

#### 1. 阿波罗（Apollo · 默认）— 当前对话检索
暖银灰控制台质感与高对比度琥珀关键词高亮，支持标星筛选与快捷键一键重录。

![agent-finder 阿波罗主题](./docs/screenshots/theme-apollo.png)

#### 2. 薄荷（Mint）— 同项目跨对话历史
奶油纸底色 + 鼠尾草绿强调色，跨会话聚合同一项目里的提问、链接与媒体文件。

![agent-finder 薄荷主题](./docs/screenshots/theme-mint.png)

#### 3. 晴空（Sky）— 当前对话检索
象牙白纸底 + 钴蓝与暖橙强调色，与阿波罗、薄荷采用同一搜索浮层构图，方便横向对比配色。

![agent-finder 晴空主题](./docs/screenshots/theme-sky.png)

#### 4. 系统（System · 浅/深色自适应）
清爽通透的系统原生质感，自动跟随宿主浅/深色模式切换；下图为浅色模式展示效果。

![agent-finder 系统浅色主题](./docs/screenshots/theme-glass.png)

### 右侧边缘鱼眼时间轴与 4 色块独立设置菜单
鼠标靠近右侧边缘唤出 Dock 式鱼眼放大时间轴与悬停预览气泡，右下角 `🔍 | 检索` 竖杠胶囊右键展开全新 4 色块外观菜单（阿波罗 / 薄荷 / 晴空 / 系统）。

![agent-finder 鱼眼时间轴与 4 色块独立设置菜单](./docs/screenshots/fisheye-timeline.png)

---

## 核心功能

长对话里聊过的关键结论、链接和截图，往往在上下文压缩后或切到同项目其他窗口时很难找回。**agent-finder** 借鉴 [voyager-crew/voyager](https://github.com/voyager-crew/voyager) 的「核心原语 / 通用界面 / 宿主适配器」分层架构，专为 AI 编程智能体提供秒级定位与检索体验：

| 功能 | 解决什么问题 | 核心亮点 |
| --- | --- | --- |
| **右侧边缘鱼眼时间轴** | 长对话翻页找不到历史提问 | 平时隐形零打扰，鼠标靠右边缘显现；macOS Dock 鱼眼凸起波形动效、悬停预览、右键/长按标星、一键回到底部 |
| **当前对话与压缩前检索** | `/compact` 压缩后页面只剩摘要 | 空格多词 AND 模糊匹配，直接只读读取本机 SQLite 中的**压缩前完整历史**，支持关键词高亮与自动翻页定位 |
| **同项目跨对话检索** | 记不清某条链接、截图或报错在哪个窗口 | 一键切换「同项目历史」页签，聚合同一 Git 仓库/工作区的往期对话；支持 `全部 / 我的提问 / 链接 URL / 图片与文件 / 仅看标星` |
| **独立设置、多主题与零阻尼自由拖拽** | 不依赖任何其他插件即可完整使用 | 右键点击「检索 / Find」按钮（或使用搜索浮层页脚胶囊）即可切换 **4 套统一外观（阿波罗 / 薄荷 / 晴空 / 系统，默认阿波罗）**、语言（`自动 / 中文 / EN`）、右侧时间轴显隐与自定义快捷键（默认 `⌘⇧K`）；「检索 / Find」按钮内置零阻尼纯跟手拖拽，支持底栏换位、纵向拉脱全屏自由摆放与拖回底栏磁吸归位 |
| **零改包与无感共存** | 改包破坏签名导致「已损坏」 | 全程不修改 `/Applications/Antigravity.app`、`/Applications/ChatGPT.app` 与 `/Applications/DeepSeek Harness.app`；同一个后台守护进程自动同时守护三大桌面端，通过共享冷启动锁（`antigravity-cdp-relaunch-desktop.lock` / `agent-cdp-relaunch-codex.lock` / `agent-cdp-relaunch-dsh.lock`）与 **AGY Plus / agent-mark** 无缝共存 |

---

## 架构与多端规划

参考 Voyager 的插件化分层思路，通用能力与客户端适配彻底解耦：

```text
agent-finder/
├── src/
│   ├── core/search-engine.js          # 跨客户端通用搜索、排序、高亮、URL 提取与本地存储
│   ├── ui/finder-ui.js                # 通用 Shadow DOM 鱼眼时间轴、搜索浮层与独立设置菜单
│   └── adapters/
│       ├── antigravity/               # Antigravity 桌面版适配器（CDP + 本机只读 SQLite）
│       │   ├── overlay-entry.js       # 独立 window.__agentFinder* 运行入口
│       │   ├── proto-reader.mjs       # 精简只读 Protobuf 解析器
│       │   ├── history-collector.mjs  # 同项目与压缩前历史采集器
│       │   ├── relaunch-lock.mjs      # 跨进程防双重启协调锁（Antigravity + Codex + DSH）
│       │   ├── apps.mjs / targets.mjs # 进程树归属、回环白名单与页面内执行期 Origin 守卫
│       │   └── cdp-daemon.mjs / cli.mjs
│       ├── codex/                     # Codex 桌面版（/Applications/ChatGPT.app）适配器
│       │   ├── app.mjs                # 应用识别、严格进程前缀校验与 DevToolsActivePort 探测
│       │   ├── targets.mjs            # app://-/ target 白名单与执行期 Origin 守卫
│       │   ├── history-collector.mjs  # 严格只读 state_5 / thread_history_1 SQLite + JSONL 降级采集
│       │   └── overlay-entry.js       # Codex DOM 适配、线程跳转与 agent-mark 自动联动
│       └── dsh/                       # DeepSeek Harness 桌面版（/Applications/DeepSeek Harness.app）适配器
│           ├── app.mjs                # 应用识别、含空格严格进程校验与 DevToolsActivePort 探测
│           ├── targets.mjs            # dsh-app://app/ target 白名单与执行期 Origin 守卫
│           ├── history-collector.mjs  # 严格只读 zstd 多帧 ~/.dsh/sessions 历史采集
│           └── overlay-entry.js       # DSH DOM 适配、宿主划词层避让与 agent-mark 自动联动
├── tools/build.mjs                    # 零依赖三端构建脚本（支持 --check SHA256 校验）
├── mac/                               # LaunchAgent 与安装 / 更新 / 卸载脚本
└── tests/                             # Node.js 22 原生回归测试
```

| 适配客户端 | 当前状态 | 说明 |
| --- | --- | --- |
| **Antigravity 桌面版**（macOS） | ✅ 已可用 | 零改包事件驱动 CDP + 只读 SQLite 历史 |
| **Codex 桌面版**（`/Applications/ChatGPT.app`，macOS） | ✅ 已可用 | 零改包直通 CDP（`DevToolsActivePort` + `app://-/`）+ 只读 SQLite/JSONL 历史、自动展开折叠过程栏定位与跨对话跳转 |
| **DeepSeek Harness 桌面版**（`/Applications/DeepSeek Harness.app`，macOS） | ✅ 已可用 | 零改包直通 CDP（`DevToolsActivePort` + `dsh-app://app/`）+ 严格只读 zstd `~/.dsh/sessions` 历史与跨对话跳转 |
| **Claude Code** | 🔜 规划中 | 后续适配目标，复用同一套 `core` 与 `ui` 原语 |

---

## 隐私与安全

- **纯本机只读**：严格以只读方式读取 Antigravity（`~/.gemini/antigravity/conversations/*.db`）、Codex（`~/.codex/state_5.sqlite`、`~/.codex/thread_history_1.sqlite`、`~/.codex/sessions/**/*.jsonl`）与 DeepSeek Harness（`~/.dsh/sessions/*/*/session.v4.jsonl.zstd`），绝不对 `~/.codex/` 或 `~/.dsh/` 执行任何写操作、不联网、无统计上报。
- **回环 + 进程树 + 页面内 Origin 三重校验**：CDP 调试端口仅绑定 `127.0.0.1` 并校验进程树归属；注入载荷顶部自带执行期 `location` 守卫（Antigravity 仅放行 `file:`/`vscode-file:`/`vscode-webview:`/回环；Codex 仅放行 `app://-/`；DeepSeek Harness 仅放行 `dsh-app://app/`），任何外部域名零注入；推送历史前校验 Origin 与随机文档令牌。
- **零外部依赖**：纯 Node.js 22+ 原生实现（建议 Node.js 22.15+ 以同时启用内置 `node:sqlite` 与 `zlib.zstdDecompressSync`）。

---

## 安装方式

- **系统要求**：macOS 13+、Node.js 22+（推荐 22.15+）、已安装 **Antigravity Desktop**（`Antigravity.app`）、**Codex Desktop**（`/Applications/ChatGPT.app`，Bundle ID `com.openai.codex`）或 **DeepSeek Harness Desktop**（`/Applications/DeepSeek Harness.app`，Bundle ID `com.deepseek.dsh`）任一客户端即可安装

### 方式一：命令行安装

```bash
cd ~
git clone https://github.com/sptang2027/agent-finder.git
cd agent-finder
chmod +x mac/install.sh Install-Agent-Finder.command Update-Agent-Finder.command Uninstall-Agent-Finder.command
./mac/install.sh
```

> 请克隆到主目录下的固定位置（不要放 `/tmp`），开机自启服务会直接引用该目录。

### 方式二：双击安装
双击根目录 **`Install-Agent-Finder.command`**（如提示「来自身份不明的开发者」，右键 → 打开）。

### 方式三：交给 AI Agent 安装
把本仓库地址发给 Claude Code、Codex、Cursor 或 Antigravity：

> 帮我安装 https://github.com/sptang2027/agent-finder ，按仓库里的 `AGENTS.md` 执行即可。

### 冷启动自动重开一次属正常现象
受 macOS「不可能三角」（零改包保签名、保留原图标、冷启动不重开最多满足两项）限制，本工具优先保住原厂签名与原图标；点原图标冷启动时，后台守护会在 3~10 秒内自动带 `--remote-debugging-port=0` 重开一次并注入检索插件。

---

## 与 AGY Plus / agent-mark 无缝共存

如果你同时安装了独立长文批注插件 [agent-mark](https://github.com/sptang2027/agent-mark) 或 [AGY Plus](https://github.com/sptang2027/agy-plus)（中英文切换与额度上下文双环）：

- **共享防双重启锁**：各插件共同遵守 `antigravity-cdp-relaunch-desktop.lock`（Antigravity）、`agent-cdp-relaunch-codex.lock`（Codex）与 `agent-cdp-relaunch-dsh.lock`（DeepSeek Harness），冷启动绝不会把 App 重启两次；Codex 与 DeepSeek Harness 优雅退出失败或超时绝不强发 `SIGTERM`，保护未保存内容。
- **零阻尼自包含拖拽与共享底栏协议**：`检索 / Find` 按钮自带零阻尼纯跟手拖拽状态机（单独安装即可底栏换位、纵向拉脱全屏自由摆放、拖回底栏磁吸归位），通过 `data-agent-dock-id="nav"`、`data-agent-self-drag="1"` 与共享键 `agentDockOrderV1` / `agent-dock:sync` 事件与同底栏的 `中 / EN` 拨片、`额度双环` 等兄弟微件无缝协同排序。
- **全局命名空间完全隔离**：`agent-finder` 仅使用 `window.__agentFinder*`，界面根节点挂 `data-agent-finder-ui="1"` 与 `data-ag-zh-ui="1"`，不会被汉化引擎误改。
- **自动联动长文批注**：优先接入 `agent-mark` 的 `window.__agentMarkBridge`（向下兼容旧版 `window.__agAnnotatorBridge`），搜索结果卡自动显示「加批注 / 加入便签」，定位与提取同时兼容跳过 `[data-agent-mark-raw-hidden="1"]` 与 `[data-ag-annot-raw-hidden="1"]`；未安装批注插件时自动隐藏，界面保持干净。
- **星标与快捷键无缝继承**：继续沿用 `agNavStarsV1` 与 `agNavShortcutV1` 本地存储键，从旧版 AGY Plus 迁移过来的收藏与快捷键直接生效。

---

## 常用命令与开发

| 操作 | 命令 | 双击脚本 |
| --- | --- | --- |
| 只读查看状态 | `node mac/bin/agent-finder.js --status` | — |
| 安装 | `./mac/install.sh` | `Install-Agent-Finder.command` |
| 更新 | `./mac/update.sh` | `Update-Agent-Finder.command` |
| 卸载 | `./mac/uninstall.sh` | `Uninstall-Agent-Finder.command` |
| 检查服务 | `launchctl list \| grep agent-finder` | — |

```bash
node tools/build.mjs                               # 编译 mac/bin/overlay.generated.mjs
node tools/build.mjs --check                       # 校验构建产物与源码同步
node --test --test-timeout=30000 tests/*.test.mjs  # 运行全部测试
```

## 同系列独立工具（按需选用）

以下工具均为独立开源仓库，可按需单独安装，也能无缝搭配使用：

| 工具 | 解决什么问题 |
| --- | --- |
| [**agy-region-unblock**](https://github.com/sptang2027/agy-region-unblock) | 解除 Antigravity 地区限制（`403`/`400`）与免 TUN 智能代理分流 |
| [**agy-plus**](https://github.com/sptang2027/agy-plus) | **Monitor（监控）** — Antigravity 额度与上下文双环监测、API 花费/预算追踪与 `/compact` 提醒 |
| **agent-finder**（当前仓库） | **Find（检索）** — 右侧鱼眼时间轴与同项目跨对话全文秒搜 |
| [**agent-mark**](https://github.com/sptang2027/agent-mark) | **Mark（批注）** — 跨桌面端 AI 长文零遮挡划词、逐段与原生语音批注 |
| [**seen-it**](https://github.com/sptang2027/seen-it) | **Remember（记资料）** — 本地记住看过的视频、链接与文档，防重读省 Token |
| [**pass-on**](https://github.com/sptang2027/pass-on) | **Relay（换窗接力）** — 长对话一键热交接开新窗与跨项目轻量工作记忆 |

## 致谢与许可

- 交互与多端分层架构灵感来自 [voyager-crew/voyager](https://github.com/voyager-crew/voyager)。
- 配套增强套件：[sptang2027/agy-plus](https://github.com/sptang2027/agy-plus)。
- 采用 [MIT 协议](./LICENSE) 开源；非官方社区项目，与 Google 无关。

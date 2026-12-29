<div align="center">
  <h1>agent-finder</h1>
  <p><b>Timeline navigation &amp; full-text search for AI coding agents — supporting Antigravity Desktop, Codex Desktop &amp; DeepSeek Harness Desktop.</b></p>
  <p>Edge-reveal Dock fisheye timeline, pre-compact history recovery, cross-conversation project search — 4 unified themes (Apollo, Mint, Sky, System).<br>Zero dependencies. Zero app patching. 100% local &amp; read-only.</p>
  <p>
    <a href="./README.md"><b>English</b></a> ·
    <a href="./README_ZH.md">简体中文</a>
  </p>
  <p>
    <a href="#install">Install</a> ·
    <a href="#architecture--roadmap">Architecture &amp; Roadmap</a> ·
    <a href="#privacy">Privacy</a> ·
    <a href="#works-great-with-agy-plus--agent-mark">AGY Plus &amp; agent-mark</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/theme-apollo.png" alt="agent-finder — Apollo theme search overlay preview" width="100%" />
  <br />
  <sub><em>Apollo theme preview (synthetic demo data): instant full-text search with keyword highlights, starred filter, and inline theme/language/shortcut controls.</em></sub>
</p>

---

## UI &amp; Theme Showcase

Right-click the `Find` pill or click the search modal footer to switch between **4 unified visual themes**: **Apollo** (default), **Mint**, **Sky**, and **System** (light/dark adaptive). Selecting any theme keeps the bottom `Find` button, search overlay, and right-edge timeline synced to the same look. All screenshots below use purely synthetic demo data with zero personal information.

### 4 Unified Visual Themes

#### 1. Apollo (Default) — Current Chat Search
Warm silver-gray instrument styling with amber keyword highlights and compact bottom controls.

![agent-finder Apollo theme](./docs/screenshots/theme-apollo.png)

#### 2. Mint — Cross-Conversation Project History
Cream paper palette with sage green accents, browsing aggregated history across conversations in the same workspace.

![agent-finder Mint theme](./docs/screenshots/theme-mint.png)

#### 3. Sky — Current Chat Search
Ivory paper styling with cobalt blue and warm orange accents, matching the exact same search overlay layout for direct comparison.

![agent-finder Sky theme](./docs/screenshots/theme-sky.png)

#### 4. System (Light / Dark Adaptive)
Clean translucent system aesthetic that automatically adapts to light or dark host themes (shown in light mode below).

![agent-finder System theme](./docs/screenshots/theme-glass.png)

### Edge Fisheye Timeline &amp; 4-Swatch Settings Menu
Hovering the right edge reveals the Dock-style fisheye timeline with preview bubble, alongside the bottom `🔍 | 检索` capsule and standalone right-click 4-theme swatch menu (Apollo / Mint / Sky / System).

![agent-finder edge fisheye timeline and 4-swatch settings menu](./docs/screenshots/fisheye-timeline.png)

---

## Why agent-finder?

Long coding-agent threads get unwieldy fast. Important decisions, links, and screenshots vanish after context compaction or sit buried in another conversation of the same repository.

**agent-finder** brings calm, instant navigation to AI coding agents — inspired by [voyager-crew/voyager](https://github.com/voyager-crew/voyager)'s clean separation between core primitives, shared UI, and per-host adapters.

| Feature | What it solves | Highlights |
| --- | --- | --- |
| **Edge-Reveal Fisheye Timeline** | Losing track of earlier prompts in long sessions | Minimal ticks on the right edge with macOS Dock-style fisheye magnification, hover preview, right-click/long-press starring, and jump-to-bottom |
| **Full-Text &amp; Pre-Compact Search** | `/compact` hides earlier turns from the DOM | Instant multi-word AND search across the current chat **including pre-compact messages** read locally from SQLite, with keyword highlight &amp; auto-scroll |
| **Cross-Conversation Project Search** | Remembering which thread discussed a URL, file, or error | One tab searches past conversations belonging to the **same Git repo / workspace**; filter by `All`, `My Prompts`, `URLs`, `Media & Files`, or `Starred` |
| **Standalone Settings, Themes &amp; Free Drag** | Works completely on its own with no companion plugin required | Right-click the `Find` pill (or use the modal footer) to switch **4 unified themes (Apollo / Mint / Sky / System, default Apollo)**, plus language (`Auto / 中文 / EN`), side timeline toggle, and custom shortcut (default `⌘⇧K`). Drag the `Find` pill with zero-damping 1:1 tracking to reorder in the composer dock, pull vertically to float anywhere on screen, or drag back to snap into the dock |
| **Zero-Patch &amp; Coexistence** | Patching `app.asar` breaks macOS code signatures | Never modifies `/Applications/Antigravity.app`, `/Applications/ChatGPT.app`, or `/Applications/DeepSeek Harness.app`; one background daemon watches all three clients in parallel and coordinates cold-start relaunch via shared lock files (`antigravity-cdp-relaunch-desktop.lock`, `agent-cdp-relaunch-codex.lock` &amp; `agent-cdp-relaunch-dsh.lock`) so it runs cleanly alongside **AGY Plus** &amp; **agent-mark** |

---

## Architecture &amp; Roadmap

Inspired by Voyager's modular design, `agent-finder` separates reusable search/timeline primitives from host-specific adapters:

```text
agent-finder/
├── src/
│   ├── core/search-engine.js          # Pure search, ranking, highlight, URL extraction & stores
│   ├── ui/finder-ui.js                # Shared Shadow-DOM fisheye timeline, modal & settings menu
│   └── adapters/
│       ├── antigravity/               # Antigravity Desktop adapter (CDP + local read-only SQLite)
│       │   ├── overlay-entry.js       # Isolated window.__agentFinder* runtime
│       │   ├── proto-reader.mjs       # Minimal read-only Protobuf reader
│       │   ├── history-collector.mjs  # Same-project & pre-compact SQLite collector
│       │   ├── relaunch-lock.mjs      # Shared cold-start locks (Antigravity + Codex + DSH)
│       │   ├── apps.mjs / targets.mjs # Process-tree, loopback & runtime origin guards
│       │   └── cdp-daemon.mjs / cli.mjs
│       ├── codex/                     # Codex Desktop (/Applications/ChatGPT.app) adapter
│       │   ├── app.mjs                # Bundle, strict process & DevToolsActivePort discovery
│       │   ├── targets.mjs            # app://-/ target allowlist & runtime origin guard
│       │   ├── history-collector.mjs  # Read-only state_5 / thread_history_1 SQLite + JSONL fallback
│       │   └── overlay-entry.js       # Codex DOM adapter, thread switching & agent-mark bridge
│       └── dsh/                       # DeepSeek Harness Desktop (/Applications/DeepSeek Harness.app) adapter
│           ├── app.mjs                # Bundle, strict space-safe process & DevToolsActivePort discovery
│           ├── targets.mjs            # dsh-app://app/ target allowlist & runtime origin guard
│           ├── history-collector.mjs  # Read-only zstd multi-frame ~/.dsh/sessions collector
│           └── overlay-entry.js       # DSH DOM adapter, text-interaction exclusion & agent-mark bridge
├── tools/build.mjs                    # Zero-dependency tri-client bundler (--check supported)
├── mac/                               # LaunchAgent, install / update / uninstall scripts
└── tests/                             # Node.js 22 native regression suite
```

### Multi-Agent Support

| Agent Host | Status | Notes |
| --- | --- | --- |
| **Antigravity Desktop** (macOS) | ✅ Ready | Zero-patch event-driven CDP + read-only SQLite history |
| **Codex Desktop** (`/Applications/ChatGPT.app`, macOS) | ✅ Ready | Zero-patch CDP (`DevToolsActivePort` + `app://-/`) + read-only SQLite/JSONL history, auto-expanding collapsed activity turns &amp; thread jump |
| **DeepSeek Harness Desktop** (`/Applications/DeepSeek Harness.app`, macOS) | ✅ Ready | Zero-patch CDP (`DevToolsActivePort` + `dsh-app://app/`) + read-only zstd `~/.dsh/sessions` history &amp; session jump |
| **Claude Code** | 🔜 Planned | Future adapter target using the shared `core` &amp; `ui` primitives |

---

## Privacy

- **100% local &amp; read-only**: Reads Antigravity (`~/.gemini/antigravity/conversations/*.db`), Codex (`~/.codex/state_5.sqlite`, `~/.codex/thread_history_1.sqlite`, `~/.codex/sessions/**/*.jsonl`), and DeepSeek Harness (`~/.dsh/sessions/*/*/session.v4.jsonl.zstd`) strictly in read-only mode (`immutable=1` when no SQLite WAL is active). Never modifies `~/.codex/` or `~/.dsh/`, no cloud calls, no analytics, no telemetry.
- **Loopback-only CDP &amp; runtime origin guards**: Attaches strictly to `127.0.0.1` on ports owned by verified Antigravity, Codex, or DeepSeek Harness process trees, enforces in-page runtime origin guards (`file:`/`vscode-file:`/`vscode-webview:`/loopback for Antigravity; `app://-/` for Codex; `dsh-app://app/` for DeepSeek Harness), and verifies random document tokens before pushing any history snapshot.
- **Zero dependencies**: Pure Node.js 22+ standard library (`node:sqlite` recommended via Node 22.13+ for SQLite history, built-in `zlib.zstdDecompressSync` via Node 22.15+ for DeepSeek Harness `.zstd` session logs).

---

## Install

### Requirements
- **macOS 13+** (Apple Silicon or Intel)
- **Node.js 22+** (`22.13+` recommended for built-in `node:sqlite`)
- **Antigravity Desktop** (`/Applications/Antigravity.app` or `~/Applications/Antigravity.app`), **Codex Desktop** (`/Applications/ChatGPT.app` or `~/Applications/ChatGPT.app`, Bundle ID `com.openai.codex`), and/or **DeepSeek Harness Desktop** (`/Applications/DeepSeek Harness.app` or `~/Applications/DeepSeek Harness.app`, Bundle ID `com.deepseek.dsh`)

### Option 1: CLI (Recommended)

```bash
cd ~
git clone https://github.com/sptang2027/agent-finder.git
cd agent-finder
chmod +x mac/install.sh Install-Agent-Finder.command Update-Agent-Finder.command Uninstall-Agent-Finder.command
./mac/install.sh
```

> Keep the cloned folder in a permanent location (not `/tmp`) because the macOS LaunchAgent references it.

### Option 2: Double-Click
Double-click **`Install-Agent-Finder.command`** (right-click → Open if macOS prompts about an unidentified developer).

### Option 3: Let Your AI Agent Install It
Send this repository URL to Claude Code, Codex, Cursor, or Antigravity:

> Install https://github.com/sptang2027/agent-finder following its `AGENTS.md`.

### Why does Antigravity restart once on cold launch?
macOS forces a 3-way trade-off between (1) keeping the original Google code signature untouched, (2) launching from the original Dock icon, and (3) never restarting once on cold launch. **agent-finder** protects (1) and (2): when Antigravity opens from its original icon without `--remote-debugging-port`, the daemon gracefully quits and relaunches it once with `--remote-debugging-port=0` in 3–10 seconds.

---

## Works Great with AGY Plus &amp; agent-mark

If you also use [agent-mark](https://github.com/sptang2027/agent-mark) (standalone inline &amp; voice annotator) or [AGY Plus](https://github.com/sptang2027/agy-plus) (Chinese/English UI toggle &amp; quota dual-ring HUD):

- **Shared relaunch locks**: Daemons coordinate via `antigravity-cdp-relaunch-desktop.lock` (Antigravity), `agent-cdp-relaunch-codex.lock` (Codex), and `agent-cdp-relaunch-dsh.lock` (DeepSeek Harness) so no client is ever restarted twice. Codex and DeepSeek Harness graceful quit never sends `SIGTERM` if quit fails or times out, protecting unsaved work.
- **Zero-damping self-drag &amp; shared dock protocol**: The `Find` pill carries its own zero-damping drag state machine (works standalone: drag horizontally to reorder in the dock, pull vertically to float anywhere on screen, or drag back to snap into place). It exposes `data-agent-dock-id="nav"` / `data-agent-self-drag="1"` and syncs sibling widget ordering via `localStorage['agentDockOrderV1']` and `agent-dock:sync`.
- **Zero global collisions**: `agent-finder` runs under `window.__agentFinder*` and marks its UI with `data-agent-finder-ui="1"` and `data-ag-zh-ui="1"`.
- **Automatic annotation bridge**: Automatically links to **agent-mark** via `window.__agentMarkBridge` (with fallback to legacy `window.__agAnnotatorBridge`) so search cards reveal **Annotate** / **Add Note**, and skips hidden raw annotation nodes (`[data-agent-mark-raw-hidden="1"]` / `[data-ag-annot-raw-hidden="1"]`) cleanly. Without an annotation plugin, those controls stay hidden.
- **Preserved stars &amp; shortcuts**: Existing `agNavStarsV1` and `agNavShortcutV1` localStorage keys carry over seamlessly.

---

## Useful Commands

| Action | Command | Launcher |
| --- | --- | --- |
| Check status (read-only) | `node mac/bin/agent-finder.js --status` | — |
| Install | `./mac/install.sh` | `Install-Agent-Finder.command` |
| Update | `./mac/update.sh` | `Update-Agent-Finder.command` |
| Uninstall | `./mac/uninstall.sh` | `Uninstall-Agent-Finder.command` |
| Verify LaunchAgent | `launchctl list \| grep agent-finder` | — |

## Development

```bash
node tools/build.mjs                          # Build mac/bin/overlay.generated.mjs
node tools/build.mjs --check                  # Verify build matches src/
node --test --test-timeout=30000 tests/*.test.mjs  # Run regression tests
```

## Companion Tools (Modular · Use Independently)

Each tool works standalone — install only what you need, or combine them for a smoother workflow:

| Tool | What it solves |
| --- | --- |
| [**agy-region-unblock**](https://github.com/sptang2027/agy-region-unblock) | Fix Antigravity region errors (`403`/`400`) with No-TUN proxy routing |
| [**agy-plus**](https://github.com/sptang2027/agy-plus) | **Monitor** — quota &amp; context dual-ring HUD, Google AI Studio API spend tracker &amp; `/compact` reminders |
| **agent-finder** *(this repo)* | **Find** — timeline navigation &amp; cross-conversation full-text search |
| [**agent-mark**](https://github.com/sptang2027/agent-mark) | **Mark** — non-blocking inline, paragraph &amp; voice annotations on desktop, linked with `agent-finder` |
| [**seen-it**](https://github.com/sptang2027/seen-it) | **Remember** — local memory for watched videos, docs &amp; repos to skip re-fetching and save tokens |
| [**pass-on**](https://github.com/sptang2027/pass-on) | **Relay** — hot session handoff into fresh windows &amp; cross-project working memory |

## Credits &amp; License

- Design &amp; modular architecture inspired by [voyager-crew/voyager](https://github.com/voyager-crew/voyager).
- Companion suite: [sptang2027/agy-plus](https://github.com/sptang2027/agy-plus).
- Licensed under the [MIT License](./LICENSE). Unofficial community project; not affiliated with Google.

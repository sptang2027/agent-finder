<div align="center">
  <h1>agent-finder</h1>
  <p><b>Timeline navigation &amp; full-text search for AI coding agents — starting with Antigravity Desktop.</b></p>
  <p>Edge-reveal Dock fisheye timeline, pre-compact history recovery, cross-conversation project search — 3 retro-futuristic visual themes, default Retro Mix, and original Liquid Glass.<br>Zero dependencies. Zero app patching. 100% local &amp; read-only.</p>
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

Right-click the `Find` pill or click the search modal footer to switch between **3 retro-futuristic visual themes** (**Apollo Console**, **Mint Editorial**, **Sky Rack**), the default **Retro Mix** (Apollo timeline rail + Sky Rack search modal), and the original **Liquid Glass** style (light/dark adaptive). All screenshots below use purely synthetic demo data with zero personal information.

### 3 Retro-Futuristic Visual Themes

#### 1. Apollo Console — Current Chat Search
Warm silver-gray instrument styling with amber keyword highlights and compact bottom controls.

![agent-finder Apollo theme](./docs/screenshots/theme-apollo.png)

#### 2. Mint Editorial — Cross-Conversation Project History
Cream paper palette with sage green accents, browsing aggregated history across conversations in the same workspace.

![agent-finder Mint Editorial theme](./docs/screenshots/theme-mint.png)

#### 3. Sky Rack — Current Chat Search
Ivory paper styling with cobalt blue and warm orange accents, matching the exact same search overlay layout for direct comparison.

![agent-finder Sky Rack theme](./docs/screenshots/theme-sky.png)

### Original Style: Liquid Glass (Light / Dark Adaptive)
Not part of the 3 retro-futuristic themes above — preserves the original frosted liquid-glass aesthetic and automatically adapts to light or dark host themes (shown in default light mode below).

![agent-finder Liquid Glass theme](./docs/screenshots/theme-glass.png)

### Edge Fisheye Timeline &amp; Standalone Settings Menu (English UI)
Hovering the right edge reveals the Dock-style fisheye timeline with preview bubble, alongside the standalone right-click settings menu.

![agent-finder edge fisheye timeline and settings menu](./docs/screenshots/fisheye-timeline.png)

---

## Why agent-finder?

Long coding-agent threads get unwieldy fast. Important decisions, links, and screenshots vanish after context compaction or sit buried in another conversation of the same repository.

**agent-finder** brings calm, instant navigation to AI coding agents — inspired by [voyager-crew/voyager](https://github.com/voyager-crew/voyager)'s clean separation between core primitives, shared UI, and per-host adapters.

| Feature | What it solves | Highlights |
| --- | --- | --- |
| **Edge-Reveal Fisheye Timeline** | Losing track of earlier prompts in long sessions | Minimal ticks on the right edge with macOS Dock-style fisheye magnification, hover preview, right-click/long-press starring, and jump-to-bottom |
| **Full-Text &amp; Pre-Compact Search** | `/compact` hides earlier turns from the DOM | Instant multi-word AND search across the current chat **including pre-compact messages** read locally from SQLite, with keyword highlight &amp; auto-scroll |
| **Cross-Conversation Project Search** | Remembering which thread discussed a URL, file, or error | One tab searches past conversations belonging to the **same Git repo / workspace**; filter by `All`, `My Prompts`, `URLs`, `Media & Files`, or `Starred` |
| **Standalone Settings, Themes &amp; Free Drag** | Works completely on its own with no companion plugin required | Right-click the `Find` pill (or use the modal footer) to switch **3 retro-futuristic themes (Apollo / Mint Editorial / Sky Rack)**, default **Retro Mix**, or original **Liquid Glass**, plus language (`Auto / 中文 / EN`), side timeline toggle, and custom shortcut (default `⌘⇧K`). Drag the `Find` pill with zero-damping 1:1 tracking to reorder in the composer dock, pull vertically to float anywhere on screen, or drag back to snap into the dock |
| **Zero-Patch &amp; Coexistence** | Patching `app.asar` breaks macOS code signatures | Never modifies `/Applications/Antigravity.app`; coordinates cold-start relaunch via a shared lock file so it runs cleanly alongside **AGY Plus** |

---

## Architecture &amp; Roadmap

Inspired by Voyager's modular design, `agent-finder` separates reusable search/timeline primitives from host-specific adapters:

```text
agent-finder/
├── src/
│   ├── core/search-engine.js          # Pure search, ranking, highlight, URL extraction & stores
│   ├── ui/finder-ui.js                # Shared Shadow-DOM fisheye timeline, modal & settings menu
│   └── adapters/
│       └── antigravity/               # Antigravity Desktop adapter (CDP + local read-only SQLite)
│           ├── overlay-entry.js       # Isolated window.__agentFinder* runtime
│           ├── proto-reader.mjs       # Minimal read-only Protobuf reader
│           ├── history-collector.mjs  # Same-project & pre-compact SQLite collector
│           ├── relaunch-lock.mjs      # Shared cold-start lock (coexists with AGY Plus)
│           ├── apps.mjs / targets.mjs # Process-tree & loopback allowlist checks
│           └── cdp-daemon.mjs / cli.mjs
├── tools/build.mjs                    # Zero-dependency bundler (--check supported)
├── mac/                               # LaunchAgent, install / update / uninstall scripts
└── tests/                             # Node.js 22 native regression suite
```

### Multi-Agent Support

| Agent Host | Status | Notes |
| --- | --- | --- |
| **Antigravity Desktop** (macOS) | ✅ Ready | Zero-patch event-driven CDP + read-only SQLite history |
| **Claude Code** | 🔜 Planned | Adapter target using the shared `core` & `ui` primitives |
| **Codex** | 🔜 Planned | Adapter target using the shared `core` & `ui` primitives |

---

## Privacy

- **100% local &amp; read-only**: Reads Antigravity conversation SQLite files in read-only mode (`immutable=1` when no WAL is active). No writes, no cloud calls, no analytics, no telemetry.
- **Loopback-only CDP**: Attaches strictly to `127.0.0.1` on the port owned by the verified Antigravity Desktop process tree, with origin and random document-token verification before sending any history snapshot.
- **Zero dependencies**: Pure Node.js 22+ standard library (`node:sqlite` recommended via Node 22.13+ for pre-compact and cross-conversation history).

---

## Install

### Requirements
- **macOS 13+** (Apple Silicon or Intel)
- **Node.js 22+** (`22.13+` recommended for built-in `node:sqlite`)
- **Antigravity Desktop** (`/Applications/Antigravity.app` or `~/Applications/Antigravity.app`)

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

- **Shared relaunch lock**: Daemons coordinate via `antigravity-cdp-relaunch-desktop.lock` so Antigravity is never restarted twice.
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
| [**agy-plus**](https://github.com/sptang2027/agy-plus) | Daily Antigravity UI & status hub: live EN/ZH switch, dual-ring quota monitor, inline & voice annotations |
| **agent-finder** *(this repo)* | **For Humans** — timeline navigation & cross-conversation full-text search |
| [**seen-it**](https://github.com/sptang2027/seen-it) | **For AI** — local memory for watched videos, docs & repos to skip re-fetching and save tokens |

## Credits &amp; License

- Design &amp; modular architecture inspired by [voyager-crew/voyager](https://github.com/voyager-crew/voyager).
- Companion suite: [sptang2027/agy-plus](https://github.com/sptang2027/agy-plus).
- Licensed under the [MIT License](./LICENSE). Unofficial community project; not affiliated with Google.

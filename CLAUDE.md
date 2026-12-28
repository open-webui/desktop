# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Open WebUI Desktop is an Electron app, built with electron-vite, Svelte 5, Tailwind CSS 4, and TypeScript, that installs and runs [Open WebUI](https://github.com/open-webui/open-webui) on the user's machine and keeps that installation up to date. License: AGPL-3.0.

## Commands

```bash
npm install          # postinstall rebuilds native deps (node-pty) via electron-builder
npm run dev          # electron-vite dev with HMR
npm run build        # typecheck + electron-vite build
npm run typecheck    # tsc (node side) + svelte-check (renderer)
npm run lint         # eslint (cached)
npm run format       # prettier
npm run build:mac    # package with electron-builder (also build:win, build:linux, build:unpack)
```

There are no tests. `npm test` is declared as `node --test tests/*.test.mjs`, but the `tests/` directory does not exist in this checkout, so both `test` and `check:i18n` fail out of the box. If you add tests, put them in `tests/*.test.mjs` (Node's built-in test runner); run a single file with `node --test tests/<name>.test.mjs`.

## Architecture

electron-vite builds three targets (see `electron.vite.config.ts`):

- `src/main/`: the Electron main process. Owns all installation, process, and OS integration logic.
- `src/preload/`: `index.ts` is the bridge for the app window; `content-preload.ts` is injected into the `<webview>` guest that hosts Open WebUI itself.
- `src/renderer/`: Svelte 5 UI (setup flow, settings, terminal dock). The running Open WebUI is embedded as an Electron `<webview>` in `Main/Connections/Content.svelte`.

### What the main process does

- Downloads a standalone Python 3.12 (checksum-verified, from python-build-standalone), installs `uv`, then pip-installs the `open-webui` package into the configurable install dir, and runs it as a managed child process (`src/main/utils/index.ts`).
- Optionally manages two local inference runtimes: llama.cpp (release binaries from GitHub, `utils/llamacpp.ts`) and Ollama (`utils/ollama.ts`), plus Hugging Face GGUF model downloads (`utils/huggingface.ts`).
- `src/main/process/managedService.ts` is the generic service lifecycle engine: statuses `starting/started/stopping/stopped/failed`, abortable readiness probes, PTY output buffering, graceful-then-forced kill. The three instances are `webuiService`, `llamaService`, and `ollamaService`; their shared types live in `src/shared/terminal.ts`.
- When llama.cpp or Ollama become reachable, main emits `connections:openai` events and the renderer registers/removes them inside Open WebUI as OpenAI-compatible connections (see the service subscriptions in `src/main/index.ts`).

### IPC pattern

- Renderer → main: `ipcRenderer.invoke` calls exposed as `window.electronAPI` in `src/preload/index.ts` (typed in `index.d.ts`), handled by `ipcMain.handle` in `src/main/index.ts`.
- Main → renderer: everything is pushed through the single `main:data` channel as `{ type, data }` via `sendToRenderer`; the renderer subscribes once with `electronAPI.onData`.
- Live service output streams over MessagePorts (`terminal:connect` / `terminal:port`, see `process/terminalChannel.ts` and `preload/terminalClient.ts`), rendered with xterm in `TerminalView.svelte`.
- Adding a feature usually touches all three layers: handler in `main/index.ts`, method in `preload/index.ts` + `index.d.ts`, consumer in the renderer.

### Config

Persisted to `config.json` in Electron userData. The `AppConfig` interface and `DEFAULT_CONFIG` live in `src/main/utils/index.ts`. `setConfig` merges patches. Both `installDir` (Python, models, llama.cpp) and `dataDir` (Open WebUI data) are user-configurable, and both are read synchronously so they're available before any async init.

### i18n

i18next with locales in `src/renderer/src/lib/i18n/locales/<lng>/translation.json` (10 languages). New UI strings need a key in every locale file.

## Conventions and constraints

- `src/main/index.ts` and `src/main/utils/index.ts` start with `// @ts-nocheck`, so typechecking only guards the rest of the codebase. Don't add new `@ts-nocheck` files.
- Security model: `will-attach-webview` forces sandbox and contextIsolation (no node integration) on guests, while `window.open` and navigation are denied and routed to the external browser through `openUrl`, which only allows http/https/mailto. Keep that pattern.
- Linux has accumulated workarounds at the top of `src/main/index.ts` (GPU crash marker + relaunch with `--disable-gpu-sandbox`, `disable-dev-shm-usage` for AppImage, Wayland ozone hint, Flatpak desktop name). Many carry issue numbers in comments; don't remove them casually.
- `node-pty` is a native module. If Electron is upgraded, it must be rebuilt (`npm run postinstall`).
- Packaging config is in `electron-builder.yml`; macOS entitlements and icons are under `build/`.

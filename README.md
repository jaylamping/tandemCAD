<div align="center">

<img src="docs/cover.png" alt="tandemCAD — Local-first 3D CAD review studio" width="100%" />

<br />
<br />

**Git-native 3D CAD review studio for hardware engineers & coding agents.**<br />
Open STEP assemblies, 3MF plates, STL, or GLB — orbit, explode, slice, measure, run GPU print checks,<br />
pin part-local mm feedback straight into your repo, and watch CAD exports hot-reload live.

<br />

[![CI](https://github.com/jaylamping/tandemCAD/actions/workflows/ci.yml/badge.svg)](https://github.com/jaylamping/tandemCAD/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/jaylamping/tandemCAD?style=flat&color=f59e0b)](https://github.com/jaylamping/tandemCAD/stargazers)
[![Last commit](https://img.shields.io/github/last-commit/jaylamping/tandemCAD?color=38bdf8)](https://github.com/jaylamping/tandemCAD/commits/main)

![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)
![Three.js](https://img.shields.io/badge/Three.js-0.187-000000?logo=threedotjs&logoColor=white)
![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)
![Rust](https://img.shields.io/badge/Rust-2021-DEA584?logo=rust&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![OpenCascade](https://img.shields.io/badge/STEP-OpenCascade-0ea5e9)
![WebGPU](https://img.shields.io/badge/Print%20Checks-WebGPU%20%2B%20BVH-10b981)

<br />

[Demo](#live-demo) · [Features](#features) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Phone / Tailscale](#phone--tailscale-companion-mode) · [Shortcuts](#keyboard-shortcuts) · [Schema](#review-schema-v2)

</div>

---

## Live Demo

<div align="center">
  <img src="docs/demo.gif" alt="tandemCAD live demo: orbit, radial STEP assembly explode, 60fps spatial pin callout tether, and live cross-section cut" width="100%" />
  <p><em>Multi-part OpenCascade STEP assembly — live 60fps spatial pin tether, radial assembly explode with pins locked to moving parts, and real-time section slicing.</em></p>
</div>

---

## Why tandemCAD?

Reviewing 3D prints and assemblies shouldn't mean uploading proprietary STEP files to a cloud viewer, pasting angled screenshots into chat, or manually translating *"move that boss a bit left"* back into CAD coordinates.

**tandemCAD** is local-first and Git-native. Run it as a lightweight **Tauri 2 desktop app** or serve any local repository to your **browser or phone over Tailscale**. Every pin is saved as plain JSON under `.tandemcad/reviews/` with its **part instance path**, **exact part-local surface point & normal in mm**, and **SHA-256 revision** — so both teammates and local coding agents can read, claim, fix, and hot-reload your parts in tight tandem.

---

## Features

### Spatial Review Pins & 60fps Callout Tether

<img src="docs/screenshot.png" alt="tandemCAD studio view showing multi-part STEP assembly, spatial pins, glowing Bezier callout tether, and review cards" width="100%" />

- **Exact surface anchors:** Switch to **Pin** (`C`) and click any face to record part-local `(x, y, z)` coordinates and surface normal in millimetres, severity (`blocker`, `major`, `minor`, `note`), and a suggested fix.
- **60fps Bezier tether:** Selecting a pin or card draws a live SVG Bezier callout bridging the 3D anchor straight to its note with automatic back-face occlusion.
- **Revision-aware & linkable:** Every opened model is SHA-256 hashed; comments written on an earlier export are flagged `older rev`, and any pin can be shared via deep link (`#file=<path>&c=<id>`).

---

### Multi-Part STEP Assemblies, Explode, Section & Measure

<img src="docs/step-assembly.png" alt="Exploded multi-part OpenCascade STEP assembly with hierarchical body tree and locked review pins" width="100%" />

- **Native STEP / STP assemblies:** Local OpenCascade conversion ([tools/step2glb](tools/step2glb/README.md)) preserves nested sub-assemblies, CAD instance names, colors, and instanced meshes — atomically cached by file SHA-256.
- **3MF, STL & GLB/glTF:** Full support for Bambu Studio / production-extension **3MF** (including modifier volumes and per-part slicer overrides), binary/ASCII **STL**, and **GLB/glTF**.
- **Explode (`E`):** Radial or single-axis (X/Y/Z) explosion that separates sub-assemblies first, then individual bodies — while pins and measurements move with their parent parts.
- **Section Cut (`X`):** Interactive X/Y/Z clipping plane with flip toggle and exact cut depth in mm; raycasting ignores clipped geometry so you can measure and pin internal cavities.
- **Precision Measure (`M`):** Corner-snapping point-to-point distance with `ΔX / ΔY / ΔZ` readouts, plus face-to-face angle and parallel gap measurement.

---

### WebGPU Printability Checks & Revision Diff

<img src="docs/print-checks.png" alt="WebGPU printability check highlighting unsupported horizontal overhangs on a 3D-printable shroud" width="100%" />

- **Off-thread GPU analysis:** Runs TSL compute shaders + `three-mesh-bvh` WGSL BVH inside a dedicated Web Worker (with automatic chunked CPU worker fallback) so the viewport stays silky smooth.
- **Three built-in overlays:** **Overhang Angle** (adjustable threshold), **Wall Thickness** (ray-cast thin-wall inspection), and signed **Revision Diff** (surface deviation heatmap against a captured baseline or the previous live-reloaded revision). See [docs/print-checks.md](docs/print-checks.md).

---

### Live Workspace Watch, Agent Studio & Cross-Agent Handoff

- **Zero-flicker hot reload:** SSE workspace watching (`GET /api/workspace/events`) reloads re-exported models in place **without resetting your camera**, captures the prior revision for instant before/after scrubbing, and live-merges external review edits.
- **1-click Cross-Agent Handoff:** Copy a structured Markdown context packet (`Copy Handoff`) or customize rules and sections in **Export Context Details** (`H`) — bundling open pins, locked constraints, measurements, inferred geometry deltas, and matched CAD source files.
- **In-app Agent Studio:** Optional fail-closed local bridge (`server/agent.ts`) to run `agy`, `claude`, or `codex` directly against your workspace when a bearer token is configured.
- **Studio viewport polish:** Calibrated 3-point lighting, switchable finishes (`Clay`, `Dark`, `Raw`, `Parts`), crease edges (`G`), wireframe (`W`), light/dark backdrop (`B`), turntable spin, live bounding-box / volume / triangle telemetry, and responsive desktop, tablet, and phone drawer layouts.

---

## Architecture

```mermaid
flowchart LR
    subgraph Repo["Local CAD Git Repository"]
        CAD["cad/*.step · *.3mf · *.stl · *.glb"]
        REV[".tandemcad/reviews/*.json"]
        HO[".tandemcad/handoff/"]
    end

    subgraph App["tandemCAD Studio"]
        UI["Three.js Studio UI + WebGPU BVH Checks"]
        OCC["OpenCascade step2glb (SHA-256 cache)"]
        SRV["Tauri 2 Native Shell  /  Workspace HTTP + SSE Bridge"]
    end

    subgraph Consumers["Reviewers & Agents"]
        DESK["Desktop App (macOS / Windows)"]
        PHONE["Phone / Tablet (Tailscale HTTPS)"]
        CLI["Local Coding Agents (agy · claude · codex · cad-daddy)"]
    end

    CAD <--> SRV
    REV <--> SRV
    HO <--> SRV
    SRV <--> OCC
    SRV <--> UI
    UI --- DESK
    SRV <--> PHONE
    REV <--> CLI
    HO <--> CLI
```

---

## Quick Start

### 1. Install dependencies

```bash
git clone https://github.com/jaylamping/tandemCAD.git
cd tandemCAD
npm install
```

> **STEP assembly support:** If you have [`uv`](https://docs.astral.sh/uv/) installed, `step2glb` automatically resolves Python 3.12 + `cadquery-ocp` on first STEP open. Otherwise install manually into Python 3.10+:
> ```bash
> pip install -r tools/step2glb/requirements.txt
> # Optional: point to a specific Python binary
> export TANDEMCAD_PYTHON=/path/to/python
> ```

### 2. Run in Browser / Local Workspace Mode

```bash
# Standalone drag-and-drop dev server (http://localhost:5173)
npm run dev

# Point at any local CAD repo with live watch + .tandemcad/reviews persistence
npm run build
TANDEMCAD_WORKSPACE=/path/to/your-cad-repo \
TANDEMCAD_API_TOKEN=pick-a-local-secret \
  npm run preview -- --host 127.0.0.1 --port 4173
```

Open `http://127.0.0.1:4173/#token=pick-a-local-secret` (the token is stored in `sessionStorage` and immediately stripped from the address bar).

### 3. Run as a Desktop App (Tauri 2)

```bash
npm run desktop        # Tauri dev shell (requires Rust toolchain)
npm run tauri build    # Native macOS / Windows installer
```

See [docs/desktop.md](docs/desktop.md) for bundling the `step2glb` sidecar and native file-watcher details.

---

## Phone / Tailscale Companion Mode

Inspect physical 3D prints right next to your printer on your phone or tablet and write review pins straight into `<repo>/.tandemcad/reviews/`:

```bash
npm run build
TANDEMCAD_WORKSPACE=/path/to/your-cad-repo \
TANDEMCAD_API_TOKEN=<secret> \
  npm run preview -- --host 127.0.0.1 --port 4173

# Expose over HTTPS on your tailnet (use built `preview` for subpath mounts)
tailscale serve --bg --https=443 --set-path /review http://127.0.0.1:4173

# Open on your phone:
#   https://<your-node>.ts.net/review/#token=<secret>
```

- When `TANDEMCAD_API_TOKEN` is set, `/api/workspace*`, `/api/step2glb`, and `/api/agent*` all enforce `Authorization: Bearer <secret>` (the agent bridge stays disabled unless a token is configured).
- Pin physical defects on **STL/STEP exports** (unshifted CAD origin, mm) when feeding coordinates back to parametric CAD scripts; 3MF slicer plates have bed-reoriented transforms.
- Over plain HTTP on LAN (`npm run dev:lan`), browsers withhold secure-context APIs (WebGPU, Clipboard); prefer HTTPS via `tailscale serve` or `mkcert`.

---

## Keyboard Shortcuts

| Key | Action | Key | Action |
| --- | --- | --- | --- |
| `S` | Select & orbit mode | `1` – `6` | Iso, Front, Back, Left, Right, Top |
| `C` | Pin comment mode | `F` | Fit model to viewport |
| `M` | Measure mode (distance / angle) | `X` | Toggle section cut plane |
| `Z` | Undo last measurement | `E` | Toggle explode dock |
| `J` / `K` | Next / previous workspace part | `G` | Toggle technical crease edges |
| `/` | Filter workspace parts | `W` | Toggle mesh wireframe |
| `H` | Open Export Context Details | `B` | Toggle light / dark studio stage |
| `[` / `]` | Toggle left / right panels | `?` / `Esc` | Shortcuts modal / cancel mode |

---

## Review Schema (v2)

One JSON file per reviewed model under `<workspace>/.tandemcad/reviews/<model-path>.json`. `part` is the hierarchical node path inside the file, and `anchor.p` / `anchor.n` store the hit point and face normal in **part-local millimetres**, so pins survive assembly transforms and explosions.

`status` flows through `open` → `claimed` / `proposed` / `suggested` (agent states) → `fixed` / `wontfix` (human resolution with `{ by, at, rev, note }`).

<details>
<summary>View full Schema 2 JSON example</summary>

```json
{
  "schema": 2,
  "modelId": "m0a05900c",
  "file": "cad/actuator/harmonic_drive_mount.step",
  "revisions": [
    {
      "sha": "0a05900c4d1f2e8b3a91c074a5d6e12f9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e",
      "seen": "2026-12-04T15:10:00.000Z"
    }
  ],
  "version": 3,
  "comments": [
    {
      "id": "pin_shroud_arch",
      "part": "harmonic_drive_mount/sensor_shroud-1",
      "anchor": {
        "p": [46.8, 0.0, 15.8],
        "n": [0.95, 0.0, 0.31]
      },
      "severity": "blocker",
      "text": "Cable exit arch clears output flange lip by only 0.8 mm — wire jacket will chafe under rotation.",
      "fix": "Raise arch crown +2.5 mm and add 1.5 mm lead-in chamfer around inner lip.",
      "status": "open",
      "author": "Joey",
      "created": "2026-12-04T15:12:04.000Z",
      "updated": "2026-12-04T15:12:04.000Z",
      "rev": "0a05900c4d1f2e8b3a91c074a5d6e12f9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e"
    }
  ]
}
```

</details>

---

## Ecosystem & Repository Boundaries

`tandemCAD` stays intentionally decoupled from CAD kernels and product repositories:

| Repo | Owns | Does NOT own |
| --- | --- | --- |
| **`tandemCAD`** *(this repo)* | 3D review studio (Tauri 2 desktop + browser/phone), WebGPU print checks, OpenCascade `step2glb`, workspace HTTP/SSE bridge, and Schema 2 `.tandemcad/` contracts. | CAD kernel automation, FEA solving, VM management, or product part designs. |
| **[`cad-daddy`](https://github.com/jaylamping/cad-daddy)** | Environment-agnostic `cad` CLI, detached job runner, VM leases, CAD/FEA adapters, and `cad review` CLI for reading/claiming/proposing fixes on `.tandemcad/reviews/`. | 3D viewer UI or product designs. |
| **Product repos** | Parametric CAD source, exported parts of record, acceptance gates, and `.tandemcad/reviews/` pin history for those parts. | Copies of CAD engine tools or 3D viewer builds. |

---

## Testing & Documentation

```bash
npm run build        # TypeScript check + production Vite bundle
npm run test:review  # Review merge, workspace auth, path safety & agent bridge tests
npm run test:step    # OpenCascade STEP → GLB assembly hierarchy tests
```

- [docs/desktop.md](docs/desktop.md) — Tauri 2 desktop architecture, native watchers, and sidecar packaging
- [docs/print-checks.md](docs/print-checks.md) — WebGPU compute + `three-mesh-bvh` WGSL engine, outlier filtering, and instanced mesh support
- [docs/viewer-tools.md](docs/viewer-tools.md) — Explode, section plane, and corner-snapping measurement details
- [tools/step2glb/README.md](tools/step2glb/README.md) — OpenCascade STEP → GLB converter internals & caching

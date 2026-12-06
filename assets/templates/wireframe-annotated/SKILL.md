---
name: wireframe-annotated
description: |
  A flat, redline-annotated wireframe specification rendered natively in
  Excalidraw — crisp neutral greybox screens (roughness=0) overlaid with
  numbered accent pins (1, 2, 3...) paired 1-to-1 with a dedicated SPEC panel
  listing UX and engineering notes. Orthogonal to device and screen count.
triggers:
  - "annotated wireframe"
  - "redline"
  - "wireframe spec"
  - "wireframe"
  - "low fidelity"
  - "标注线框图"
  - "标注线框"
  - "redline 标注"
od:
  mode: sketch
  platform: auto
  scenario: design
  fidelity: wireframe
  preview:
    type: excalidraw
  design_system:
    requires: false
---

# Wireframe Annotated Skill

Create a crisp, flat wireframe with numbered redline annotations and a paired specification panel on the Excalidraw canvas via `generate_wireframe_sketch`. The goal is *structure + actionable UX/engineering handoff notes* — clean and flat, never hand-drawn.

## Orthogonality & Domain Integrity

1. **Style Only — Never Lock Device or Screen Count**: Honor the active **Target Device** (`desktop`, `mobile`, or `auto` inferred from the brief) and **Screen Layout** (`single`, `multi-flow`, or `auto` from the brief & confirmed product features).
   - **Single screen (Desktop or Mobile)**: Place the viewport frame on the LEFT (`~760×680` desktop; `~340×660` mobile) and the `标注说明 SPEC` panel on the RIGHT (`~340×680`, `36px` gap).
   - **Multi-screen flow (2–4 screens, Desktop or Mobile)**: Arrange screens horizontally (`110–140px` gaps), titled `01 ...`, `02 ...`, connected by crisp coral redline `dashed` numbered step `arrow`s (`roughness: 0`, `strokeWidth: 2`, `strokeColor: "#d8482b"`, verb-first Chinese triggers like `"① 进入详情"`, `"② 提交保存"`), and place the unified `标注说明 SPEC` panel either on the right (2–3 mobile screens) or underneath spanning the row (wide desktop screens), referencing pins across all screens (`1`–`8`).
2. **100% Domain-Driven Content**: Derive all screens, modules, and spec notes strictly from the Product Brief, Selected Direction, and Confirmed Product Features. Never inject unrequested filler sections or unrelated generic page structures.

## Excalidraw Visual Grammar

- **Canvas**: Flat neutral spec board (`#f6f6f7`, grid off).
- **Flat Precision**: Strictly `roughness: 0`, `fillStyle: "solid"`, `strokeWidth: 1` (outer viewport & SPEC frame `strokeWidth: 2`, `strokeColor: "#1c1b1a"`), `fontFamily: "sans"` for UI blocks, `fontFamily: "mono"` for pin numbers and technical notes.
- **Greyscale UI + Single Redline Accent**:
  - Keep ALL UI blocks strictly greyscale (`#ffffff`, `#f3f3f6`, `#e5e5ea`, `#d4d4dc`, `#1c1b1a` with `textColor: "#ffffff"` for primary CTAs). Separate logical sections with `strokeStyle: "dashed"` horizontal `line`s.
  - Reserve `#d8482b` EXCLUSIVELY for numbered pins, dashed callout/flow arrows, and matching SPEC row badges.
- **Numbered Pins + 1-to-1 SPEC Panel**:
  - Place circular pins (`ellipse`, `36×36`, `backgroundColor: "#d8482b"`, `strokeColor: "#d8482b"`, `textColor: "#ffffff"`, `fontFamily: "mono"`, `fontSize: 13`, `label: "1"`, `"2"`, ...) beside each key interactive region (`36×36` keeps Excalidraw's inscribed bound-text box cleanly circular).
  - In `标注说明 SPEC`, mirror EVERY pin 1-to-1: matching badge (`ellipse`, `32×32`, `backgroundColor: "#fff5f2"`, `strokeColor: "#d8482b"`, `textColor: "#d8482b"`, `label: "1"`) aligned with a left-aligned `text` note detailing real interaction behavior, states, or constraints in concise Chinese.

## Self-Check

- Every canvas pin has an exact 1-to-1 row in the SPEC panel.
- `#d8482b` appears ONLY on pins, connectors, and SPEC numbers; all UI blocks stay greyscale (`roughness: 0`).
- Zero calendar dates, version stamps, resolution tags, or fidelity badges.

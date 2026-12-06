---
name: wireframe-greybox
description: |
  A crisp architectural greybox wireframe rendered natively in Excalidraw —
  zero-wobble geometry (roughness=0), neutral greyscale hierarchy, structural
  content placeholder bars and crossed media frames, clean sans-serif labels,
  and a restrained blueprint accent for monospace structural notes.
  Orthogonal to desktop/mobile device and single/multi-screen layouts.
triggers:
  - "greybox"
  - "grey box wireframe"
  - "blueprint wireframe"
  - "low fidelity"
  - "wireframe"
  - "线框图"
  - "灰盒"
  - "灰盒原型"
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

# Wireframe Greybox Skill

Create a crisp, structural greybox wireframe on the Excalidraw canvas via `generate_wireframe_sketch`. Focus on *information architecture, proportion, and visual hierarchy* — never decorative skin or brand colors.

## Orthogonality & Domain Integrity

1. **Style Only — Never Lock Device or Screen Count**: Honor the active **Target Device** (`desktop`, `mobile`, or `auto` inferred from the brief) and **Screen Layout** (`single`, `multi-flow`, or `auto` from the brief & confirmed product features).
   - **Desktop single**: crisp outer frame `~1080×700` aligned to `16px`/`20px` rhythm.
   - **Desktop multi-flow (2–4 screens)**: `540×460` frames in a horizontal row (`110–130px` spacing), titled `01 ...`, `02 ...`, connected by crisp `dashed` numbered step `arrow`s (`roughness: 0`, `strokeWidth: 2`, `strokeColor: "#2f6df0"` or `"#52525b"`, verb-first Chinese triggers like `"① 进入列表"`, `"② 查看详情"`, `"③ 确认提交"`).
   - **Mobile single or multi-flow**: `320×640` rounded phone frames (`roundness: true`, top status bar & domain-appropriate mobile chrome) spaced `110–130px` apart when multi-screen, titled `01 ...`, `02 ...`, linked by the same crisp `dashed` numbered step `arrow`s (with optional multi-point elbow `points`).
2. **100% Domain-Driven Content**: Build ONLY the screens, navigation, and components required by the Product Brief, Selected Direction, and Confirmed Product Features. Never inject unrequested filler blocks or unrelated generic page structures.

## Excalidraw Visual Grammar

- **Canvas**: Cool-neutral blueprint canvas (`#f5f5f7`, grid off by default).
- **Crisp Geometry**: Strictly `roughness: 0`, `fillStyle: "solid"`, `fontFamily: "sans"`. Use `strokeWidth: 1` for inner cards/dividers and `strokeWidth: 2` for outer viewport frames or active states.
- **Greyscale Hierarchy**:
  - Viewport / card surface: `backgroundColor: "#ffffff"`, `strokeColor: "#c9c9cf"`.
  - Recessed panels / secondary bars: `backgroundColor: "#f0f0f3"`, `strokeColor: "#c9c9cf"`.
  - Media / cover placeholders: `backgroundColor: "#e3e3e8"`, `strokeColor: "#b8b8c2"` + two diagonal `line`s (`strokeColor: "#b0b0ba"`, `strokeWidth: 1`) forming a crisp X.
  - Structural text bars (for repeated body/meta lines): slim solid `rectangle`s (`height: 8–12`, `backgroundColor: "#d4d4dc"`, `strokeColor: "#d4d4dc"`, `roundness: false`). Always pair sections & key controls with concise real Chinese labels.
  - Primary CTA / active item: inverted `#1c1b1a` fill with `textColor: "#ffffff"`.
- **Alignment**: Set `textAlign: "left"`, `verticalAlign: "top"` (or a top-left `text` heading) on containers holding nested elements.
- **Blueprint Accent**: Reserve `#2f6df0` solely for 1–3 brief `fontFamily: "mono"` structural callouts or `strokeStyle: "dashed"` inter-screen arrows and callout borders.

## Self-Check

- Crisp `roughness: 0` geometry with clear greyscale contrast and readable labels.
- Layout faithfully reflects the user's product domain — zero boilerplate filler blocks.
- Zero calendar dates, version stamps, resolution tags, or fidelity badges.

---
name: wireframe-sketch
description: |
  A hand-drawn whiteboard wireframe style rendered natively in Excalidraw —
  warm graph-paper canvas, organic marker strokes (roughness=1), hatched fills
  for emphasized blocks and media placeholders, dashed secondary regions, and
  sticky-note UX callouts. Orthogonal to target device and screen count.
triggers:
  - "wireframe"
  - "sketch wireframe"
  - "lo-fi mockup"
  - "hand drawn"
  - "whiteboard sketch"
  - "low fidelity"
  - "手绘原型"
  - "草图"
  - "线框图"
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

# Wireframe Sketch Skill

Create a hand-drawn whiteboard wireframe on the Excalidraw canvas via `generate_wireframe_sketch`. The aesthetic is loose and exploratory — marker strokes, hatched highlights, and sticky-note UX comments before committing to final visual polish.

## Orthogonality & Domain Integrity

1. **Style Only — Never Lock Device or Screen Count**: Honor the active **Target Device** (`desktop`, `mobile`, or `auto` inferred from the brief) and **Screen Layout** (`single`, `multi-flow`, or `auto` from the brief & confirmed product features).
   - **Desktop single**: outer frame `~1040×680` (optional subtle `36px` window bar with 3 small `10×10` ellipses if web/desktop app).
   - **Desktop multi-flow (2–4 screens)**: `540×460` frames in a row (`110–130px` gaps), titled `01 ...`, `02 ...`, connected by hand-drawn numbered step `arrow`s (`roughness: 1`, `strokeWidth: 2`, `strokeColor: "#574f44"` or `"#d8482b"`, `fontFamily: "hand"`, verb-first Chinese triggers like `"① 点击查看"`, `"② 确认提交"`).
   - **Mobile single or multi-flow**: `320×640` rounded phone frames (`roundness: true`, top status bar) spaced `110–120px` apart when multi-screen, titled `01 ...`, `02 ...`, linked by the same hand-drawn numbered step `arrow`s.
2. **100% Domain-Driven Content**: Derive all screens, navigation, and controls strictly from the Product Brief, Selected Direction, and Confirmed Product Features. Never inject unrequested filler blocks or unrelated generic page structures.

## Excalidraw Visual Grammar

- **Canvas**: Warm graph paper (`#fbf6ec`, grid enabled automatically).
- **Hand-Drawn Strokes**: Default `roughness: 1`, `strokeWidth: 2`, `strokeColor: "#2b2620"`, `fontFamily: "hand"`. Use `strokeWidth: 3` on outer frames and `strokeStyle: "dashed"` on optional zones, secondary boxes, or connectors.
- **Hatched Fills & Highlights**:
  - Outer frames & neutral cards: `backgroundColor: "#ffffff"`, `fillStyle: "solid"`.
  - Active tabs / selected items / emphasis pills: `backgroundColor: "#f9d27c"`, `fillStyle: "hachure"` or `"solid"`.
  - Media / cover / visual placeholders: `backgroundColor: "#ece4d4"`, `fillStyle: "hachure"` (or `"cross-hatch"`), optionally with crossed diagonal `line`s or concise Chinese label.
- **Alignment**: Set `textAlign: "left"`, `verticalAlign: "top"` (or a top-left `text` title) on containers holding child shapes so labels never collide with nested items.
- **Sticky-Note Callouts**: Pin 1–3 warm sticky notes (`backgroundColor: "#fff19a"` or `"#ffd9d2"`, `strokeColor: "#c9b35b"`, `fillStyle: "solid"`, `textAlign: "left"`, `verticalAlign: "top"`) near key regions with concise Chinese UX/interaction notes, optionally linked by a `dashed` `arrow`.

## Self-Check

- Every block reflects real modules from the brief & confirmed product features in natural Chinese.
- Parent labels never collide with nested child elements.
- Zero calendar dates, version stamps, resolution tags, or fidelity badges.

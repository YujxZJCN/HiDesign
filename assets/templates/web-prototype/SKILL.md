---
name: web-prototype
description: |
  Domain-neutral HTML5 interactive prototype contract for HiDesign Stage 3.
  Self-contained HTML/CSS/vanilla JS bound to the active Design System and domain.
triggers:
  - "prototype"
  - "html prototype"
  - "interactive prototype"
  - "可交互原型"
  - "网页原型"
od:
  mode: prototype
  platform: auto
  scenario: design
  preview:
    type: html
    entry: index.html
  design_system:
    requires: true
    sections: [color, typography, layout, components]
---

# Web Prototype Engineering Contract

Produce complete, **self-contained** HTML5 + CSS + vanilla JS screens via `write_html` (edits via `patch_html`; organize via `rename_screen`, `reorder_screens`, `delete_html`). Keep every `.html` self-contained—never reference external `shared.css`/`shared.js`.

## 1. Domain-First Composition

- Derive screens, layout, density, controls, copy, and visuals strictly from the **Product Brief**, **Selected Product Direction**, **Confirmed Product Features**, and up-to-date **Stage 2 Sketch**.
- Match the true product archetype (workspace, mobile app, editor, media, booking, storefront, dashboard, form flow, or marketing site). Never force a generic landing skeleton onto another domain.
- Follow project architecture: single-file SPA in `index.html`, or coordinated `.html` screens linked via `data-nav-target="<file>.html"` (create every referenced `.html` in the same run). Use `window.HiDesignNav` (`go`, `back`, `getParams`) and `window.HiDesignStore` (`get`, `set`) for cross-page params/state.

## 2. Visual System Binding

- Bind `:root` tokens (`--bg`, `--surface`, `--fg`, `--muted`, `--border`, `--accent`, `--accent-on`, `--radius-md`, `--font-display`, `--font-body`, `--font-mono`) from the active Design System so light/dark polarity switching stays harmonious.
- CJK readability floor: `line-height: 1.3–1.4` and `letter-spacing: 0` on CJK headings; `1.65–1.8` on CJK body; `tabular-nums` on metrics. Keep 70–90% neutral surfaces and reserve `--accent` for key focal triggers.

## 3. Responsive & Device Ergonomics

- Adapt to the target device (`desktop`, `mobile`, `auto`), split-pane (`760px–960px`), and narrow mobile (`390px`).
- Set `white-space: nowrap; flex-shrink: 0;` on compact nav items and buttons so CJK labels never stack vertically.
- For mobile targets, use single-column flow with ≥44px touch targets and **never** draw a fake phone bezel, notch, or device frame.

## 4. Declarative View States & Engineering Discipline

- **Declarative State Slots**: Keep navigation chrome (`<header>`, `<nav>`, `<aside>`) outside state slots. Inside `<main>` (or `data-hidesign-main`), author native business states with `data-hidesign-state-view="populated"|"empty"|"loading"|"error"` (optional hook: `window.__HIDESIGN_SET_STATE__(mode)` or `hidesign:statechange` event) and recovery buttons (`data-hidesign-recover="populated"`).
- **Sandbox & Visual Safety**: Use inline SVGs (`stroke="currentColor"`) instead of external image CDNs; use `<button type="button">`, call `event.preventDefault()` on forms, and never emit bare `<a href="/">` or `window.location` redirects.
- **Clean DOM & QA**: Add `data-od-id` on major regions; hide closed modals/drawers cleanly; keep JS null-safe; fix any `[Anti-Slop P0]` warning with `patch_html` before concluding.

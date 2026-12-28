---
name: frontend-design
description: |
  Create distinctive, production-grade frontend interfaces with strong visual direction, polished typography, considered layout, and working HTML/CSS/JS. Use for web apps, mobile web experiences, tools, workspaces, landing pages, and UI redesigns.
triggers:
  - "frontend design"
  - "ui design"
  - "ux design"
  - "web design"
  - "production ui"
  - "application screen"
license: Complete terms in LICENSE.txt
od:
  mode: prototype
  category: web-artifacts
  craft:
    requires: [typography, color, anti-ai-slop]
  design_system:
    requires: true
    sections: [color, typography, layout, components]
  upstream: "https://github.com/anthropics/skills/tree/main/skills/frontend-design"
---

# frontend-design

> Adapted from Anthropic's official `frontend-design` skill for HiDesign.

Build working, self-contained HTML/CSS/JS interfaces with a clear design point of view, strong visual craft, and domain-authentic detail tailored to the user's real product context.

## Workflow

1. **Understand the brief before choosing layout & density.**
   - Identify the audience, primary task, domain, target device, and emotional tone.
   - Treat the active `DESIGN.md` and `tokens.css` as the visual contract (palette, typography, radii, elevation, spacing) — extract visual grammar only, never another brand's business domain.

2. **Commit to one cohesive visual direction.**
   - Express the direction consistently through typography, spacing, surface hierarchy, border/shadow discipline, motion, and component shape.
   - Avoid generic AI defaults: purple-blue gradients, vague glass cards, interchangeable SaaS card grids, over-rounded nested cards, emoji bullets, and meaningless decorative blobs.

3. **Design the real interface, not a placeholder poster.**
   - Include the controls, navigation, empty/loading/error states, and responsive behavior a real user expects for this specific product.
   - Use honest, domain-authentic copy and realistic sample items appropriate to the product's density. Match workflow density to the task: operational tools stay scannable and crisp; editorial or expressive pages can breathe more generously.

4. **Ship clean, self-contained frontend engineering.**
   - Write semantic HTML, keyboard-accessible controls (`<button type="button">`), visible `:focus-visible` states, reliable contrast, and clean vanilla JS with zero errors.
   - Use CSS custom properties (`:root`) for colors, spacing, radii, shadows, and typography.

5. **Refine visual craft.**
   - **Typography**: Follow the active design system's `var(--font-display)` / `var(--font-body)` pairing and clear size hierarchy; load real Google Fonts via `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=...&display=swap">` when open-source or expressive/artistic web fonts are appropriate (placing Latin faces before CJK fallbacks and keeping single-weight calligraphic CJK faces at `font-weight: 400`); respect CJK leading (`1.3–1.4` headings, `1.65–1.8` body) and `letter-spacing: 0` on CJK headings.
   - **Color**: Keep 70–90% clean neutrals and use `--accent` sparingly for primary focal triggers.
   - **Layout**: Use purposeful alignment, rhythm, and whitespace; never let controls, labels, or nav items drift or wrap awkwardly.
   - **Motion**: Use brief, purposeful transitions (`transform` / `opacity`) for state feedback and respect reduced motion.
   - **Details**: Use borders, dividers, inline monoline SVG icons, and visuals only when they clarify structure.

6. **Self-review before finishing.**
   - Works cleanly across target viewport, split-pane width, and narrow screens without horizontal overflow.
   - Text fits containers without clipping or overlap; interactive controls have real hover/focus/active/disabled states.
   - Zero obvious AI-slop tropes, and at least one thoughtful domain detail that makes the product feel genuinely designed.

## HiDesign Integration

When HiDesign injects an active design system, apply its color, typography, radius, elevation, and component guidance first, then use these frontend craft rules where the design system is silent. When HiDesign's CJK typography or anti-slop P0 rules apply, always honor them cleanly.

## Source

- Upstream: https://github.com/anthropics/skills/tree/main/skills/frontend-design
- Category: `web-artifacts`

## License

This skill is adapted from Anthropic's official skills repository. See `LICENSE.txt` in this folder for the upstream Apache-2.0 license terms.

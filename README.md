<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/logo.svg" />
    <img src="./docs/assets/logo.svg" width="56" height="56" alt="HiDesign" />
  </picture>
</p>

<h1 align="center">HiDesign</h1>

<p align="center">
  Open-source prototyping workspace for product teams — from rough ideas to live HTML.
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#workflow">Workflow</a> ·
  <a href="#built-for-product-teams">For Teams</a> ·
  <a href="#self-hosting">Self-Hosting</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="./LICENSE">Apache-2.0</a>
</p>

<p align="center">
  <a href="https://github.com/YujxZJCN/HiDesign/releases/download/v0.1.0/hidesign-demo-en.mp4">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/demo-en.webp" alt="HiDesign end-to-end walkthrough — from product brief and Excalidraw wireframes to live HTML prototype, direct DOM editing, and visual diffs" width="1280" height="720" decoding="async" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/YujxZJCN/HiDesign/releases/download/v0.1.0/hidesign-demo-en.mp4">Watch full 1080p walkthrough (MP4)</a>
</p>

HiDesign brings PMs, designers, and engineers into one shared project: align on scope, sketch multi-screen flows, and iterate directly on real interactive HTML prototypes — with your own models and design systems, self-hosted or locally on Node.js.

## Quickstart

Run locally in one line (**Node.js 22+** and **npm** — no Docker or external database needed):

```bash
git clone https://github.com/YujxZJCN/HiDesign.git && cd HiDesign && npm install && npm run dev
```

Or run the prebuilt multi-arch **Docker** image (`linux/amd64` + `linux/arm64`) in one line — no local Node.js or build step required (`:latest` tracks the latest stable release, or specify `:<version>` such as `:0.3.1` to pin an exact release):

```bash
docker run --rm -p 3000:3000 -v hidesign_data:/app/.hidesign-data ghcr.io/yujxzjcn/hidesign:latest
```

*(Prefer building from local source? Run `git clone https://github.com/YujxZJCN/HiDesign.git && cd HiDesign && docker build -t hidesign . && docker run --rm -p 3000:3000 -v hidesign_data:/app/.hidesign-data hidesign`.)*

Open `http://localhost:3000`:

- Starts in single-user local mode (`HIDESIGN_AUTH_MODE=none`, bound safely to `127.0.0.1` on host Node.js and `0.0.0.0` inside Docker), storing projects and encrypted keys in `.hidesign-data/` (`0600` permissions, ignored by Git and Docker).
- **Try without an API key**: Click **Try 3-Stage Showcase (No Key)** on the home screen to load a complete interactive project (Product Brief & Directions, 3-screen Excalidraw flow, 3-page dual-theme 4-state HTML prototype, and multi-branch version history) immediately.
- Automatically picks up a logged-in `codex` or `claude` CLI on your machine, or open **Model Settings** in the top bar to add a cloud API key.

## Workflow

### 1. Idea — Align on scope

Turn a short prompt or pasted reference screenshot into an editable **Product Brief**, three **Product Direction** cards (shuffle to compare layout and tone), and a `P0` / `P1` **Product Features** checklist before anyone draws a screen.

<p align="center">
  <a href="./docs/assets/idea-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/idea-en.png" alt="HiDesign Idea stage showing Product Brief, Product Directions, and Product Features" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

### 2. Sketch — Map flows together

Lay out multi-screen flows on an embedded **Excalidraw** canvas (`Hand-Drawn`, `Greybox`, or `Annotated` presets with orthogonal connectors). Teammates edit the same canvas live with remote cursors and conflict-free element sync.

<p align="center">
  <a href="./docs/assets/sketch-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/sketch-en.png" alt="HiDesign Sketch stage showing a 3-screen Excalidraw wireframe flow" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

### 3. Prototype — Edit live & ship code

Generate interactive single-page or multi-screen HTML prototypes inside a sandboxed preview:

<p align="center">
  <a href="./docs/assets/prototype-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/prototype-en.png" alt="HiDesign Prototype stage with Direct Edit inspector open on the Confirm button" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

- **Direct Edit on canvas**: Click any rendered element (including popovers, modals, and menus) to change text, typography, spacing, borders, or colors. Edits write straight back to HTML source with `⌘Z` / `⇧⌘Z` undo/redo.
- **Visual annotations & states**: Draw boxes or notes directly over the preview for targeted AI revisions, and toggle `populated`, `empty`, `loading`, and `error` states alongside light/dark themes.
- **Code handoff**: Export a runnable React 18 + Vite + Tailwind CSS v4 project (`ZIP`), standalone offline HTML, React `.tsx` components, or PDF.

## Built for Product Teams

### On-Brand Design Systems

35 curated brand design systems ship out of the box (`DESIGN.md`, `tokens.css`, `components.html`, `manifest.json`), backed by a style linter that catches generic defaults before rendering.

<p align="center">
  <a href="./docs/assets/design-systems-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/design-systems-en.png" alt="HiDesign Design System Library with 35 built-in systems, URL extraction, import, and subscriptions" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

- **Extract from a live URL**: Paste any public site (e.g., `linear.app`, `stripe.com`, `vercel.com`) to pull its colors, fonts, surface polarity, and border radii.
- **Import existing tokens**: Drop in HiDesign `.json` bundles, W3C / Figma Tokens Studio files (`.tokens.json`, `.resolver.json`), `tokens.css`, Tailwind `@theme`, or `DESIGN.md`.
- **Subscribe to remote feeds**: Sync design systems per workspace from a GitHub folder, Gist, or remote catalog JSON.

<details>
<summary>Included GitHub subscription presets</summary>

- `github:VoltAgent/awesome-design-md/design-md`
- `github:google-labs-code/design.md/examples`
- `github:catppuccin/shadcn-ui/themes`
- `github:terrazzoapp/dtcg-examples`

</details>

### Multiplayer Review & Version History

<p align="center">
  <a href="./docs/assets/versions-review-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/versions-review-en.png" alt="HiDesign Version History modal with branches, milestones, member filter, and side-by-side visual diff" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

- **Real-time collaboration**: Built-in WebSocket sync (with automatic SSE fallback) keeps Excalidraw canvases (CvRDT) and concurrent HTML edits (3-way merge) in sync across teammates.
- **Comments, mentions & guest links**: Pin feedback directly onto DOM elements with real-time `@mention` notifications, or turn on opt-in `/share/[slug]` links for stakeholder review.
- **Version tree & visual diff**: Every overwrite saves a safety snapshot first. Pin milestones, branch off any version, and compare visual & CSS token diffs side by side.
- **Workspaces & permissions**: Multi-workspace isolation with 4-tier RBAC (`owner`, `admin`, `editor`, `viewer`) and one-click English / Chinese UI switching in the top bar.

### Bring Your Own AI

Use your own keys for **OpenRouter**, **Anthropic**, **OpenAI**, **Google AI Studio (Gemini)**, or **DeepSeek** (encrypted at rest with AES-256-GCM), or run your machine's logged-in `codex` / `claude` CLI over the built-in local MCP bridge — no proprietary credits or vendor lock-in.

<p align="center">
  <a href="./docs/assets/models-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/models-en.png" alt="HiDesign Model Settings modal with AES-256-GCM encrypted cloud provider keys, saved models, and local CLI tab" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

## Self-Hosting

Run HiDesign for a team with PostgreSQL 16 and MinIO via Docker Compose:

```bash
cp .env.example .env

# Set before production startup:
#   HIDESIGN_AUTH_MODE=accounts        # or password
#   HIDESIGN_ENCRYPTION_KEY=$(openssl rand -base64 36)
#   HIDESIGN_INVITE_CODE=...           # recommended for team onboarding

docker compose up -d --build
```

`docker-compose.yml` provisions PostgreSQL 16 (with automatic idempotent `db:migrate` on web startup), pinned MinIO object storage, and `apps/web` (non-root `node` user, `/api/health` container healthcheck, and headless Chromium + CJK fonts for live SPA design-system extraction) on port `3000` with an isolated `hidesign_data` volume and `HIDESIGN_ENABLE_LOCAL_CLI=false`. PostgreSQL and MinIO bind to `127.0.0.1` by default.

<details>
<summary>Auth modes, SSO, email, migrations & production notes</summary>

#### Auth Modes (`HIDESIGN_AUTH_MODE`)

| Mode | Use Case | Configuration |
| :--- | :--- | :--- |
| `none` *(default)* | Local single-user | Zero setup; account UI hidden and local `codex` / `claude` CLI detection enabled. |
| `password` | Personal server | Shared workspace behind one password. Set `HIDESIGN_AUTH_MODE=password`, `HIDESIGN_ACCESS_PASSWORD`, and a 32+ char `HIDESIGN_ENCRYPTION_KEY`. |
| `accounts` | Team workspace | Per-user accounts, workspaces, 4-tier RBAC, `@mention` notifications, and password reset. Set `HIDESIGN_AUTH_MODE=accounts` and `HIDESIGN_ENCRYPTION_KEY`. Optional: `HIDESIGN_INVITE_CODE`, `HIDESIGN_ALLOW_SIGNUP`, `HIDESIGN_SHARED_WORKSPACE=true`, or reverse-proxy SSO (`HIDESIGN_TRUST_PROXY_USER_HEADER`, `HIDESIGN_TRUST_PROXY_ADMIN_USERS` for Authelia, Authentik, Cloudflare Access, or OAuth2 Proxy). |

#### External PostgreSQL Migrations

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/hidesign npm run db:migrate
```

#### Production Notes

- **Encryption key**: In `NODE_ENV=production` with `password` or `accounts` mode, `HIDESIGN_ENCRYPTION_KEY` must be a high-entropy 32+ character secret (placeholder values are rejected on startup).
- **Registration & share links**: Open signup is off by default (`HIDESIGN_ALLOW_SIGNUP=false`; first registered user becomes `admin`). Public `/share/[slug]` links are off by default and toggled per project from **Share & Export** (`editor`, `admin`, and `owner` roles can enable, revoke, or rotate links).
- **Reverse-proxy SSO**: Only enable `HIDESIGN_TRUST_PROXY_USER_HEADER` behind a trusted proxy that strips and overwrites client-supplied identity headers; do not expose port `3000` directly.
- **Realtime rooms, mail & proxies**: WebSocket rooms (`/api/collab/ws`), notifications (`/api/notifications/stream`), and resumable SSE runs live inside the Node.js process (`apps/web/server.mjs`), so run a single instance or pin WebSocket/SSE traffic per workspace. Configure SMTP (`SMTP_HOST`) or Resend (`RESEND_API_KEY`) for outbound password-reset and mention emails (falls back to `.hidesign-data/mail-outbox.json`). Local TUN / Fake-IP proxies (Clash, Mihomo, Surge, Sing-box) are handled automatically during model calls and vision probes.

</details>

<details>
<summary>Project structure</summary>

| Path | Description |
| :--- | :--- |
| `apps/web` | Next.js 15 App Router UI and HTTP + WebSocket server (`apps/web/server.mjs`), covering `/`, `/p/[id]`, `/share/[slug]`, `/reset-password`, and ZIP / HTML / React / PDF export. |
| `packages/open-design-kit` | Standalone browser canvas and DOM editing modules (`edit-mode`, `sketch`, `draw-overlay`, `comments`, `genui`). |
| `packages/agent-core` | 3-stage agent runner, model router, local Codex/Claude MCP bridge (`localMcpServer.ts`), URL extractor, remote subscription sync, SSRF/proxy handling, and rate limits. |
| `packages/db` | Persistence layer for PostgreSQL + Drizzle ORM (`packages/db/drizzle/*.sql`) with S3/R2/MinIO mirroring, or local atomic JSON in `.hidesign-data/`, plus auth, RBAC, encrypted key store, and mail. |
| `packages/shared` | Shared project schema, Excalidraw CvRDT and 3-way merge logic, version diffing, style linter, RBAC rules, and `zh` / `en` translations. |
| `assets/` | 35 built-in design systems (`assets/design-systems/`), stage templates (`assets/templates/`), frontend skills (`assets/skills/`), and craft guides (`assets/craft/`). |

</details>

## Contributing

To add a built-in design system (`slug` matching `^[a-z0-9][a-z0-9-]{0,63}$`), create `assets/design-systems/<slug>/` containing `manifest.json`, `tokens.css`, `DESIGN.md`, and `components.html`, then register it in `assets/catalog.json`, `packages/shared/src/designSystemTaxonomy.ts`, and `packages/shared/src/i18nCatalog.ts`.

Before opening a PR:

1. Branch from `main` and keep user-facing UI strings updated in both English and Chinese (`packages/shared/src/i18nCatalog.ts`).
2. Never commit `.hidesign-data/`, `.env*`, local home paths, or private domains (`tests/opensource-data-separation.test.ts` audits all trackable files).
3. Run the verification suite locally:

```bash
npm run typecheck
npm test
npm run build
```

## License & Acknowledgments

Released under the [Apache License 2.0](./LICENSE).

Browser editing modules and the 35 built-in design systems are adapted from [nexu-io/open-design](https://github.com/nexu-io/open-design). HiDesign also builds on [Excalidraw](https://github.com/excalidraw/excalidraw), craft references from `anthropics/skills`, `pbakaus/impeccable`, and `referodesign/refero_skill`, and the self-hosted `MiSans VF` font.
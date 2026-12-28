<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/logo.svg" />
    <img src="./docs/assets/logo.svg" width="56" height="56" alt="HiDesign" />
  </picture>
</p>

<h1 align="center">HiDesign</h1>

<p align="center">
  面向产研团队的开源产品原型工作台 —— 从模糊想法直达可交互真实 HTML。
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <strong>简体中文</strong>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#三阶段工作流">三阶段工作流</a> ·
  <a href="#为产研团队打造">团队特性</a> ·
  <a href="#私有化部署">私有化部署</a> ·
  <a href="#参与贡献">参与贡献</a> ·
  <a href="./LICENSE">Apache-2.0</a>
</p>

<p align="center">
  <a href="https://github.com/YujxZJCN/HiDesign/releases/download/v0.1.0/hidesign-demo-en.mp4">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/demo-en.webp" alt="HiDesign 全流程演示 —— 从产品简报、Excalidraw 线框流到实时可交互 HTML 原型、画布直接编辑与版本视觉对比" width="1280" height="720" decoding="async" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/YujxZJCN/HiDesign/releases/download/v0.1.0/hidesign-demo-en.mp4">观看 1080p 完整高清演示视频 (MP4)</a>
</p>

HiDesign 将产品经理、设计师与前端工程师汇聚在同一个工作区中：先对齐需求范围与方向，再在白板上共创多屏流转线框，最后直接在真实可交互的 HTML 原型上精修并导出前端代码 —— 支持自带大模型 API Key 或复用本机 CLI，既可单机零依赖运行，也可通过 Docker 团队私有化部署。

## 快速开始

在本地通过一行命令直接启动（仅需 **Node.js 22+** 与 **npm**，无需安装 Docker 或外部数据库）：

```bash
git clone https://github.com/YujxZJCN/HiDesign.git && cd HiDesign && npm install && npm run dev
```

或使用官方预构建多架构 **Docker** 镜像（同时支持 `linux/amd64` 与 Apple Silicon `linux/arm64`）一行命令直接启动，无需本机配置 Node.js（`:latest` 对应最新稳定版 Release，也可指定 `:0.3.0` 等版本号锁定特定版本）：

```bash
docker run --rm -p 3000:3000 -v hidesign_data:/app/.hidesign-data ghcr.io/yujxzjcn/hidesign:latest
```

*（如需从本地源码构建镜像：`git clone https://github.com/YujxZJCN/HiDesign.git && cd HiDesign && docker build -t hidesign . && docker run --rm -p 3000:3000 -v hidesign_data:/app/.hidesign-data hidesign`。）*

浏览器打开 `http://localhost:3000`：

- 默认以本地单人免登模式启动（`HIDESIGN_AUTH_MODE=none`，宿主机 Node.js 默认仅监听 `127.0.0.1` 保障局域网安全，Docker 容器内监听 `0.0.0.0`），项目与加密密钥保存在 `.hidesign-data/` 目录（`0600` 权限，已被 Git 与 Docker 自动忽略）。
- **免配 Key 即刻上手**：首次打开首页点击 **「免配 Key 体验三阶段示范」**，即可一键载入涵盖「产品简报与方向卡 + 三屏 Excalidraw 线框流 + 三页面双主题四态可交互原型 + 多分支版本历史」的完整示范空间，直接体验画布点选改稿、四态切换与版本卷帘对比。
- 自动识别本机已登录的 `codex` 或 `claude` CLI；也可点击右上角 **「模型配置」** 填入云端供应商 API Key。

## 三阶段工作流

### 1. 想法（Idea）—— 对齐定位与范围

把一句话想法或粘贴的参考截图，结构化拆解为可随时编辑的 **产品简报（Product Brief）**、三张差异化 **产品方向卡（Product Directions，支持一键洗牌换方向）** 以及清晰的 `P0` / `P1` **功能范围清单**，在画界面前先达成团队共识。

<p align="center">
  <a href="./docs/assets/idea-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/idea-en.png" alt="HiDesign 想法阶段：产品简报、产品方向卡与 P0/P1 功能范围清单" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

### 2. 草图（Sketch）—— 共创多屏页面流转

在深度集成且针对 120Hz 触控/Apple Pencil 优化的 **Excalidraw** 白板上排布多屏低保真流程（内置 `手绘草图`、`干净灰盒`、`带批注线框` 预设与正交连线）。团队成员可同屏实时看到彼此光标并进行无冲突元素同步（CvRDT），跨阶段生成原型或引用 `@草图` 时自动光栅化补齐完整手绘视觉输入。

<p align="center">
  <a href="./docs/assets/sketch-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/sketch-en.png" alt="HiDesign 草图阶段：三屏 Excalidraw 线框流转" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

### 3. 原型（Prototype）—— 实时改稿与工程交付

在隔离沙箱中生成单页 SPA 或多页面可交互 HTML5 原型：

<p align="center">
  <a href="./docs/assets/prototype-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/prototype-en.png" alt="HiDesign 原型阶段：开启 Direct Edit 直接编辑按钮样式与文案" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

- **画布直接编辑（Direct Edit）**：点击任意渲染元素（包括弹窗、下拉菜单与浮层）直接修改文案、字号字重、间距、边框或色彩，改动实时回写 HTML 源码并支持 `⌘Z` / `⇧⌘Z` 撤销重做。
- **真像素圈选改稿与四态切换**：直接在预览画面上框选、画箭头或写批注，沙箱自动截取真实渲染像素底图叠加标注发给多模态模型精准局部修补；顶栏一键切换 `正常 / 空态 / 加载 / 异常` 四种业务状态及 `浅色 / 深色` 双主题。
- **工程代码交付**：支持导出可直接运行的 React 18 + Vite + Tailwind CSS v4 工程包（`ZIP`）、单文件离线交互 HTML、React `.tsx` 组件代码或打印级 PDF。

## 为产研团队打造

### 35 套开箱即用的品牌设计规范

内置 35 套精选设计规范（均包含 `DESIGN.md`、`tokens.css`、`components.html` 与 `manifest.json`），并配备生成前反 AI 套话风格校验器（Anti-Slop Linter），杜绝千篇一律的紫渐变与模板感。

<p align="center">
  <a href="./docs/assets/design-systems-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/design-systems-en.png" alt="HiDesign 设计规范库：内置 35 套规范，支持网址提炼、多格式导入与远程订阅" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

- **从任意在线网址提炼规范**：输入公开站点（如 `linear.app`、`stripe.com`、`vercel.com`），无头浏览器自动采集真实计算色板、字体族、明暗极性与圆角尺度。
- **导入团队既有 Token**：支持拖入 HiDesign `.json` 规范包、W3C / Figma Tokens Studio（`.tokens.json`、`.resolver.json`）、`tokens.css`、Tailwind `@theme` 或 `DESIGN.md`。
- **订阅远程规范源**：按工作空间订阅 GitHub 目录、Gist 或远程 JSON 目录，一键同步团队最新设计资产。

<details>
<summary>内置 GitHub 规范订阅预设源</summary>

- `github:VoltAgent/awesome-design-md/design-md`
- `github:google-labs-code/design.md/examples`
- `github:catppuccin/shadcn-ui/themes`
- `github:terrazzoapp/dtcg-examples`

</details>

### 多人实时评审与版本视觉对比

<p align="center">
  <a href="./docs/assets/versions-review-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/versions-review-en.png" alt="HiDesign 版本历史弹窗：分支树、里程碑标记、成员筛选与并排/卷帘视觉对比" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

- **多人实时协作**：内置原生 WebSocket 协同服务（自动降级 SSE），保证白板元素（CvRDT）与并发 HTML 修改（三路合并）跨成员毫秒级同步。
- **DOM 锚定批注、`@提及` 与外部评审链接**：将评审意见直接钉在具体 DOM 节点上，触发站内与邮件 `@mention` 实时通知；按需开启 `/share/[slug]` 公开评审链接供外部干系人免登审阅。
- **分支版本树与视觉 Diff**：每次覆盖前自动保存安全快照，支持标记里程碑、从任意历史节点拉出实验分支，以及并排 / 卷帘像素级视觉对比与 CSS Token 差异检查。
- **多空间与四级 RBAC 权限**：完整的工作空间数据隔离与 `owner` / `admin` / `editor` / `viewer` 四级角色管控，顶栏支持中英双语一键切换。

### 自带模型与本地 CLI（BYOK & Local CLI）

支持填入团队自己的 **OpenRouter**、**Anthropic**、**OpenAI**、**Google AI Studio (Gemini)**、**DeepSeek** 或任意兼容中转网关密钥（落盘采用 AES-256-GCM 加密，支持同模型区分不同中转 `baseUrl`），也可通过内置本地 MCP 桥接直接驱动本机已登录的 `codex` / `claude` CLI —— 零平台抽成，零供应商锁定。

<p align="center">
  <a href="./docs/assets/models-en.png">
    <img src="https://github.com/YujxZJCN/HiDesign/releases/download/v0.3.0/models-en.png" alt="HiDesign 模型配置弹窗：AES-256-GCM 加密密钥保险箱、已存多模型切换与本地 CLI 接入" width="1600" height="1000" loading="lazy" decoding="async" />
  </a>
</p>

## 私有化部署

使用 Docker Compose 一键编排 PostgreSQL 16、MinIO 对象存储与 HiDesign Web 服务供团队生产使用：

```bash
cp .env.example .env

# 生产环境启动前建议配置：
#   HIDESIGN_AUTH_MODE=accounts        # 或 password
#   HIDESIGN_ENCRYPTION_KEY=$(openssl rand -base64 36)
#   HIDESIGN_INVITE_CODE=...           # 推荐开启团队注册邀请码

docker compose up -d --build
```

`docker-compose.yml` 会自动拉起 PostgreSQL 16（Web 容器启动前通过 `scripts/docker-start.mjs` 自动执行幂等 `db:migrate`）、锁定版本的 MinIO 对象存储（带 SHA-256 增量同步），以及运行在非特权 `node` 用户下的 `apps/web`（内置 `/api/health` 健康检查、`chromium + font-noto-cjk` 无头网页规范提取能力与 `HIDESIGN_ENABLE_LOCAL_CLI=false` 安全隔离）。PostgreSQL 与 MinIO 默认仅绑定宿主机 `127.0.0.1`。

<details>
<summary>鉴权模式、反向代理 SSO、邮件通知、数据库迁移与生产安全说明</summary>

#### 鉴权模式（`HIDESIGN_AUTH_MODE`）

| 模式 | 适用场景 | 配置说明 |
| :--- | :--- | :--- |
| `none` *（默认）* | 个人本机开发 | 零配置开箱即用；默认绑定 `127.0.0.1`，隐藏多账号 UI 并允许检测本机 `codex` / `claude` CLI。 |
| `password` | 个人云主机 | 单一口令保护共享工作区。需配置 `HIDESIGN_AUTH_MODE=password`、`HIDESIGN_ACCESS_PASSWORD` 及 32 位以上 `HIDESIGN_ENCRYPTION_KEY`。 |
| `accounts` | 团队协作空间 | 独立账号、多工作空间、四级 RBAC、`@mention` 通知与找回密码。需配置 `HIDESIGN_AUTH_MODE=accounts` 与 `HIDESIGN_ENCRYPTION_KEY`。可选：`HIDESIGN_INVITE_CODE`、`HIDESIGN_ALLOW_SIGNUP`、`HIDESIGN_SHARED_WORKSPACE=true` 或企业反向代理 SSO（`HIDESIGN_TRUST_PROXY_USER_HEADER`、`HIDESIGN_TRUST_PROXY_ADMIN_USERS`，兼容 Authelia、Authentik、Cloudflare Access、OAuth2 Proxy）。 |

#### 独立执行外部 PostgreSQL 迁移

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/hidesign npm run db:migrate
```

#### 生产环境安全要点

- **加密主密钥**：在 `NODE_ENV=production` 且启用 `password` 或 `accounts` 模式时，`HIDESIGN_ENCRYPTION_KEY` 必须为 32 字符以上的高熵随机密钥（示例占位值会在启动时被拒绝）。
- **跨站请求与权限隔离**：全局 `/api/*` 变更接口内置 `Origin` / `Host` 同源 CSRF 守卫；`accounts` 模式下仅 `owner` 与 `admin`（具备 `vault:manage` 权限）可配置或覆盖模型网关策略。
- **注册与公开分享**：开放注册默认关闭（`HIDESIGN_ALLOW_SIGNUP=false`，首个注册账号自动成为管理员）；项目 `/share/[slug]` 公开评审链接默认关闭，由具备分享权限的成员在「分享与导出」中按项目单独开启、重置或关闭。
- **反向代理 SSO**：仅在已剥离并覆写客户端伪造身份头的可信反向代理后开启 `HIDESIGN_TRUST_PROXY_USER_HEADER`，切勿将 `:3000` 端口直接暴露至公网。
- **实时房间、邮件与代理兼容**：WebSocket 协同房间（`/api/collab/ws`）、实时通知流（`/api/notifications/stream`）与可恢复 Agent 流驻留在 Node.js 进程内（`apps/web/server.mjs`），多副本部署时请启用会话保持。配置 SMTP（`SMTP_HOST`）或 Resend（`RESEND_API_KEY`）即可发送找回密码与 `@提及` 邮件（未配置时自动落盘至 `.hidesign-data/mail-outbox.json`）。内置本地 TUN / Fake-IP 代理环境（Clash、Mihomo、Surge、Sing-box）自动识别与兼容。

</details>

<details>
<summary>仓库目录结构</summary>

| 路径 | 说明 |
| :--- | :--- |
| `apps/web` | Next.js 15 App Router 前端与自定义 HTTP + WebSocket 服务（`apps/web/server.mjs`），涵盖 `/`、`/p/[id]`、`/share/[slug]`、`/reset-password`、`/api/health` 及 ZIP / HTML / React / PDF 导出。 |
| `packages/open-design-kit` | 独立浏览器画布与 DOM 编辑核心包（`edit-mode`、`sketch`、`draw-overlay`、`comments`、`genui`）。 |
| `packages/agent-core` | 三阶段 Agent 编排引擎、模型路由、流式超时看门狗、本地 Codex/Claude MCP 桥接（`localMcpServer.ts`）、在线网址规范提炼、远程订阅同步与 SSRF/代理防护。 |
| `packages/db` | PostgreSQL + Drizzle ORM（`packages/db/drizzle/*.sql`）与 S3/R2/MinIO SHA-256 增量镜像，或本地 `.hidesign-data/` 原子 JSON 存储；含鉴权、RBAC、加密密钥保险箱、内置示范项目与邮件模块。 |
| `packages/shared` | 跨端项目数据结构、轻量列表摘要 `ProjectListSummary`、Excalidraw CvRDT 与三路合并、版本 Diff、反套话风格 Lint、权限矩阵与中英双语词典。 |
| `assets/` | 内置 35 套品牌设计规范（`assets/design-systems/`）、阶段模板（`assets/templates/`）、前端生成技能（`assets/skills/`）与视觉工艺指南（`assets/craft/`）。 |

</details>

## 参与贡献

如需新增内置设计规范（`slug` 须匹配 `^[a-z0-9][a-z0-9-]{0,63}$`），请在 `assets/design-systems/<slug>/` 下创建 `manifest.json`、`tokens.css`、`DESIGN.md` 与 `components.html`，并同步注册至 `assets/catalog.json`、`packages/shared/src/designSystemTaxonomy.ts` 与 `packages/shared/src/i18nCatalog.ts`。

提交 Pull Request 前请确认：

1. 从 `main` 分支切出特性分支，并保持用户可见文案在中英双语词典（`packages/shared/src/i18nCatalog.ts`）中同步覆盖。
2. 严禁提交 `.hidesign-data/`、`.env*`、本机绝对路径或私有域名（`tests/opensource-data-separation.test.ts` 会对全仓可追踪文件执行自动审计）。
3. 在本地完整跑通类型检查、自动化测试与生产构建（测试请使用独立临时 `HIDESIGN_DATA_DIR`）：

```bash
npm run typecheck
npm test
npm run build
```

## 开源许可与致谢

本项目基于 [Apache License 2.0](./LICENSE) 协议开源。

浏览器端编辑模块与 35 套内置设计规范改编自 [nexu-io/open-design](https://github.com/nexu-io/open-design)；白板能力基于 [Excalidraw](https://github.com/excalidraw/excalidraw)，设计工艺指南参考了 `anthropics/skills`、`pbakaus/impeccable` 与 `referodesign/refero_skill`，界面中文字体采用自托管的 `MiSans VF`。

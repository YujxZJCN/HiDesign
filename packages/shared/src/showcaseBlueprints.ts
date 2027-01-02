import type {
  ArtifactVersionRecord,
  ChatTurnRecord,
  ProductGraph,
  ProjectRecord,
  UiLocale,
} from './index';
import { computeSketchContentRev } from './sketchSemantic';
import { computeIdeaContentRev } from './stageWorkflow';

export interface ShowcaseBlueprintSummary {
  slug: string;
  title: string;
  enTitle: string;
  subtitle: string;
  enSubtitle: string;
  designSystemSlug: string;
  screenCount: number;
  sketchElementCount: number;
  versionCount: number;
}

export const SHOWCASE_BLUEPRINT_CATALOG: readonly ShowcaseBlueprintSummary[] = [
  {
    slug: 'roastery-subscription-flow',
    title: '砚山烘焙工坊 · 豆单订阅与自提全流程',
    enTitle: 'Yanshan Roastery · Bean Subscription & Pickup',
    subtitle: '含完整简报与方向卡、三屏线框流、多页双主题四态原型与多分支版本记录',
    enSubtitle:
      'Complete product brief & directions, 3-screen wireframe flow, 3-page dual-theme 4-state prototype & multi-branch version history',
    designSystemSlug: 'claude',
    screenCount: 3,
    sketchElementCount: 25,
    versionCount: 6,
  },
] as const;

function makeExcalidrawBox(params: {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: 'solid' | 'hachure';
  strokeStyle?: 'solid' | 'dashed';
  strokeWidth?: number;
  boundTextId?: string;
  roundness?: boolean;
}) {
  return {
    id: params.id,
    type: 'rectangle',
    x: params.x,
    y: params.y,
    width: params.w,
    height: params.h,
    angle: 0,
    strokeColor: params.strokeColor || '#2c2b28',
    backgroundColor: params.backgroundColor || 'transparent',
    fillStyle: params.fillStyle || 'solid',
    strokeWidth: params.strokeWidth ?? 1.5,
    strokeStyle: params.strokeStyle || 'solid',
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: params.roundness === false ? null : { type: 3 },
    seed: 1042,
    version: 2,
    versionNonce: 2048,
    isDeleted: false,
    boundElements: params.boundTextId ? [{ id: params.boundTextId, type: 'text' }] : [],
    updated: 1735689600000,
    link: null,
    locked: false,
  };
}

function makeExcalidrawText(params: {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  fontSize?: number;
  strokeColor?: string;
  containerId?: string | null;
  textAlign?: 'left' | 'center';
}) {
  return {
    id: params.id,
    type: 'text',
    x: params.x,
    y: params.y,
    width: params.w,
    height: params.h,
    angle: 0,
    strokeColor: params.strokeColor || '#181715',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 1,
    strokeStyle: 'solid',
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 2088,
    version: 2,
    versionNonce: 4096,
    isDeleted: false,
    boundElements: [],
    updated: 1735689600000,
    link: null,
    locked: false,
    text: params.text,
    fontSize: params.fontSize ?? 15,
    fontFamily: 2,
    textAlign: params.textAlign || (params.containerId ? 'center' : 'left'),
    verticalAlign: params.containerId ? 'middle' : 'top',
    containerId: params.containerId ?? null,
    originalText: params.text,
    lineHeight: 1.25,
  };
}

function makeExcalidrawArrow(params: {
  id: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  labelId?: string;
}) {
  return {
    id: params.id,
    type: 'arrow',
    x: params.x,
    y: params.y,
    width: Math.abs(params.dx),
    height: Math.max(2, Math.abs(params.dy)),
    angle: 0,
    strokeColor: '#b84a27',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: { type: 2 },
    seed: 3099,
    version: 2,
    versionNonce: 8192,
    isDeleted: false,
    boundElements: params.labelId ? [{ id: params.labelId, type: 'text' }] : [],
    updated: 1735689600000,
    link: null,
    locked: false,
    points: [
      [0, 0],
      [params.dx, params.dy],
    ],
    lastCommittedPoint: null,
    startBinding: null,
    endBinding: null,
    startArrowhead: null,
    endArrowhead: 'arrow',
  };
}

function buildRoasterySketchSceneJson(isEn: boolean): string {
  const elements = [
    // Screen 1: Bean Roster & Flavor Filter
    makeExcalidrawText({
      id: 'sk-t-s1',
      x: 40,
      y: 26,
      w: 280,
      h: 24,
      text: isEn ? '01 · Seasonal Roster (index.html)' : '01 · 当季豆单与风味筛选 (index.html)',
      fontSize: 16,
      strokeColor: '#57554e',
    }),
    makeExcalidrawBox({
      id: 'sk-f1',
      x: 40,
      y: 60,
      w: 360,
      h: 440,
      backgroundColor: '#faf9f5',
      strokeColor: '#2c2b28',
    }),
    makeExcalidrawBox({
      id: 'sk-f1-nav',
      x: 58,
      y: 78,
      w: 324,
      h: 40,
      backgroundColor: '#f1efe8',
      boundTextId: 'sk-f1-nav-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f1-nav-txt',
      x: 70,
      y: 88,
      w: 300,
      h: 20,
      text: isEn ? 'Yanshan Roastery  |  Roster · Subscribe · Orders' : '砚山烘焙  |  当季豆单 · 周期订阅 · 自提批次',
      fontSize: 13,
      containerId: 'sk-f1-nav',
    }),
    makeExcalidrawBox({
      id: 'sk-f1-filter',
      x: 58,
      y: 132,
      w: 324,
      h: 36,
      strokeStyle: 'dashed',
      boundTextId: 'sk-f1-filter-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f1-filter-txt',
      x: 70,
      y: 140,
      w: 300,
      h: 20,
      text: isEn ? 'Filter: [All] [Floral Light] [Nutty Medium]' : '烘焙度筛选：[全部批次] [浅烘花果] [中深坚果]',
      fontSize: 12,
      containerId: 'sk-f1-filter',
    }),
    makeExcalidrawBox({
      id: 'sk-f1-c1',
      x: 58,
      y: 184,
      w: 154,
      h: 180,
      backgroundColor: '#ffffff',
      boundTextId: 'sk-f1-c1-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f1-c1-txt',
      x: 68,
      y: 230,
      w: 134,
      h: 88,
      text: isEn
        ? 'Yunnan Washed\nBergamot · Jasmine\n¥68 / 200g'
        : '孟连水洗 · 栀子柑橘\n浅烘 · 手冲推荐\n¥68 / 200g',
      fontSize: 13,
      containerId: 'sk-f1-c1',
    }),
    makeExcalidrawBox({
      id: 'sk-f1-c2',
      x: 228,
      y: 184,
      w: 154,
      h: 180,
      backgroundColor: '#ffffff',
      boundTextId: 'sk-f1-c2-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f1-c2-txt',
      x: 238,
      y: 230,
      w: 134,
      h: 88,
      text: isEn
        ? 'Guji Natural\nWhite Peach · Cocoa\n¥76 / 200g'
        : '古吉日晒 · 白桃可可\n中浅烘 · 冰冲两用\n¥76 / 200g',
      fontSize: 13,
      containerId: 'sk-f1-c2',
    }),
    makeExcalidrawBox({
      id: 'sk-f1-cta',
      x: 58,
      y: 384,
      w: 324,
      h: 48,
      backgroundColor: '#b84a27',
      strokeColor: '#b84a27',
      boundTextId: 'sk-f1-cta-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f1-cta-txt',
      x: 80,
      y: 398,
      w: 280,
      h: 20,
      text: isEn ? 'Configure Grind & Cadence →' : '定制研磨度与配送周期 →',
      fontSize: 14,
      strokeColor: '#ffffff',
      containerId: 'sk-f1-cta',
    }),

    // Connector 1 -> 2
    makeExcalidrawArrow({
      id: 'sk-arr-1-2',
      x: 408,
      y: 280,
      dx: 84,
      dy: 0,
      labelId: 'sk-arr-1-2-txt',
    }),
    makeExcalidrawText({
      id: 'sk-arr-1-2-txt',
      x: 416,
      y: 254,
      w: 68,
      h: 18,
      text: isEn ? 'Select lot' : '选豆配置',
      fontSize: 12,
      strokeColor: '#b84a27',
      containerId: 'sk-arr-1-2',
    }),

    // Screen 2: Subscription & Grind Configurator
    makeExcalidrawText({
      id: 'sk-t-s2',
      x: 500,
      y: 26,
      w: 320,
      h: 24,
      text: isEn ? '02 · Cadence & Grind (subscription.html)' : '02 · 订阅周期与研磨度 (subscription.html)',
      fontSize: 16,
      strokeColor: '#57554e',
    }),
    makeExcalidrawBox({
      id: 'sk-f2',
      x: 500,
      y: 60,
      w: 360,
      h: 440,
      backgroundColor: '#faf9f5',
      strokeColor: '#2c2b28',
    }),
    makeExcalidrawBox({
      id: 'sk-f2-grind',
      x: 518,
      y: 88,
      w: 324,
      h: 112,
      backgroundColor: '#ffffff',
      boundTextId: 'sk-f2-grind-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f2-grind-txt',
      x: 530,
      y: 116,
      w: 300,
      h: 56,
      text: isEn
        ? 'Grind Preset\nWhole Bean  |  V60 Pour-over  |  Espresso'
        : '研磨刻度预设\n整豆寄送  |  V60 手冲中细  |  意式浓缩细粉',
      fontSize: 13,
      containerId: 'sk-f2-grind',
    }),
    makeExcalidrawBox({
      id: 'sk-f2-plan',
      x: 518,
      y: 218,
      w: 324,
      h: 124,
      backgroundColor: '#ffffff',
      boundTextId: 'sk-f2-plan-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f2-plan-txt',
      x: 530,
      y: 250,
      w: 300,
      h: 60,
      text: isEn
        ? 'Roast Cadence & Summary\nBi-weekly · 2 bags · Live Subtotal ¥128'
        : '烘焙寄送频次与试算\n双周鲜烘 · 每次 2 袋 · 预计 ¥128/期',
      fontSize: 13,
      containerId: 'sk-f2-plan',
    }),
    makeExcalidrawBox({
      id: 'sk-f2-cta',
      x: 518,
      y: 384,
      w: 324,
      h: 48,
      backgroundColor: '#181715',
      strokeColor: '#181715',
      boundTextId: 'sk-f2-cta-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f2-cta-txt',
      x: 540,
      y: 398,
      w: 280,
      h: 20,
      text: isEn ? 'Confirm & View Pickup Pass →' : '锁定期次并查看自提凭证 →',
      fontSize: 14,
      strokeColor: '#ffffff',
      containerId: 'sk-f2-cta',
    }),

    // Connector 2 -> 3
    makeExcalidrawArrow({
      id: 'sk-arr-2-3',
      x: 868,
      y: 280,
      dx: 84,
      dy: 0,
      labelId: 'sk-arr-2-3-txt',
    }),
    makeExcalidrawText({
      id: 'sk-arr-2-3-txt',
      x: 876,
      y: 254,
      w: 68,
      h: 18,
      text: isEn ? 'Lock batch' : '生成凭证',
      fontSize: 12,
      strokeColor: '#b84a27',
      containerId: 'sk-arr-2-3',
    }),

    // Screen 3: Roast Timeline & Store Pickup
    makeExcalidrawText({
      id: 'sk-t-s3',
      x: 960,
      y: 26,
      w: 320,
      h: 24,
      text: isEn ? '03 · Roast & Pickup (orders.html)' : '03 · 烘焙批次与自提凭证 (orders.html)',
      fontSize: 16,
      strokeColor: '#57554e',
    }),
    makeExcalidrawBox({
      id: 'sk-f3',
      x: 960,
      y: 60,
      w: 360,
      h: 440,
      backgroundColor: '#faf9f5',
      strokeColor: '#2c2b28',
    }),
    makeExcalidrawBox({
      id: 'sk-f3-pass',
      x: 978,
      y: 88,
      w: 324,
      h: 170,
      backgroundColor: '#ffffff',
      boundTextId: 'sk-f3-pass-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f3-pass-txt',
      x: 992,
      y: 136,
      w: 296,
      h: 74,
      text: isEn
        ? 'Pickup Code #YS-208\nRoasted Wed 08:30 · Resting 48h\nCounter B · Ready Fri 10:00'
        : '到店自提码 #YS-208\n周三 08:30 出炉 · 养豆排气 48h\n周五 10:00 起吧台免排队取豆',
      fontSize: 13,
      containerId: 'sk-f3-pass',
    }),
    makeExcalidrawBox({
      id: 'sk-f3-log',
      x: 978,
      y: 276,
      w: 324,
      h: 156,
      backgroundColor: '#f1efe8',
      boundTextId: 'sk-f3-log-txt',
    }),
    makeExcalidrawText({
      id: 'sk-f3-log-txt',
      x: 992,
      y: 320,
      w: 296,
      h: 68,
      text: isEn
        ? 'Brew Recipe Card\n93°C · 1:15.5 · 2m 15s total\nSkip or reschedule next roast'
        : '随袋冲煮参数卡\n93°C 水温 · 1:15.5 粉水比 · 2分15秒\n支持一键顺延下期烘焙',
      fontSize: 13,
      containerId: 'sk-f3-log',
    }),
  ];

  return JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'https://github.com/YujxZJCN/HiDesign',
    elements,
    appState: {
      viewBackgroundColor: '#fcfbf9',
      gridSize: null,
    },
    files: {},
  });
}

const SHARED_ROASTERY_CSS = `
  :root {
    --bg: #faf9f5;
    --surface: #ffffff;
    --surface-subtle: #f2f0e8;
    --fg: #181715;
    --fg-2: #3d3c37;
    --muted: #6e6c64;
    --border: rgba(24, 23, 21, 0.11);
    --accent: #b84a27;
    --accent-on: #ffffff;
    --radius-sm: 6px;
    --radius-md: 10px;
    --radius-lg: 14px;
    --font-body: "MiSans", "PingFang SC", "Noto Sans SC", system-ui, -apple-system, sans-serif;
  }
  html[data-theme="dark"] {
    --bg: #141413;
    --surface: #1e1e1c;
    --surface-subtle: #272623;
    --fg: #f5f3ec;
    --fg-2: #d6d3c9;
    --muted: #9c998f;
    --border: rgba(245, 243, 236, 0.14);
    --accent: #d46946;
    --accent-on: #ffffff;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font-body);
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    max-width: 1080px;
    margin: 0 auto;
    padding: 24px 28px 56px;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--border);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 600;
    font-size: 16px;
    color: var(--fg);
    text-decoration: none;
    white-space: nowrap;
  }
  .brand-dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    background: var(--accent);
    flex-shrink: 0;
  }
  .nav-links {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .nav-link {
    padding: 6px 12px;
    border-radius: var(--radius-sm);
    font-size: 13px;
    color: var(--muted);
    text-decoration: none;
    white-space: nowrap;
    flex-shrink: 0;
    border: 1px solid transparent;
    transition: color 0.15s ease, background 0.15s ease;
  }
  .nav-link:hover {
    color: var(--fg);
    background: var(--surface-subtle);
  }
  .nav-link.active {
    color: var(--fg);
    font-weight: 600;
    background: var(--surface);
    border-color: var(--border);
  }
  .hero-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: 20px;
    margin-top: 28px;
    margin-bottom: 22px;
  }
  .eyebrow {
    font-size: 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--accent);
    letter-spacing: 0.02em;
    margin: 0 0 6px;
  }
  h1 {
    margin: 0;
    font-size: 26px;
    line-height: 1.25;
    font-weight: 650;
  }
  .lead {
    margin: 8px 0 0;
    max-width: 600px;
    font-size: 14px;
    color: var(--muted);
  }
  .pill-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pill-btn {
    padding: 7px 13px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg-2);
    font-size: 12.5px;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .pill-btn[aria-pressed="true"] {
    background: var(--fg);
    color: var(--bg);
    border-color: var(--fg);
    font-weight: 500;
  }
  .grid-3 {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(275px, 1fr));
    gap: 16px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 20px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 16px;
  }
  .lot-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--surface-subtle);
    color: var(--fg-2);
    font-size: 11.5px;
  }
  .card h2 {
    margin: 8px 0 6px;
    font-size: 17px;
    line-height: 1.35;
  }
  .flavor-notes {
    margin: 0;
    font-size: 13.5px;
    color: var(--fg-2);
  }
  .spec-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
    font-size: 12px;
    color: var(--muted);
  }
  .spec-list strong {
    display: block;
    color: var(--fg);
    font-weight: 600;
  }
  .card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding-top: 4px;
  }
  .price {
    font-size: 16px;
    font-weight: 650;
  }
  .price span {
    font-size: 12px;
    font-weight: 400;
    color: var(--muted);
  }
  .btn-primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--accent);
    background: var(--accent);
    color: var(--accent-on);
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .btn-secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px 13px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg);
    font-size: 13px;
    text-decoration: none;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .state-panel {
    margin-top: 28px;
    padding: 36px 28px;
    border-radius: var(--radius-md);
    border: 1px solid var(--border);
    background: var(--surface);
    text-align: center;
  }
  .skel-row {
    height: 14px;
    border-radius: 6px;
    background: var(--surface-subtle);
    margin: 10px auto;
    max-width: 420px;
  }
`;

function buildRoasteryIndexHtml(opts: { variant: 'v1' | 'current' | 'compact'; isEn: boolean }): string {
  const { variant, isEn } = opts;
  const heading =
    variant === 'v1'
      ? isEn
        ? 'Weekly Small-Lot Roast List'
        : '本周微批次鲜烘豆单（初稿）'
      : variant === 'compact'
        ? isEn
          ? 'Barista Quick-Dial Bean Roster'
          : '吧台速览 · 当季鲜烘豆单'
        : isEn
          ? 'Wednesday Small-Lot Roast Roster'
          : '周三微批次 · 当季鲜烘豆单';

  const sublead =
    variant === 'compact'
      ? isEn
        ? 'High-density counter view pairing Agtron roast numbers with extraction ratios.'
        : '面向门店吧台与熟客复购的紧凑参数视图，直列色值、粉水比与余量。'
      : isEn
        ? 'Roasted every Wednesday morning in 12kg batches. Filter by roast profile and lock your grind before Tuesday 20:00.'
        : '每周三清晨 12kg 小锅鲜烘，周二 20:00 截单锁豆。支持按风味象限筛选并定制手冲或意式研磨刻度。';

  return `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${isEn ? 'Yanshan Roastery · Seasonal Roster' : '砚山烘焙工坊 · 当季鲜烘豆单'}</title>
  <style>${SHARED_ROASTERY_CSS}
    ${variant === 'compact' ? '.card { padding: 14px 16px; gap: 10px; } h1 { font-size: 22px; }' : ''}
    .drawer-note {
      margin-top: 20px;
      padding: 16px 18px;
      border-radius: var(--radius-md);
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 13px;
    }
  </style>
</head>
<body>
  <div class="shell" data-od-id="roastery-index-shell">
    <header class="topbar" data-od-id="roastery-topbar">
      <a href="index.html" data-nav-target="index.html" class="brand" data-od-id="roastery-brand">
        <span class="brand-dot"></span>
        <span>${isEn ? 'Yanshan Roastery' : '砚山烘焙工坊'}</span>
      </a>
      <nav class="nav-links" data-od-id="roastery-nav">
        <a href="index.html" data-nav-target="index.html" class="nav-link active" data-od-id="nav-roster">${isEn ? 'Seasonal Roster' : '当季豆单'}</a>
        <a href="subscription.html" data-nav-target="subscription.html" class="nav-link" data-od-id="nav-sub">${isEn ? 'Cadence & Grind' : '周期订阅'}</a>
        <a href="orders.html" data-nav-target="orders.html" class="nav-link" data-od-id="nav-orders">${isEn ? 'Pickup Pass (#YS-208)' : '自提凭证 (#YS-208)'}</a>
      </nav>
    </header>

    <main data-hidesign-main data-od-id="roastery-index-main">
      <div data-hidesign-state-view="populated">
        <section class="hero-row" data-od-id="roastery-hero">
          <div>
            <p class="eyebrow" data-od-id="roastery-eyebrow">${isEn ? 'BATCH #42 · ROASTING WED 08:30' : '第 42 期烘焙批次 · 周三 08:30 开炉'}</p>
            <h1 data-od-id="roastery-h1">${heading}</h1>
            <p class="lead" data-od-id="roastery-lead">${sublead}</p>
          </div>
          ${
            variant === 'v1'
              ? ''
              : `<div class="pill-bar" role="group" aria-label="Roast profile filter" data-od-id="roastery-filter-bar">
            <button type="button" class="pill-btn" data-filter="all" aria-pressed="true" data-od-id="filter-all">${isEn ? 'All Lots (3)' : '全部批次 (3)'}</button>
            <button type="button" class="pill-btn" data-filter="floral" aria-pressed="false" data-od-id="filter-floral">${isEn ? 'Light · Floral' : '浅烘 · 花果茶感'}</button>
            <button type="button" class="pill-btn" data-filter="nutty" aria-pressed="false" data-od-id="filter-nutty">${isEn ? 'Medium · Cocoa' : '中深 · 坚果可可'}</button>
          </div>`
          }
        </section>

        <section class="grid-3" id="bean-grid" data-od-id="roastery-bean-grid">
          <article class="card" data-profile="floral" data-od-id="bean-card-menglian">
            <div>
              <div class="lot-meta">
                <span>LOT 01 · YUNNAN</span>
                <span class="badge">${isEn ? 'Light Roast · Agtron 74' : '浅烘 · Agtron 74'}</span>
              </div>
              <h2 data-od-id="bean-title-menglian">${isEn ? 'Menglian Washed · Gardenia & Bergamot' : '孟连天宇水洗 · 栀子与佛手柑'}</h2>
              <p class="flavor-notes">${isEn ? 'Crisp white floral aroma with honey-pomelo sweetness and oolong finish.' : '入口清晰的白花香气，中段蜜柚果汁甜感，尾韵干净如高山乌龙。'}</p>
            </div>
            <div>
              <div class="spec-list">
                <div><span>${isEn ? 'Altitude' : '产区海拔'}</span><strong>1,750m</strong></div>
                <div><span>${isEn ? 'Recommended' : '建议冲煮'}</span><strong>93°C · 1:15.5</strong></div>
              </div>
              <div class="card-footer" style="margin-top:14px;">
                <div class="price" data-od-id="bean-price-menglian">¥68 <span>/ 200g</span></div>
                <a href="subscription.html?lot=menglian" data-nav-target="subscription.html" class="btn-primary" data-od-id="bean-cta-menglian">${isEn ? 'Subscribe Lot' : '加入订阅'}</a>
              </div>
            </div>
          </article>

          <article class="card" data-profile="floral" data-od-id="bean-card-guji">
            <div>
              <div class="lot-meta">
                <span>LOT 02 · ETHIOPIA</span>
                <span class="badge">${isEn ? 'Light-Med · Agtron 68' : '中浅烘 · Agtron 68'}</span>
              </div>
              <h2 data-od-id="bean-title-guji">${isEn ? 'Guji Uraga Natural · White Peach' : '古吉乌拉嘎日晒 · 白桃与百香果'}</h2>
              <p class="flavor-notes">${isEn ? 'Ripe stone-fruit juiciness balanced by milk-chocolate body, great hot or iced.' : '饱满成熟的核果甜香与百香果酸质，冷热冲煮皆宜，层次明快。'}</p>
            </div>
            <div>
              <div class="spec-list">
                <div><span>${isEn ? 'Altitude' : '产区海拔'}</span><strong>2,150m</strong></div>
                <div><span>${isEn ? 'Remaining' : '本期余量'}</span><strong>18 ${isEn ? 'bags' : '袋'}</strong></div>
              </div>
              <div class="card-footer" style="margin-top:14px;">
                <div class="price" data-od-id="bean-price-guji">¥76 <span>/ 200g</span></div>
                <a href="subscription.html?lot=guji" data-nav-target="subscription.html" class="btn-primary" data-od-id="bean-cta-guji">${isEn ? 'Subscribe Lot' : '加入订阅'}</a>
              </div>
            </div>
          </article>

          <article class="card" data-profile="nutty" data-od-id="bean-card-huila">
            <div>
              <div class="lot-meta">
                <span>LOT 03 · COLOMBIA</span>
                <span class="badge">${isEn ? 'Med-Dark · Agtron 58' : '中深烘 · Agtron 58'}</span>
              </div>
              <h2 data-od-id="bean-title-huila">${isEn ? 'Huila El Mirador · Roasted Hazelnut' : '蕙兰望岳庄园 · 烤榛果与黑巧'}</h2>
              <p class="flavor-notes">${isEn ? 'Syrupy caramel crema built for flat whites, moka pots, and mellow drip.' : '醇厚焦糖与烘烤榛果油脂，加奶制成澳白或摩卡壶萃取尤为浓郁。'}</p>
            </div>
            <div>
              <div class="spec-list">
                <div><span>${isEn ? 'Altitude' : '产区海拔'}</span><strong>1,680m</strong></div>
                <div><span>${isEn ? 'Recommended' : '建议萃取'}</span><strong>${isEn ? 'Espresso / Drip' : '意式 / 浓郁手冲'}</strong></div>
              </div>
              <div class="card-footer" style="margin-top:14px;">
                <div class="price" data-od-id="bean-price-huila">¥64 <span>/ 200g</span></div>
                <a href="subscription.html?lot=huila" data-nav-target="subscription.html" class="btn-primary" data-od-id="bean-cta-huila">${isEn ? 'Subscribe Lot' : '加入订阅'}</a>
              </div>
            </div>
          </article>
        </section>

        <div class="drawer-note" id="cupping-banner" data-od-id="roastery-cupping-banner">
          <div>
            <strong id="cupping-status">${isEn ? 'Saturday Free Cupping · 14:00 at Yanshan Bar' : '周六门店公开杯测 · 14:00 砚山吧台'}</strong>
            <span style="color:var(--muted);margin-left:8px;">${isEn ? 'Subscribers taste next week’s sample roast gratis.' : '订阅熟客可免费试饮下周实验微批次生豆样品。'}</span>
          </div>
          <button type="button" class="btn-secondary" id="reserve-cupping-btn" data-od-id="reserve-cupping-btn">${isEn ? 'Reserve Seat' : '预约杯测席位'}</button>
        </div>
      </div>

      <div data-hidesign-state-view="empty" class="state-panel" data-od-id="roastery-empty-state">
        <h2>${isEn ? 'All Wednesday roast slots are spoken for' : '本周三鲜烘批次已全部订满'}</h2>
        <p style="color:var(--muted);font-size:13.5px;max-width:440px;margin:8px auto 18px;">${isEn ? 'Next green-bean cupping lands Friday afternoon. Join the priority list for Batch #43.' : '第 43 期生豆将于周五下午完成样品烘焙，开启下期订阅提醒即可优先锁豆。'}</p>
        <a href="subscription.html" data-nav-target="subscription.html" class="btn-primary">${isEn ? 'Pre-lock Next Week' : '预留第 43 期席位'}</a>
      </div>

      <div data-hidesign-state-view="loading" class="state-panel" data-od-id="roastery-loading-state">
        <div class="skel-row" style="width:45%;"></div>
        <div class="skel-row" style="width:75%;"></div>
        <div class="skel-row" style="width:62%;"></div>
        <p style="color:var(--muted);font-size:12.5px;margin-top:16px;">${isEn ? 'Syncing live drum inventory from roastery log...' : '正在同步烘焙工坊实时余量与杯测色值...'}</p>
      </div>

      <div data-hidesign-state-view="error" class="state-panel" data-od-id="roastery-error-state">
        <h2>${isEn ? 'Roastery inventory feed temporarily unreachable' : '暂时无法同步工坊实时余量'}</h2>
        <p style="color:var(--muted);font-size:13.5px;max-width:420px;margin:8px auto 18px;">${isEn ? 'Your active subscription and Friday pickup pass remain valid offline.' : '网络连接波动，您已生效的周期订阅与周五到店自提码不受影响。'}</p>
        <a href="orders.html" data-nav-target="orders.html" class="btn-secondary">${isEn ? 'Open Offline Pickup Pass' : '查看已生成的自提凭证'}</a>
      </div>
    </main>
  </div>

  <script>
    (function () {
      var buttons = document.querySelectorAll('[data-filter]');
      var cards = document.querySelectorAll('#bean-grid [data-profile]');
      buttons.forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = btn.getAttribute('data-filter') || 'all';
          buttons.forEach(function (b) {
            b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
          });
          cards.forEach(function (card) {
            var match = target === 'all' || card.getAttribute('data-profile') === target;
            card.style.display = match ? 'flex' : 'none';
          });
        });
      });

      var cupBtn = document.getElementById('reserve-cupping-btn');
      var cupStatus = document.getElementById('cupping-status');
      var reserved = false;
      if (cupBtn && cupStatus) {
        cupBtn.addEventListener('click', function () {
          reserved = !reserved;
          cupBtn.textContent = reserved
            ? ${JSON.stringify(isEn ? 'Seat Reserved (#07)' : '已预留席位 (#07)')}
            : ${JSON.stringify(isEn ? 'Reserve Seat' : '预约杯测席位')};
          cupStatus.textContent = reserved
            ? ${JSON.stringify(isEn ? 'Confirmed · Saturday 14:00 Cupping Seat #07' : '预约成功 · 周六 14:00 吧台杯测 #07 席位')}
            : ${JSON.stringify(isEn ? 'Saturday Free Cupping · 14:00 at Yanshan Bar' : '周六门店公开杯测 · 14:00 砚山吧台')};
        });
      }
    })();
  </script>
</body>
</html>`;
}

function buildRoasterySubscriptionHtml(isEn: boolean): string {
  return `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${isEn ? 'Cadence & Grind · Yanshan Roastery' : '周期订阅与研磨配置 · 砚山烘焙工坊'}</title>
  <style>${SHARED_ROASTERY_CSS}
    .two-col {
      display: grid;
      grid-template-columns: minmax(0, 1.45fr) minmax(280px, 1fr);
      gap: 20px;
      margin-top: 24px;
    }
    @media (max-width: 780px) {
      .two-col { grid-template-columns: 1fr; }
    }
    .option-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      margin-top: 10px;
    }
    .opt-card {
      padding: 13px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      text-align: left;
      cursor: pointer;
    }
    .opt-card[aria-checked="true"] {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px var(--accent);
      background: var(--surface-subtle);
    }
    .opt-card strong {
      display: block;
      font-size: 13.5px;
    }
    .opt-card span {
      display: block;
      margin-top: 3px;
      font-size: 12px;
      color: var(--muted);
    }
    .summary-row {
      display: flex;
      justify-content: space-between;
      padding: 9px 0;
      border-bottom: 1px solid var(--border);
      font-size: 13.5px;
    }
  </style>
</head>
<body>
  <div class="shell" data-od-id="sub-shell">
    <header class="topbar">
      <a href="index.html" data-nav-target="index.html" class="brand">
        <span class="brand-dot"></span>
        <span>${isEn ? 'Yanshan Roastery' : '砚山烘焙工坊'}</span>
      </a>
      <nav class="nav-links">
        <a href="index.html" data-nav-target="index.html" class="nav-link">${isEn ? 'Seasonal Roster' : '当季豆单'}</a>
        <a href="subscription.html" data-nav-target="subscription.html" class="nav-link active">${isEn ? 'Cadence & Grind' : '周期订阅'}</a>
        <a href="orders.html" data-nav-target="orders.html" class="nav-link">${isEn ? 'Pickup Pass (#YS-208)' : '自提凭证 (#YS-208)'}</a>
      </nav>
    </header>

    <main data-hidesign-main>
      <div data-hidesign-state-view="populated">
        <section class="hero-row">
          <div>
            <p class="eyebrow">${isEn ? 'STEP 02 · CUSTOMIZE EXTRACTION & CADENCE' : '步骤 02 · 定制研磨刻度与鲜烘周期'}</p>
            <h1 data-od-id="sub-heading">${isEn ? 'Tailor Your Fresh-Roast Plan' : '定制你的鲜烘订阅方案'}</h1>
            <p class="lead">${isEn ? 'Pause or swap lots anytime before Tuesday 20:00 cutoff. Store pickup saves shipping and includes a complimentary bar espresso.' : '每周二 20:00 前可自由换豆或顺延。选择门店自提免运费，取豆当日赠送吧台浓缩或美式一杯。'}</p>
          </div>
        </section>

        <div class="two-col">
          <div class="card" style="justify-content:flex-start;">
            <div>
              <h2 style="margin-top:0;" data-od-id="sub-grind-title">${isEn ? '1. Grind Setting' : '1. 选择研磨方式'}</h2>
              <div class="option-grid" id="grind-group">
                <button type="button" class="opt-card" data-grind="whole" data-grind-label="${isEn ? 'Whole Bean' : '整豆保留风味'}" aria-checked="true" data-od-id="grind-whole">
                  <strong>${isEn ? 'Whole Bean' : '整豆寄送'}</strong>
                  <span>${isEn ? 'Peak aroma retention' : '最长锁住花果香气'}</span>
                </button>
                <button type="button" class="opt-card" data-grind="v60" data-grind-label="${isEn ? 'V60 Pour-over (#5.5)' : 'V60 手冲中细 (#5.5)'}" aria-checked="false" data-od-id="grind-v60">
                  <strong>${isEn ? 'V60 Pour-over' : 'V60 手冲刻度'}</strong>
                  <span>${isEn ? 'EK43 #5.5 · Clean cup' : 'EK43 现场代磨 #5.5'}</span>
                </button>
                <button type="button" class="opt-card" data-grind="espresso" data-grind-label="${isEn ? 'Espresso Fine (#2.0)' : '意式浓缩细粉 (#2.0)'}" aria-checked="false" data-od-id="grind-esp">
                  <strong>${isEn ? 'Espresso Fine' : '意式浓缩细粉'}</strong>
                  <span>${isEn ? 'EK43 #2.0 · Rich crema' : '适配家用半自动咖啡机'}</span>
                </button>
              </div>
            </div>

            <div style="margin-top:14px;">
              <h2 data-od-id="sub-cadence-title">${isEn ? '2. Delivery / Pickup Cadence' : '2. 烘焙频率与袋数'}</h2>
              <div class="option-grid" id="cadence-group">
                <button type="button" class="opt-card" data-bags="2" data-price="128" data-cadence="${isEn ? 'Bi-weekly · 2 × 200g' : '双周鲜烘 · 2 袋 × 200g'}" aria-checked="true" data-od-id="cadence-biweekly">
                  <strong>${isEn ? 'Bi-weekly · 2 Bags' : '双周鲜烘 · 2 袋'}</strong>
                  <span>${isEn ? '¥128 / cycle (Save 10%)' : '¥128 / 期（熟客九折）'}</span>
                </button>
                <button type="button" class="opt-card" data-bags="1" data-price="68" data-cadence="${isEn ? 'Weekly · 1 × 200g' : '每周鲜烘 · 1 袋 × 200g'}" aria-checked="false" data-od-id="cadence-weekly">
                  <strong>${isEn ? 'Weekly · 1 Bag' : '每周鲜烘 · 1 袋'}</strong>
                  <span>${isEn ? '¥68 / week · Daily brewer' : '¥68 / 周 · 每日手冲口粮'}</span>
                </button>
                <button type="button" class="opt-card" data-bags="3" data-price="186" data-cadence="${isEn ? 'Monthly Studio · 3 × 200g' : '月度分享 · 3 袋 × 200g'}" aria-checked="false" data-od-id="cadence-monthly">
                  <strong>${isEn ? 'Monthly · 3 Bags' : '月度工作室 · 3 袋'}</strong>
                  <span>${isEn ? '¥186 / month (Save 14%)' : '¥186 / 月（含竞标批次）'}</span>
                </button>
              </div>
            </div>
          </div>

          <aside class="card" data-od-id="sub-summary-card">
            <div>
              <p class="eyebrow">${isEn ? 'PLAN SUMMARY' : '当前订阅试算'}</p>
              <h2 style="margin-top:0;">${isEn ? 'Yanshan Store Pickup' : '砚山街门店吧台自提'}</h2>
              <div class="summary-row">
                <span style="color:var(--muted);">${isEn ? 'Selected Lots' : '首期配豆'}</span>
                <strong>${isEn ? 'Menglian + Guji' : '孟连水洗 + 古吉日晒'}</strong>
              </div>
              <div class="summary-row">
                <span style="color:var(--muted);">${isEn ? 'Grind Spec' : '研磨规格'}</span>
                <strong id="sum-grind">${isEn ? 'Whole Bean' : '整豆保留风味'}</strong>
              </div>
              <div class="summary-row">
                <span style="color:var(--muted);">${isEn ? 'Cadence' : '寄送周期'}</span>
                <strong id="sum-cadence">${isEn ? 'Bi-weekly · 2 × 200g' : '双周鲜烘 · 2 袋 × 200g'}</strong>
              </div>
              <div class="summary-row" style="border-bottom:0;padding-top:14px;">
                <span>${isEn ? 'Cycle Total' : '本期合计'}</span>
                <span class="price" id="sum-price">¥128</span>
              </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <a href="orders.html" data-nav-target="orders.html" class="btn-primary" data-od-id="sub-confirm-btn">${isEn ? 'Confirm & Issue Pickup Pass →' : '锁定批次并查看自提凭证 →'}</a>
              <a href="index.html" data-nav-target="index.html" class="btn-secondary">${isEn ? 'Back to Bean Roster' : '返回调整豆单'}</a>
            </div>
          </aside>
        </div>
      </div>

      <div data-hidesign-state-view="empty" class="state-panel">
        <h2>${isEn ? 'No active subscription plan yet' : '尚未选择订阅豆款'}</h2>
        <p style="color:var(--muted);font-size:13.5px;margin:8px auto 16px;">${isEn ? 'Pick at least one seasonal roast from the roster to configure cadence.' : '请先从当季鲜烘豆单中挑选心仪产区，再定制研磨刻度与周期。'}</p>
        <a href="index.html" data-nav-target="index.html" class="btn-primary">${isEn ? 'Browse Seasonal Roster' : '前往挑选当季豆单'}</a>
      </div>

      <div data-hidesign-state-view="loading" class="state-panel">
        <div class="skel-row" style="width:52%;"></div>
        <div class="skel-row" style="width:68%;"></div>
        <p style="color:var(--muted);font-size:12.5px;margin-top:16px;">${isEn ? 'Calculating member roast schedule...' : '正在计算最近一期出炉与养豆取货时间...'}</p>
      </div>

      <div data-hidesign-state-view="error" class="state-panel">
        <h2>${isEn ? 'Could not update grind preference' : '研磨参数保存未完成'}</h2>
        <p style="color:var(--muted);font-size:13.5px;margin:8px auto 16px;">${isEn ? 'Please retry locking your batch before Tuesday 20:00.' : '请在周二 20:00 截单前重试保存，或到店由咖啡师现场代磨。'}</p>
      </div>
    </main>
  </div>

  <script>
    (function () {
      var sumGrind = document.getElementById('sum-grind');
      var sumCadence = document.getElementById('sum-cadence');
      var sumPrice = document.getElementById('sum-price');

      document.querySelectorAll('#grind-group .opt-card').forEach(function (btn) {
        btn.addEventListener('click', function () {
          document.querySelectorAll('#grind-group .opt-card').forEach(function (b) {
            b.setAttribute('aria-checked', b === btn ? 'true' : 'false');
          });
          if (sumGrind) sumGrind.textContent = btn.getAttribute('data-grind-label') || '';
        });
      });

      document.querySelectorAll('#cadence-group .opt-card').forEach(function (btn) {
        btn.addEventListener('click', function () {
          document.querySelectorAll('#cadence-group .opt-card').forEach(function (b) {
            b.setAttribute('aria-checked', b === btn ? 'true' : 'false');
          });
          if (sumCadence) sumCadence.textContent = btn.getAttribute('data-cadence') || '';
          if (sumPrice) sumPrice.textContent = '¥' + (btn.getAttribute('data-price') || '128');
        });
      });
    })();
  </script>
</body>
</html>`;
}

function buildRoasteryOrdersHtml(isEn: boolean): string {
  return `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${isEn ? 'Pickup Pass & Brew Guide · Yanshan Roastery' : '自提凭证与冲煮参数卡 · 砚山烘焙工坊'}</title>
  <style>${SHARED_ROASTERY_CSS}
    .pass-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr);
      gap: 20px;
      margin-top: 24px;
    }
    @media (max-width: 780px) {
      .pass-grid { grid-template-columns: 1fr; }
    }
    .code-box {
      padding: 18px 20px;
      border-radius: var(--radius-md);
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .code-num {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 26px;
      font-weight: 700;
      letter-spacing: 0.04em;
    }
    .step-item {
      display: flex;
      justify-content: space-between;
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
    }
  </style>
</head>
<body>
  <div class="shell" data-od-id="orders-shell">
    <header class="topbar">
      <a href="index.html" data-nav-target="index.html" class="brand">
        <span class="brand-dot"></span>
        <span>${isEn ? 'Yanshan Roastery' : '砚山烘焙工坊'}</span>
      </a>
      <nav class="nav-links">
        <a href="index.html" data-nav-target="index.html" class="nav-link">${isEn ? 'Seasonal Roster' : '当季豆单'}</a>
        <a href="subscription.html" data-nav-target="subscription.html" class="nav-link">${isEn ? 'Cadence & Grind' : '周期订阅'}</a>
        <a href="orders.html" data-nav-target="orders.html" class="nav-link active">${isEn ? 'Pickup Pass (#YS-208)' : '自提凭证 (#YS-208)'}</a>
      </nav>
    </header>

    <main data-hidesign-main>
      <div data-hidesign-state-view="populated">
        <section class="hero-row">
          <div>
            <p class="eyebrow">${isEn ? 'BATCH #42 · DEGASSING COMPLETE FRI 10:00' : '第 42 期 · 养豆排气将于周五 10:00 达峰'}</p>
            <h1 data-od-id="orders-heading">${isEn ? 'Store Pickup Pass & Brew Recipe' : '门店吧台自提凭证与冲煮卡'}</h1>
            <p class="lead">${isEn ? 'Show code #YS-208 at Yanshan Street Counter B. Includes one complimentary calibration pour-over.' : '凭自提码 #YS-208 至砚山街门店 B 吧台免排队取豆，现场可领一杯同批次校准手冲。'}</p>
          </div>
        </section>

        <div class="pass-grid">
          <section class="card" data-od-id="pickup-pass-card">
            <div>
              <div class="code-box">
                <div>
                  <div style="font-size:12px;color:var(--muted);">${isEn ? 'PICKUP VERIFICATION CODE' : '吧台免排队自提码'}</div>
                  <div class="code-num" data-od-id="pickup-code">#YS-208</div>
                </div>
                <span class="badge">${isEn ? 'Resting 48h · On Schedule' : '养豆静置中 · 准时可取'}</span>
              </div>

              <div style="margin-top:16px;">
                <div class="step-item">
                  <span>${isEn ? '01 · Small-Lot Drum Roast' : '01 · 小锅鲜烘出炉'}</span>
                  <strong>${isEn ? 'Wed 08:35 · Agtron 74.2' : '周三 08:35 已完成 · 色值 74.2'}</strong>
                </div>
                <div class="step-item">
                  <span>${isEn ? '02 · One-Way Valve Resting' : '02 · 单向阀排气养豆'}</span>
                  <strong>${isEn ? '48h peak aroma window' : '48 小时风味熟化期'}</strong>
                </div>
                <div class="step-item" style="border-bottom:0;">
                  <span>${isEn ? '03 · Counter Pickup Window' : '03 · 门店可取时段'}</span>
                  <strong id="pickup-window-text">${isEn ? 'Fri 10:00 – Sun 20:00' : '周五 10:00 至周日 20:00'}</strong>
                </div>
              </div>
            </div>

            <div style="display:flex;flex-wrap:wrap;gap:10px;">
              <button type="button" class="btn-secondary" id="delay-next-btn" data-od-id="delay-next-btn">${isEn ? 'Skip Next Bi-Weekly Roast' : '顺延下一期烘焙 (+7天)'}</button>
              <a href="subscription.html" data-nav-target="subscription.html" class="btn-secondary">${isEn ? 'Edit Grind Spec' : '修改下期研磨度'}</a>
            </div>
          </section>

          <aside class="card" data-od-id="brew-recipe-card">
            <div>
              <p class="eyebrow">${isEn ? 'ROASTER CALIBRATION RECIPE' : '烘焙师随袋冲煮建议'}</p>
              <h2 style="margin-top:0;">${isEn ? 'Menglian Washed · V60 01' : '孟连水洗 · V60 三段式'}</h2>
              <div class="step-item">
                <span style="color:var(--muted);">${isEn ? 'Dose & Ratio' : '粉量与粉水比'}</span>
                <strong>15g · 1 : 15.5 (232ml)</strong>
              </div>
              <div class="step-item">
                <span style="color:var(--muted);">${isEn ? 'Water Temp' : '建议水温'}</span>
                <strong>93°C (TDS 85ppm)</strong>
              </div>
              <div class="step-item">
                <span style="color:var(--muted);">${isEn ? 'Bloom' : '闷蒸段'}</span>
                <strong>30ml · 32s</strong>
              </div>
              <div class="step-item" style="border-bottom:0;">
                <span style="color:var(--muted);">${isEn ? 'Total Drawdown' : '总萃取时长'}</span>
                <strong>2m 12s – 2m 18s</strong>
              </div>
            </div>
            <a href="index.html" data-nav-target="index.html" class="btn-primary">${isEn ? 'Explore Next Batch Lots' : '浏览下期预告豆单'}</a>
          </aside>
        </div>
      </div>

      <div data-hidesign-state-view="empty" class="state-panel">
        <h2>${isEn ? 'No upcoming pickup passes' : '当前暂无待取豆凭证'}</h2>
        <p style="color:var(--muted);font-size:13.5px;margin:8px auto 16px;">${isEn ? 'Once your Wednesday roast is bagged, your pickup code appears here.' : '锁定订阅方案后，每周三出炉装袋即刻生成门店自提码。'}</p>
        <a href="index.html" data-nav-target="index.html" class="btn-primary">${isEn ? 'Pick First Lot' : '前往选购首期豆单'}</a>
      </div>

      <div data-hidesign-state-view="loading" class="state-panel">
        <div class="skel-row" style="width:40%;"></div>
        <div class="skel-row" style="width:65%;"></div>
      </div>

      <div data-hidesign-state-view="error" class="state-panel">
        <h2>${isEn ? 'Pickup QR refresh delayed' : '自提状态刷新超时'}</h2>
        <p style="color:var(--muted);font-size:13.5px;margin:8px auto 16px;">${isEn ? 'Give your phone number tail at the bar counter to pick up.' : '可直接向吧台咖啡师报手机号后四位核验取豆。'}</p>
      </div>
    </main>
  </div>

  <script>
    (function () {
      var delayBtn = document.getElementById('delay-next-btn');
      var winText = document.getElementById('pickup-window-text');
      var skipped = false;
      if (delayBtn && winText) {
        delayBtn.addEventListener('click', function () {
          skipped = !skipped;
          delayBtn.textContent = skipped
            ? ${JSON.stringify(isEn ? 'Next Cycle Postponed (Undo)' : '下期已顺延 7 天（点击恢复）')}
            : ${JSON.stringify(isEn ? 'Skip Next Bi-Weekly Roast' : '顺延下一期烘焙 (+7天)')};
          winText.textContent = skipped
            ? ${JSON.stringify(isEn ? 'Fri 10:00 (Next cycle +7d)' : '周五 10:00 可取（下期已顺延）')}
            : ${JSON.stringify(isEn ? 'Fri 10:00 – Sun 20:00' : '周五 10:00 至周日 20:00')};
        });
      }
    })();
  </script>
</body>
</html>`;
}

/**
 * Builds a complete, keyless 3-stage interactive Showcase `ProjectRecord`
 * (Stage 1 Brief/Directions/Features + Stage 2 3-screen Excalidraw flow +
 * Stage 3 3-page dual-theme 4-state HTML prototype + 6-version multi-branch history).
 */
export function buildShowcaseProjectRecord(options: {
  id: string;
  workspaceId: string;
  shareSlug: string;
  slug?: string;
  locale?: UiLocale;
  nowIso?: string;
}): ProjectRecord {
  const isEn = options.locale === 'en';
  const baseMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
  const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString();

  const productGraph: ProductGraph = {
    brief: isEn
      ? 'A neighborhood specialty coffee roastery subscription & store-pickup web app: browse Wednesday small-lot roasts by flavor profile, customize EK43 grind settings & bi-weekly cadence, and receive a degassing-aware counter pickup pass with roaster calibration brew recipes.'
      : '面向独立精品咖啡烘焙工坊的「周三鲜烘豆单订阅与门店自提」工具：支持按风味象限浏览当季微批次豆单、定制 EK43 代磨刻度与双周寄送频次，并在出炉养豆 48 小时达峰后生成免排队吧台自提码与随袋冲煮参数卡。',
    designSystemSlug: 'claude',
    designSystemLocked: true,
    activeTensionId: 'dir-warm-editorial',
    tensionCards: [
      {
        id: 'dir-warm-editorial',
        title: isEn ? 'Editorial Roaster Journal' : '温润纸感 · 烘焙师风味手记',
        tagline: isEn
          ? 'Warm paper surfaces pairing tasting notes, Agtron roast metrics, and calm pickup passes.'
          : '以温暖纸质底色承托产区风味描述、Agtron 烘焙色值与清晰的到店自提凭证。',
        persona: isEn ? 'Daily home pour-over regulars & neighborhood regulars' : '每日手冲爱好者与社区门店熟客',
        differentiator: isEn
          ? 'Integrates 48h degassing readiness and V60 recipe cards right into the order pass.'
          : '将 48 小时养豆熟化进度与三段式手冲校准参数自然融入订单自提页。',
        accentHint: '#b84a27',
        recommendedDesignSystem: 'claude',
      },
      {
        id: 'dir-compact-barista',
        title: isEn ? 'Compact Barista Reorder Desk' : '高密度吧台 · 快捷复购台',
        tagline: isEn
          ? 'Dense tabular lot parameters for 10-second repeat locking and grind toggling.'
          : '面向高频复购常客的单屏订购视图，10 秒完成换豆、改磨粉与顺延批次。',
        persona: isEn ? 'Office coffee corners & espresso enthusiasts' : '工作室咖啡角与家用半自动意式玩家',
        differentiator: isEn
          ? 'Zero-scroll comparison of altitude, processing, and remaining drum bags.'
          : '零滚动并排对比海拔、处理法、每锅剩余袋数与萃取粉水比。',
        accentHint: '#181715',
        recommendedDesignSystem: 'linear',
      },
      {
        id: 'dir-tasting-club',
        title: isEn ? 'Cupping Club & Blind Flights' : '周末杯测会 · 盲品订阅盒',
        tagline: isEn
          ? 'Curated 3×100g tasting flights synced with Saturday in-store cupping seats.'
          : '主打 3×100g 产区对比尝鲜盒，联动周六线下门店吧台公开杯测预约。',
        persona: isEn ? 'Curious flavor explorers & gift buyers' : '喜欢尝试不同产区风味的进阶玩家',
        differentiator: isEn
          ? 'Pairs digital subscription cadence with offline bar community events.'
          : '串联线上小袋尝鲜订阅与线下门店杯测席位预留。',
        accentHint: '#7c4a2d',
        recommendedDesignSystem: 'claude',
      },
    ],
    genuiSurfaces: [
      {
        id: 'scope-core-features',
        stage: 'idea',
        kind: 'multi-choice',
        title: isEn ? 'Product Feature Scope (P0 / P1)' : '核心功能范围（P0 / P1）',
        description: isEn
          ? 'Validated capabilities spanning roster filtering, grind customization, and pickup verification.'
          : '覆盖豆单风味筛选、代磨周期试算与养豆自提核验的完整流程。',
        options: [
          {
            id: 'feat-roast-filter',
            label: isEn ? 'Roast & flavor quadrant filter' : '烘焙度与风味象限即时筛选',
            description: isEn ? 'Filter light floral vs medium cocoa lots' : '浅烘花果与中深坚果批次一键切换',
            tag: 'P0',
          },
          {
            id: 'feat-grind-cadence',
            label: isEn ? 'EK43 grind preset & cycle price calculator' : 'EK43 研磨刻度与周期价格实时试算',
            description: isEn ? 'Whole bean, V60 #5.5, Espresso #2.0' : '整豆 / V60 手冲 / 意式细粉联动计价',
            tag: 'P0',
          },
          {
            id: 'feat-pickup-pass',
            label: isEn ? '48h degassing timeline & counter pickup pass' : '48h 养豆时间线与吧台免排队自提码',
            description: isEn ? 'Code #YS-208 + 1-click postpone' : '自提码 #YS-208 与下期一键顺延',
            tag: 'P0',
          },
          {
            id: 'feat-brew-card',
            label: isEn ? 'Roaster V60 calibration recipe & Saturday cupping RSVP' : '随袋三段式冲煮参数卡与周六杯测预约',
            description: isEn ? 'Dose, water temp, bloom & drawdown' : '水温、粉水比、闷蒸时长与门店席位预留',
            tag: 'P1',
          },
        ],
        defaultSelected: [
          'feat-roast-filter',
          'feat-grind-cadence',
          'feat-pickup-pass',
        ],
        resolvedValue: [
          'feat-roast-filter',
          'feat-grind-cadence',
          'feat-pickup-pass',
          'feat-brew-card',
        ],
      },
    ],
    wireframeTemplateSlug: 'wireframe-greybox',
    wireframeConfig: {
      device: 'desktop',
      layout: 'multi-flow',
    },
    prototypeTemplateSlug: 'prototype-interactive',
    prototypeConfig: {
      architecture: 'multi-page',
      entryFilePath: 'index.html',
    },
    tweaks: {
      densityScale: 1,
      fontMood: 'design-system',
      darkMode: false,
      themePolarity: 'auto',
    },
    screens: [
      {
        id: 'scr-index',
        code: 'S01',
        title: isEn ? 'Seasonal Roster' : '当季豆单',
        filePath: 'index.html',
        route: '/',
        purpose: isEn ? 'Browse seasonal small-lot roasts and filter by flavor profile' : '浏览当季微批次豆单并按烘焙风味象限筛选',
      },
      {
        id: 'scr-subscription',
        code: 'S02',
        title: isEn ? 'Cadence & Grind' : '周期订阅',
        filePath: 'subscription.html',
        route: '/subscription',
        purpose: isEn ? 'Select EK43 grind preset and calculate recurring roast cadence' : '配置 EK43 代磨刻度并实时试算周期价格',
      },
      {
        id: 'scr-orders',
        code: 'S03',
        title: isEn ? 'Pickup Pass' : '自提凭证',
        filePath: 'orders.html',
        route: '/orders',
        purpose: isEn ? 'Check 48h degassing readiness, counter pickup code, and V60 recipe' : '查看 48h 养豆状态、吧台免排队自提码与三段式冲煮参数',
      },
    ],
  };

  const sketchSceneJson = buildRoasterySketchSceneJson(isEn);
  const indexV1Html = buildRoasteryIndexHtml({ variant: 'v1', isEn });
  const indexCurrentHtml = buildRoasteryIndexHtml({ variant: 'current', isEn });
  const indexCompactHtml = buildRoasteryIndexHtml({ variant: 'compact', isEn });
  const subscriptionHtml = buildRoasterySubscriptionHtml(isEn);
  const ordersHtml = buildRoasteryOrdersHtml(isEn);

  const files: Record<string, string> = {
    'index.html': indexCurrentHtml,
    'subscription.html': subscriptionHtml,
    'orders.html': ordersHtml,
  };

  const v1Id = `ver-${options.id}-s2`;
  const v2Id = `ver-${options.id}-idx-v1`;
  const v3Id = `ver-${options.id}-idx-v2`;
  const v4Id = `ver-${options.id}-sub-v1`;
  const v5Id = `ver-${options.id}-ord-v1`;
  const v6Id = `ver-${options.id}-idx-compact`;
  const multiGroupId = `grp-${options.id}-flow`;
  const multiGroupLabel = isEn ? '3-Page Roastery Flow v1.0' : '三页面烘焙订阅流程 v1.0';

  const versions: ArtifactVersionRecord[] = [
    {
      id: v1Id,
      projectId: options.id,
      parentVersionId: null,
      branchName: 'main',
      stage: 'sketch',
      kind: 'excalidraw_scene',
      filePath: 'sketch.excalidraw.json',
      label: isEn ? '3-Screen Wireframe Flow' : '三屏线框流程定稿',
      note: isEn
        ? 'Connected Bean Roster → Cadence & Grind → Store Pickup Pass wireframe flow'
        : '串联「当季豆单 → 周期与研磨配置 → 门店自提凭证」三屏线框流转',
      pinned: true,
      content: sketchSceneJson,
      createdAt: ts(-360),
    },
    {
      id: v2Id,
      projectId: options.id,
      parentVersionId: null,
      branchName: 'main',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: isEn ? 'Initial Roster Grid' : '初版豆单栅格布局',
      note: isEn
        ? 'Baseline 3-lot roster layout prior to flavor filter pills and cupping RSVP banner'
        : '基础三款微批次豆单卡片，尚未加入烘焙度筛选胶囊与周六杯测预约横幅',
      content: indexV1Html,
      createdAt: ts(-240),
    },
    {
      id: v3Id,
      projectId: options.id,
      parentVersionId: v2Id,
      branchName: 'main',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      groupId: multiGroupId,
      groupLabel: multiGroupLabel,
      label: isEn ? 'Roster + Flavor Filter & 4 States' : '豆单风味筛选与四态完备版',
      note: isEn
        ? 'Added live roast-profile filter pills, Saturday cupping RSVP toggle, and 4 business state views'
        : '新增浅烘/中深即时筛选、周六杯测席位预约交互及完整四态（正常/空/加载/异常）视图',
      pinned: true,
      content: indexCurrentHtml,
      createdAt: ts(-120),
    },
    {
      id: v4Id,
      projectId: options.id,
      parentVersionId: null,
      branchName: 'main',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'subscription.html',
      groupId: multiGroupId,
      groupLabel: multiGroupLabel,
      label: isEn ? 'Grind & Cadence Calculator' : '研磨刻度与周期试算页',
      note: isEn
        ? 'Interactive EK43 grind selector & bi-weekly/weekly/monthly live price summary'
        : '支持整豆 / V60 / 意式三档刻度与周期袋数实时计价试算',
      content: subscriptionHtml,
      createdAt: ts(-115),
    },
    {
      id: v5Id,
      projectId: options.id,
      parentVersionId: null,
      branchName: 'main',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'orders.html',
      groupId: multiGroupId,
      groupLabel: multiGroupLabel,
      label: isEn ? 'Pickup Pass & V60 Brew Card' : '自提凭证与三段式冲煮卡',
      note: isEn
        ? '48h degassing timeline, counter code #YS-208, postpone toggle, and calibration recipe'
        : '包含 48 小时养豆进度、自提码 #YS-208、一键顺延下期与烘焙师冲煮参数卡',
      content: ordersHtml,
      createdAt: ts(-110),
    },
    {
      id: v6Id,
      projectId: options.id,
      parentVersionId: v3Id,
      branchName: 'compact-barista',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: isEn ? 'High-Density Barista Counter Branch' : '吧台高密度速览实验分支',
      note: isEn
        ? 'Experimental compact card density for counter iPad quick ordering (compare in Version Studio)'
        : '面向门店吧台 iPad 的紧凑卡片间距与标题字号实验稿（可在「版本历史」中卷帘对比）',
      content: indexCompactHtml,
      createdAt: ts(-60),
    },
  ];

  const messages: ChatTurnRecord[] = [
    {
      id: `msg-${options.id}-1`,
      role: 'assistant',
      stage: 'prototype',
      agentBadge: 'HiDesign Showcase',
      content: isEn
        ? 'Welcome to the built-in 3-stage interactive showcase — **no API key required** to explore:\n\n1. Switch between **1 Idea**, **2 Sketch**, and **3 Prototype** in the top stage bar to inspect the aligned product brief, 3-screen Excalidraw flow, and 3-page HTML prototype.\n2. Toggle **Direct Edit** to click any heading, price, or button and edit styles live; toggle **Populated / Empty / Loading / Error** and **Light / Dark** in the preview toolbar.\n3. Open **Version History** to compare `v1.0 Ready` against `Initial Roster Grid` or the `compact-barista` branch using side-by-side and curtain visual diffs.'
        : '欢迎体验内置三阶段完整交互示范——**无需配置任何 API Key** 即可直接上手全部核心画布能力：\n\n1. 点击顶部 **1 想法 / 2 草图 / 3 原型** 切换三阶段，查看上下游完全对齐的产品简报方向卡、三屏 Excalidraw 线框流与三页面可交互原型。\n2. 在原型顶栏开启 **直接编辑（Direct Edit）** 点击任意标题、价格或按钮实时改稿，切换 **正常 / 空态 / 加载 / 异常** 四种业务状态与 **浅色 / 深色** 双主题。\n3. 打开右上角 **版本历史**，使用卷帘或并排模式对比「初版豆单栅格布局」「v1.0 评审版」与 `compact-barista` 实验分支的视觉差异。',
      actionsTaken: isEn
        ? [
            'Prepared Product Brief, 3 Direction Cards & P0/P1 Feature Scope',
            'Mapped 3-screen Excalidraw wireframe flow',
            'Built index.html, subscription.html & orders.html with dual themes & 4 states',
          ]
        : [
            '已就绪 Stage 1 产品简报、3 组产品方向与 P0/P1 功能范围',
            '已绘制 Stage 2 三屏流转线框图（豆单 → 订阅配置 → 自提凭证）',
            '已构建 Stage 3 三页面双主题四态可交互原型与多分支版本历史',
          ],
      createdAt: ts(-30),
    },
  ];

  const ideaRev = computeIdeaContentRev(productGraph);
  const sketchRev = computeSketchContentRev(sketchSceneJson);

  return {
    id: options.id,
    workspaceId: options.workspaceId,
    name: isEn
      ? 'Yanshan Roastery · Subscription & Pickup'
      : '砚山烘焙工坊 · 豆单订阅与自提',
    slug: 'yanshan-roastery-showcase',
    activeStage: 'prototype',
    productGraph,
    sketchSceneJson,
    activeScreenFilePath: 'index.html',
    files,
    versions,
    activeVersionByKey: {
      sketch: v1Id,
      'index.html': v3Id,
      'subscription.html': v4Id,
      'orders.html': v5Id,
    },
    comments: [],
    critiques: [],
    messages,
    stageSync: {
      sketchSyncedIdeaRev: ideaRev,
      prototypeSyncedIdeaRev: ideaRev,
      prototypeSyncedSketchRev: sketchRev,
    },
    shareSlug: options.shareSlug,
    shareEnabled: false,
    updatedAt: ts(0),
  };
}

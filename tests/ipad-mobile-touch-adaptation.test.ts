import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildManualEditBridge,
  buildManualEditBridgeStyle,
} from '../packages/open-design-kit/src/edit-mode/bridge.ts';
import { injectHiDesignPreviewBridges } from '../packages/open-design-kit/src/edit-mode/inject.ts';
import type { ManualEditTarget } from '../packages/open-design-kit/src/edit-mode/types.ts';
import { PreviewDrawOverlay } from '../packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx';
import { measureOverlayDrawerInsets } from '../packages/open-design-kit/src/draw-overlay/FloatingStagePopover.tsx';
import { ZH_TO_EN_EXACT } from '../packages/shared/src/i18nCatalog.ts';
import type { ProjectRecord } from '../packages/shared/src/index.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView.tsx';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome.tsx';
import { ManualEditPanel } from '../apps/web/src/components/od/ManualEditPanel.tsx';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal.tsx';

const ROOT = process.cwd();
const readRepoFile = (rel: string) => fs.readFile(path.join(ROOT, rel), 'utf8');

test('Viewport meta, 100dvh progressive enhancement, and coarse-pointer hover-reveal CSS contracts are wired cleanly', async () => {
  const [layoutSrc, globalsCss] = await Promise.all([
    readRepoFile('apps/web/app/layout.tsx'),
    readRepoFile('apps/web/app/globals.css'),
  ]);

  assert.match(layoutSrc, /export const viewport:\s*Viewport\s*=/);
  assert.match(layoutSrc, /width:\s*'device-width'/);
  assert.match(layoutSrc, /initialScale:\s*1/);
  assert.match(layoutSrc, /viewportFit:\s*'cover'/);
  assert.match(layoutSrc, /od-viewport-shell/);

  assert.match(globalsCss, /-webkit-tap-highlight-color:\s*transparent/);
  assert.match(globalsCss, /@supports\s*\(height:\s*100dvh\)/);
  assert.match(globalsCss, /\.od-viewport-shell\s*\{[\s\S]*?height:\s*100dvh/);
  assert.match(globalsCss, /\.od-viewport-body\s*\{[\s\S]*?height:\s*calc\(100dvh\s*-\s*42px\)/);
  assert.match(globalsCss, /\.od-modal-max-h\s*\{[\s\S]*?max-height:\s*min\(90dvh,\s*calc\(100dvh\s*-\s*24px\)\)/);
  assert.match(
    globalsCss,
    /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.od-hover-reveal\s*\{[\s\S]*?opacity:\s*1\s*!important/
  );
});

test('Every desktop hover-only interactive action across ALL repo TSX/TS files carries od-hover-reveal and no raw navigator.clipboard bypasses LAN fallback', async () => {
  async function walkCodeFiles(dirRel: string, acc: string[] = []): Promise<string[]> {
    const absDir = path.join(ROOT, dirRel);
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.next' || ent.name === 'dist') continue;
      const relChild = path.join(dirRel, ent.name);
      if (ent.isDirectory()) {
        await walkCodeFiles(relChild, acc);
      } else if (/\.(tsx?|jsx?)$/.test(ent.name)) {
        acc.push(relChild);
      }
    }
    return acc;
  }

  const allFiles = [...(await walkCodeFiles('apps')), ...(await walkCodeFiles('packages'))];
  assert.ok(allFiles.length > 60, 'must scan full apps/ and packages/ source tree');

  for (const rel of allFiles) {
    const src = await readRepoFile(rel);
    const classMatches = src.matchAll(/className=(?:"([^"]+)"|\{`([^`]+)`\})/g);
    for (const m of classMatches) {
      const cls = (m[1] || m[2] || '').replace(/\s+/g, ' ');
      if (
        /(?:^|\s)(?:sm:|md:)?opacity-0(?:\s|$)/.test(cls) &&
        /(?:group-hover|peer-hover|hover):opacity-100/.test(cls) &&
        !/pointer-events-none/.test(cls)
      ) {
        assert.match(
          cls,
          /\bod-hover-reveal\b/,
          `${rel} has hover-only className without od-hover-reveal: "${cls}"`
        );
      }
    }

    if (rel !== path.join('apps', 'web', 'src', 'lib', 'clipboard.ts')) {
      assert.doesNotMatch(
        src,
        /\bnavigator\.clipboard\b/,
        `${rel} must use copyTextToClipboard() so non-HTTPS LAN iPad Safari copies still succeed`
      );
    }
  }
});

test('EntryHomeView keeps section switcher accessible whenever railOpen is false (768px-899px iPad Portrait) and isolates collapsed aside from focus', () => {
  const sampleProject: ProjectRecord = {
    id: 'proj-ipad-1',
    workspaceId: 'ws-demo',
    name: '烘豆排期工作台',
    stage: 'prototype',
    activeFilePath: 'index.html',
    files: { 'index.html': '<!doctype html><html><body><h1>Hi</h1></body></html>' },
    sketchSceneJson: '{"elements":[],"appState":{}}',
    productGraph: {
      brief: 'iPad 烘焙排期原型',
      designSystemSlug: 'anthropic-editorial',
      tensionCards: [],
      activeTensionId: null,
      genuiSurfaces: [],
      tweaks: {},
    },
    messages: [],
    comments: [],
    critiques: [],
    versions: [],
    createdAt: '2026-12-07T12:00:00.000Z',
    updatedAt: '2026-12-07T12:00:00.000Z',
  };

  const baseProps = {
    section: 'projects' as const,
    projects: [sampleProject],
    catalog: null,
    tokensBySlug: {},
    isLiveModel: true,
    modelLabel: 'gpt-4o',
    creating: false,
    selectedDesignSystemSlug: 'anthropic-editorial',
    onChangeSection: () => undefined,
    onOpenProject: () => undefined,
    onRenameProject: async () => undefined,
    onDuplicateProject: async () => undefined,
    onDeleteProject: async () => undefined,
    onCreateFromHero: async () => undefined,
    onPreviewDesignSystem: () => undefined,
    onOpenCreateDesignSystem: () => undefined,
    onOpenModelSettings: () => undefined,
  };

  // Collapsed rail (< 900px iPad Portrait, e.g. 768x1024 and 820x1180)
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, { ...baseProps, railOpen: false })
  );
  const switcherCollapsedMatch = collapsedHtml.match(
    /<div[^>]*data-home-section-switcher="true"[^>]*>/
  );
  assert.ok(switcherCollapsedMatch, 'must render inline home section switcher');
  assert.doesNotMatch(
    switcherCollapsedMatch[0],
    /\bmd:hidden\b/,
    'inline section switcher must remain visible at 768px-899px when railOpen is false'
  );
  assert.match(
    collapsedHtml,
    /<aside[^>]*aria-hidden="true"[^>]*>/,
    'collapsed rail aside must set aria-hidden="true"'
  );
  assert.match(
    collapsedHtml,
    /\bpointer-events-none\b/,
    'collapsed rail aside must disable pointer events'
  );
  assert.match(
    collapsedHtml,
    /\binvisible\b/,
    'collapsed rail aside must be invisible to screen readers and keyboard focus'
  );
  assert.match(
    collapsedHtml,
    /\bod-hover-reveal\b/,
    'project card CRUD toolbar must carry od-hover-reveal for touch tablets'
  );

  // Expanded rail (>= 900px iPad Landscape / Desktop)
  const expandedHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, { ...baseProps, railOpen: true })
  );
  const switcherExpandedMatch = expandedHtml.match(
    /<div[^>]*data-home-section-switcher="true"[^>]*>/
  );
  assert.ok(switcherExpandedMatch);
  assert.match(switcherExpandedMatch[0], /\bmd:hidden\b/);
});

test('WorkspaceChrome exposes Command Palette trigger on < 768px tablets/phones and truncates long model labels', () => {
  const sampleProject: ProjectRecord = {
    id: 'proj-1',
    workspaceId: 'ws-demo',
    name: 'A Very Long Project Name For iPad Tab Strip',
    stage: 'prototype',
    activeFilePath: 'index.html',
    files: { 'index.html': '<!doctype html><html><body></body></html>' },
    sketchSceneJson: '{"elements":[],"appState":{}}',
    productGraph: {
      brief: '',
      designSystemSlug: 'anthropic-editorial',
      tensionCards: [],
      activeTensionId: null,
      genuiSurfaces: [],
      tweaks: {},
    },
    messages: [],
    comments: [],
    critiques: [],
    versions: [],
    createdAt: '2026-12-07T12:00:00.000Z',
    updatedAt: '2026-12-07T12:00:00.000Z',
  };

  const html = renderToStaticMarkup(
    React.createElement(WorkspaceChrome, {
      activeView: 'home',
      activeProjectId: null,
      openProjectIds: ['proj-1'],
      projects: [sampleProject],
      railOpen: false,
      isLiveModel: true,
      modelLabel: 'gpt-4o',
      onToggleRail: () => undefined,
      onGoHome: () => undefined,
      onSelectProjectTab: () => undefined,
      onCloseProjectTab: () => undefined,
      onOpenNewProject: () => undefined,
      onOpenCommandPalette: () => undefined,
      onOpenModelSettings: () => undefined,
    })
  );

  const cmdBtnMatch = html.match(/<button[^>]*title="命令面板[^"]*"[^>]*>/);
  assert.ok(cmdBtnMatch, 'Command Palette trigger button must render in header');
  assert.doesNotMatch(
    cmdBtnMatch[0],
    /\bhidden\s+md:inline-flex\b/,
    'Command Palette trigger must NOT be hidden below md (needed on 744px iPad Mini & phones without physical ⌘K)'
  );
  assert.match(html, /max-w-\[116px\]\s+truncate\s+sm:max-w-\[164px\]/);
  assert.match(html, /\bod-hover-reveal\b/, 'inactive tab close button must carry od-hover-reveal');
});

test('OpenDesignApp, ProjectRightWorkspace, ManualEditPanel, SharePage, VersionVisualStage, and MentionTextarea enforce touch & pointer contracts', async () => {
  const [
    appSrc,
    rightSrc,
    shareSrc,
    versionStageSrc,
    mentionSrc,
    chatSrc,
  ] = await Promise.all([
    readRepoFile('apps/web/src/components/od/OpenDesignApp.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    readRepoFile('apps/web/app/share/[slug]/page.tsx'),
    readRepoFile('apps/web/src/components/od/VersionVisualStage.tsx'),
    readRepoFile('apps/web/src/components/od/MentionTextarea.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectChatPane.tsx'),
  ]);

  // 1. OpenDesignApp split-pane touch resizer
  assert.match(appSrc, /data-split-resizer="true"/);
  assert.match(appSrc, /role="separator"/);
  assert.match(appSrc, /onPointerDown=\{startSplitResize\}/);
  assert.match(appSrc, /window\.addEventListener\('pointermove'/);
  assert.match(appSrc, /window\.addEventListener\('pointercancel'/);
  assert.match(appSrc, /after:-inset-x-2/);
  assert.match(appSrc, /maxWidth:\s*'46vw'/);

  // 2. ProjectRightWorkspace responsive iPad controls & pointer events
  assert.match(rightSrc, /hidden items-center gap-0\.5 sm:flex[\s\S]{0,240}?title:\s*'桌面端'/);
  assert.match(rightSrc, /left-0 top-full z-40 mt-1\.5 min-w-52[^\n]*xl:left-auto xl:right-0/);
  assert.match(rightSrc, /aria-label="关闭页面与链接面板"/);
  assert.match(rightSrc, /aria-label="预览规范组件"/);
  assert.match(rightSrc, /document\.addEventListener\('pointerdown'/);
  assert.match(rightSrc, /onPointerMove=\{\(e\)\s*=>/);

  // 3. Share page mobile dropdown alignment & pointerdown outside dismiss
  assert.match(shareSrc, /left-0 top-full z-40 mt-1\.5 min-w-44[^\n]*sm:left-auto sm:right-0/);
  assert.match(shareSrc, /document\.addEventListener\('pointerdown'/);

  // 4. VersionVisualStage touch vertical scroll on Onion/Flash compare stages + widened scroll rail
  assert.match(versionStageSrc, /touchStageScrollRef/);
  assert.match(versionStageSrc, /scrollStackedBy\(dx,\s*dy/);
  assert.match(versionStageSrc, /after:-inset-x-2\.5/);

  // 5. MentionTextarea pointerdown touch selection & ProjectChatPane bilingual element/pin quote matcher
  assert.match(mentionSrc, /onPointerDown=/);
  assert.match(
    chatSrc,
    /isCrossStageElementQuote[\s\S]*?选中\\s\*<[\s\S]*?评论图钉[\s\S]*?Selected\\s\*<[\s\S]*?Comment Pin/
  );

  // 6. ManualEditPanel compact unobstructed empty state & collapsible selected inspector (zh + en)
  const emptyPanelHtml = renderToStaticMarkup(
    React.createElement(ManualEditPanel, {
      target: null,
      onPreviewStyles: () => undefined,
      onPreviewText: () => undefined,
      onApplyPatch: () => undefined,
      onQuoteToChat: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(
    emptyPanelHtml,
    /<aside[^>]*class="[^"]*\bhidden\b[^"]*\bxl:flex\b[^"]*"/,
    'Empty ManualEditPanel must stay hidden below xl so iPad/mobile canvas is unobstructed on Direct Edit entry'
  );

  const sampleTarget: ManualEditTarget = {
    id: 'cta-btn',
    tagName: 'button',
    kind: 'button',
    label: '立即排期',
    selector: '#cta-btn',
    text: '立即排期',
    canEditText: true,
    rect: { x: 40, y: 80, width: 140, height: 40 },
    styles: {
      color: 'rgb(255, 255, 255)',
      backgroundColor: 'rgb(24, 23, 21)',
      borderColor: 'rgba(0, 0, 0, 0)',
      borderRadius: '8px',
      fontSize: '14px',
      fontWeight: '600',
      padding: '10px 18px',
      margin: '0px',
    },
    attributes: {},
    fields: { text: '立即排期' },
    ancestors: [],
    children: [],
  };
  const selectedEnHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ManualEditPanel, {
        target: sampleTarget,
        onPreviewStyles: () => undefined,
        onPreviewText: () => undefined,
        onApplyPatch: () => undefined,
        onQuoteToChat: () => undefined,
        onClose: () => undefined,
      })
    )
  );
  assert.match(selectedEnHtml, /data-collapse-manual-panel="true"/);
  assert.match(selectedEnHtml, /Collapse inspector/);

  // 7. Bilingual catalog coverage for all new touch labels
  assert.equal(ZH_TO_EN_EXACT['关闭页面与链接面板'], 'Close pages & links panel');
  assert.equal(ZH_TO_EN_EXACT['预览规范组件'], 'Preview specimen');
  assert.equal(ZH_TO_EN_EXACT['收起属性面板'], 'Collapse inspector');
  assert.equal(ZH_TO_EN_EXACT['展开属性面板'], 'Expand inspector');
  assert.equal(ZH_TO_EN_EXACT['展开属性'], 'Inspector');
});

test('PreviewDrawOverlay enforces touch-none on active drawing surface so touch gestures never fire pointercancel mid-stroke', async () => {
  const drawSrc = await readRepoFile(
    'packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'
  );
  assert.match(drawSrc, /touch-none select-none/);
  assert.match(drawSrc, /\btouch-none\b[^\n]*after:absolute\s+after:-inset-2\.5/);

  const activeHtml = renderToStaticMarkup(
    React.createElement(
      PreviewDrawOverlay,
      {
        active: true,
        onClose: () => undefined,
        onSubmitAnnotation: () => undefined,
      },
      React.createElement('div', null, 'canvas')
    )
  );
  assert.match(activeHtml, /\btouch-none\s+select-none\b/);
});

test('ManualEditBridge VM touch runtime: 1-finger scroll safety, selected touch-drag commit, full-viewport exclusion, touch double-tap inline edit & drill-down', () => {
  const styleCss = buildManualEditBridgeStyle();
  assert.match(
    styleCss,
    /html\[data-od-edit-mode\]\s*\[data-od-edit-touch-draggable="true"\]\s*\{\s*touch-action:\s*none\s*!important;\s*\}/
  );

  const bridgeHtml = buildManualEditBridge(true);
  const scriptMatch = bridgeHtml.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch?.[1]);

  class BridgeText {
    nodeType = 3;
    nodeValue: string;
    parentElement: BridgeNode | null = null;
    constructor(v: string) {
      this.nodeValue = v;
    }
    get parentNode() {
      return this.parentElement;
    }
  }

  class BridgeNode {
    nodeType = 1;
    tagName: string;
    attrs = new Map<string, string>();
    style: any = {
      transform: '',
      display: '',
      willChange: '',
      setProperty(k: string, v: string) {
        this[k] = v;
      },
      removeProperty(k: string) {
        delete this[k];
      },
    };
    childNodes: Array<BridgeNode | BridgeText> = [];
    parentElement: BridgeNode | null = null;
    isConnected = true;
    className = '';
    offsetWidth = 100;
    offsetHeight = 40;
    rect = { x: 0, y: 0, left: 0, top: 0, width: 100, height: 40 };
    computed: Record<string, string> = {};
    listeners = new Map<string, Array<(ev: any) => void>>();

    constructor(tag: string, rect?: { x: number; y: number; width: number; height: number }) {
      this.tagName = tag.toUpperCase();
      if (rect) {
        this.rect = { ...rect, left: rect.x, top: rect.y };
        this.offsetWidth = rect.width;
        this.offsetHeight = rect.height;
      }
    }
    get parentNode() {
      return this.parentElement;
    }
    get children(): BridgeNode[] {
      return this.childNodes.filter((n): n is BridgeNode => n.nodeType === 1);
    }
    get attributes() {
      return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    get isContentEditable() {
      const ce = this.attrs.get('contenteditable');
      return ce === 'true' || ce === 'plaintext-only';
    }
    get contentEditable() {
      return this.attrs.get('contenteditable') || 'inherit';
    }
    get textContent(): string {
      return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
    }
    set textContent(v: string) {
      this.childNodes = v ? [this.appendText(v)] : [];
    }
    appendText(v: string) {
      const t = new BridgeText(v);
      t.parentElement = this;
      this.childNodes.push(t);
      return t;
    }
    appendChild(child: any): any {
      if (child && Array.isArray(child.__fragChildren)) {
        for (const c of child.__fragChildren) this.appendChild(c);
        child.__fragChildren = [];
        return child;
      }
      child.parentElement = this;
      child.isConnected = true;
      this.childNodes.push(child);
      return child;
    }
    replaceChild(newChild: any, oldChild: any) {
      const idx = this.childNodes.indexOf(oldChild);
      if (idx >= 0) {
        newChild.parentElement = this;
        oldChild.parentElement = null;
        this.childNodes[idx] = newChild;
      }
    }
    replaceChildren(...nodes: any[]) {
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.childNodes.indexOf(this);
      if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
      this.parentElement = null;
      this.isConnected = false;
    }
    getAttribute(k: string) {
      return this.attrs.has(k) ? this.attrs.get(k)! : null;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    toggleAttribute(k: string, force?: boolean) {
      const on = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (on) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return on;
    }
    matches(sel: string): boolean {
      return sel
        .split(',')
        .map((s) => s.trim())
        .some((p) => {
          if (p.startsWith('[') && p.endsWith(']')) {
            const attrName = p.slice(1, -1).split('=')[0]!;
            return this.hasAttribute(attrName);
          }
          return p.toLowerCase() === this.tagName.toLowerCase();
        });
    }
    closest(sel: string): BridgeNode | null {
      let cur: BridgeNode | null = this;
      while (cur) {
        if (sel.includes('data-od-editing') && cur.getAttribute('data-od-editing') === 'true') {
          return cur;
        }
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    getBoundingClientRect() {
      return { ...this.rect };
    }
    querySelectorAll(sel: string): BridgeNode[] {
      const out: BridgeNode[] = [];
      const walk = (n: BridgeNode) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    setPointerCapture() {}
    releasePointerCapture() {}
    focus() {}
    scrollIntoView() {}
  }

  const docEl = new BridgeNode('HTML', { x: 0, y: 0, width: 820, height: 1180 });
  const body = new BridgeNode('BODY', { x: 0, y: 0, width: 820, height: 1180 });
  docEl.appendChild(body);

  // Full-viewport <main> container (>= 88% viewport width & >= 75% viewport height)
  const fullMain = new BridgeNode('MAIN', { x: 0, y: 0, width: 800, height: 1000 });
  fullMain.setAttribute('data-od-id', 'full-main');
  body.appendChild(fullMain);

  // Non-text styled container card with child elements (for 2-level double-tap drill-down tests)
  const cardBox = new BridgeNode('DIV', { x: 40, y: 60, width: 420, height: 220 });
  cardBox.setAttribute('data-od-id', 'card-box');
  cardBox.computed.backgroundColor = 'rgb(255, 255, 255)';
  fullMain.appendChild(cardBox);

  const heading = new BridgeNode('H1', { x: 60, y: 80, width: 320, height: 40 });
  heading.setAttribute('data-od-id', 'hero-heading');
  heading.appendText('待出库生豆与烘焙排期');
  cardBox.appendChild(heading);

  const ctaBtn = new BridgeNode('BUTTON', { x: 60, y: 150, width: 160, height: 44 });
  ctaBtn.setAttribute('data-od-id', 'dispatch-btn');
  ctaBtn.appendText('新增紧急批次');
  cardBox.appendChild(ctaBtn);

  const allNodes = (): BridgeNode[] => {
    const out: BridgeNode[] = [];
    const walk = (n: BridgeNode) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(body);
    return out;
  };

  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const posted: any[] = [];
  let fakeNow = 10_000;

  const mockDocument: any = {
    readyState: 'complete',
    documentElement: docEl,
    body,
    createElement(tag: string) {
      return new BridgeNode(tag);
    },
    createTextNode(v: string) {
      return new BridgeText(v);
    },
    createDocumentFragment() {
      return {
        __fragChildren: [] as any[],
        appendChild(c: any) {
          this.__fragChildren.push(c);
          return c;
        },
      };
    },
    createRange() {
      return { selectNodeContents() {}, collapse() {}, setStart() {} };
    },
    querySelector(sel: string) {
      if (sel.includes('data-od-edit-guides-layer')) {
        return body.children.find((c) => c.hasAttribute('data-od-edit-guides-layer')) || null;
      }
      const idMatch = sel.match(/data-od-id="([^"]+)"/);
      if (idMatch) {
        return allNodes().find((n) => n.getAttribute('data-od-id') === idMatch[1]) || null;
      }
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel.includes('data-od-edit-selected')) {
        return allNodes().filter((n) => n.hasAttribute('data-od-edit-selected'));
      }
      if (sel.includes('data-od-edit-touch-draggable')) {
        return allNodes().filter((n) => n.hasAttribute('data-od-edit-touch-draggable'));
      }
      return allNodes().filter((n) => !n.hasAttribute('data-od-edit-guides-layer'));
    },
    elementsFromPoint(x: number, y: number) {
      const stack: BridgeNode[] = [];
      const inRect = (n: BridgeNode) =>
        x >= n.rect.left &&
        x <= n.rect.left + n.rect.width &&
        y >= n.rect.top &&
        y <= n.rect.top + n.rect.height;
      for (const candidate of [ctaBtn, heading, cardBox, fullMain]) {
        if (inRect(candidate)) stack.push(candidate);
      }
      stack.push(body, docEl);
      return stack;
    },
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const mockWindow: any = {
    innerWidth: 820,
    innerHeight: 1180,
    parent: {
      postMessage(msg: any) {
        posted.push(JSON.parse(JSON.stringify(msg)));
      },
    },
    getSelection() {
      return { removeAllRanges() {}, addRange() {} };
    },
    requestAnimationFrame(cb: () => void) {
      cb();
      return 1;
    },
    cancelAnimationFrame() {},
    getComputedStyle(el: BridgeNode) {
      return {
        display: el.style.display || el.computed.display || 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        overflowX: 'visible',
        overflowY: 'visible',
        color: 'rgb(24, 23, 21)',
        backgroundColor: el.computed.backgroundColor || 'rgba(0, 0, 0, 0)',
        borderColor: 'rgba(0, 0, 0, 0)',
        borderRadius: '0px',
        fontSize: '16px',
        fontWeight: '600',
        lineHeight: '24px',
        letterSpacing: '0px',
        padding: '0px',
        margin: '0px',
        transform: el.style.transform || 'none',
      };
    },
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    setTimeout(fn: () => void) {
      fn();
      return 1;
    },
    clearTimeout() {},
  };

  const dispatchDoc = (type: string, ev: any) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const dispatchWin = (type: string, ev: any) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };

  const FakeDate = Object.assign(
    function () {
      return new Date(fakeNow);
    },
    {
      now: () => fakeNow,
    }
  );

  vm.runInNewContext(scriptMatch[1], {
    window: mockWindow,
    document: mockDocument,
    setTimeout: mockWindow.setTimeout,
    clearTimeout: mockWindow.clearTimeout,
    Date: FakeDate,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
  });

  // 1) Touch pointerover/pointermove must NOT emit sticky od-edit-hover guides on touch screens
  posted.length = 0;
  dispatchDoc('pointerover', {
    target: ctaBtn,
    pointerType: 'touch',
    clientX: 100,
    clientY: 165,
  });
  dispatchDoc('pointermove', {
    target: ctaBtn,
    pointerType: 'touch',
    clientX: 105,
    clientY: 168,
  });
  assert.equal(
    posted.some((m) => m.type === 'od-edit-hover'),
    false,
    'touch pointerover/pointermove must not emit sticky hover guides'
  );

  // 2) 1-finger touch swipe on an UNSELECTED element must NOT drag/hijack it (preserves native prototype scrolling)
  posted.length = 0;
  dispatchDoc('pointerdown', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 1,
    button: 0,
    clientX: 100,
    clientY: 170,
  });
  dispatchDoc('pointermove', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 1,
    clientX: 100,
    clientY: 40,
    preventDefault() {},
  });
  dispatchDoc('pointerup', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 1,
    clientX: 100,
    clientY: 40,
  });
  assert.equal(ctaBtn.style.transform, '', 'unselected touch swipe must not translate element');
  assert.equal(
    posted.some((m) => m.type === 'od-edit-drag-commit'),
    false,
    'unselected touch swipe must not emit od-edit-drag-commit'
  );

  // 3) Selecting full-viewport <main> must NOT stamp data-od-edit-touch-draggable (so page scrolling never locks)
  dispatchWin('message', { data: { type: 'od-edit-selected-target', id: 'full-main' } });
  assert.equal(fullMain.hasAttribute('data-od-edit-selected'), true);
  assert.equal(
    fullMain.hasAttribute('data-od-edit-touch-draggable'),
    false,
    'full-viewport container must never lock touch-action: none'
  );

  // 4) Single tap selects #dispatch-btn and marks it data-od-edit-touch-draggable="true", then touch-dragging it commits transform!
  posted.length = 0;
  fakeNow += 500;
  dispatchDoc('pointerdown', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 2,
    button: 0,
    clientX: 110,
    clientY: 170,
  });
  dispatchDoc('pointerup', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 2,
    clientX: 110,
    clientY: 170,
  });
  dispatchDoc('click', {
    target: ctaBtn,
    clientX: 110,
    clientY: 170,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(ctaBtn.getAttribute('data-od-edit-touch-draggable'), 'true');

  posted.length = 0;
  fakeNow += 600;
  dispatchDoc('pointerdown', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 3,
    button: 0,
    clientX: 110,
    clientY: 170,
  });
  dispatchDoc('pointermove', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 3,
    clientX: 155,
    clientY: 195,
    preventDefault() {},
  });
  dispatchDoc('pointerup', {
    target: ctaBtn,
    pointerType: 'touch',
    pointerId: 3,
    clientX: 155,
    clientY: 195,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(ctaBtn.style.transform, 'translate(45px, 25px)');
  const dragCommit = posted.find((m) => m.type === 'od-edit-drag-commit');
  assert.ok(dragCommit, 'touch-dragging already-selected element must emit od-edit-drag-commit');
  assert.equal(dragCommit.id, 'dispatch-btn');
  assert.equal(dragCommit.transform, 'translate(45px, 25px)');

  // 5) Touch double-tap on editable #hero-heading enters inline contenteditable text edit,
  //    and a delayed od-edit-selected-target echo for the same ID does NOT abort activeTextEdit!
  posted.length = 0;
  fakeNow += 600;
  // Tap 1
  dispatchDoc('pointerdown', {
    target: heading,
    pointerType: 'touch',
    pointerId: 4,
    button: 0,
    clientX: 140,
    clientY: 98,
  });
  dispatchDoc('pointerup', {
    target: heading,
    pointerType: 'touch',
    pointerId: 4,
    clientX: 140,
    clientY: 98,
  });
  dispatchDoc('click', {
    target: heading,
    clientX: 140,
    clientY: 98,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(heading.hasAttribute('data-od-editing'), false);

  // Tap 2 (140ms later, within 380ms & 28px threshold)
  fakeNow += 140;
  dispatchDoc('pointerdown', {
    target: heading,
    pointerType: 'touch',
    pointerId: 5,
    button: 0,
    clientX: 142,
    clientY: 99,
  });
  dispatchDoc('pointerup', {
    target: heading,
    pointerType: 'touch',
    pointerId: 5,
    clientX: 142,
    clientY: 99,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(
    heading.getAttribute('data-od-editing'),
    'true',
    'second touch tap must enter inline contenteditable editing'
  );
  assert.ok(
    posted.some((m) => m.type === 'od-edit-text-session' && m.id === 'hero-heading' && m.active === true),
    'must emit active od-edit-text-session'
  );

  // Delayed host selection echo for 'hero-heading' must NOT abort active inline text edit
  dispatchWin('message', { data: { type: 'od-edit-selected-target', id: 'hero-heading' } });
  assert.equal(
    heading.getAttribute('data-od-editing'),
    'true',
    'same-id od-edit-selected-target echo must not cancel active inline text editing'
  );

  // Finish active text edit
  dispatchWin('message', { data: { type: 'od-edit-text-finish', commit: true } });
  assert.equal(heading.hasAttribute('data-od-editing'), false);

  // 6) Touch double-tap on non-text container (card-box) drills down into its first child (hero-heading)
  //    AND survives trailing compatibility `click` (WebKit iPadOS Safari sequence without `dblclick`)!
  posted.length = 0;
  fakeNow += 600;
  dispatchDoc('pointerdown', {
    target: cardBox,
    pointerType: 'touch',
    pointerId: 6,
    button: 0,
    clientX: 48,
    clientY: 68,
  });
  dispatchDoc('pointerup', {
    target: cardBox,
    pointerType: 'touch',
    pointerId: 6,
    clientX: 48,
    clientY: 68,
  });
  dispatchDoc('click', {
    target: cardBox,
    clientX: 48,
    clientY: 68,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(cardBox.hasAttribute('data-od-edit-selected'), true);

  posted.length = 0;
  fakeNow += 120;
  dispatchDoc('pointerdown', {
    target: cardBox,
    pointerType: 'touch',
    pointerId: 7,
    button: 0,
    clientX: 49,
    clientY: 68,
  });
  dispatchDoc('pointerup', {
    target: cardBox,
    pointerType: 'touch',
    pointerId: 7,
    clientX: 49,
    clientY: 68,
    preventDefault() {},
    stopPropagation() {},
  });
  // Trailing compatibility `click` dispatched by WebKit iPadOS Safari & Chromium after 2nd touchEnd
  dispatchDoc('click', {
    target: cardBox,
    clientX: 49,
    clientY: 68,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(
    heading.hasAttribute('data-od-edit-selected'),
    true,
    'trailing synthetic click must NOT overwrite container drill-down selection back to card-box'
  );
  assert.equal(cardBox.hasAttribute('data-od-edit-selected'), false);
  const selectPosts = posted.filter((m) => m.type === 'od-edit-select');
  assert.equal(selectPosts.length, 1, 'must emit od-edit-select once without selection thrashing');
  assert.equal(selectPosts[0]?.target?.id, 'hero-heading');

  // 7) Nested container touch double-tap followed by BOTH `click` AND Chromium synthetic `dblclick`
  //    must drill down EXACTLY ONE level (full-main -> card-box), never double-drilling to hero-heading!
  posted.length = 0;
  fakeNow += 600;
  dispatchDoc('pointerdown', {
    target: fullMain,
    pointerType: 'touch',
    pointerId: 8,
    button: 0,
    clientX: 12,
    clientY: 12,
  });
  dispatchDoc('pointerup', {
    target: fullMain,
    pointerType: 'touch',
    pointerId: 8,
    clientX: 12,
    clientY: 12,
  });
  dispatchDoc('click', {
    target: fullMain,
    clientX: 12,
    clientY: 12,
    preventDefault() {},
    stopPropagation() {},
  });
  fakeNow += 110;
  dispatchDoc('pointerdown', {
    target: fullMain,
    pointerType: 'touch',
    pointerId: 9,
    button: 0,
    clientX: 13,
    clientY: 12,
  });
  dispatchDoc('pointerup', {
    target: fullMain,
    pointerType: 'touch',
    pointerId: 9,
    clientX: 13,
    clientY: 12,
    preventDefault() {},
    stopPropagation() {},
  });
  dispatchDoc('click', {
    target: fullMain,
    clientX: 13,
    clientY: 12,
    preventDefault() {},
    stopPropagation() {},
  });
  dispatchDoc('dblclick', {
    target: fullMain,
    clientX: 13,
    clientY: 12,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(
    cardBox.hasAttribute('data-od-edit-selected'),
    true,
    'nested touch double-tap + synthetic dblclick must drill down exactly 1 level to card-box'
  );
  assert.equal(heading.hasAttribute('data-od-edit-selected'), false);

  // 8) Apple Pencil (pointerType === 'pen') parity: no sticky hover, double-tap inline edit works cleanly
  posted.length = 0;
  fakeNow += 600;
  dispatchDoc('pointerover', { target: heading, pointerType: 'pen', clientX: 140, clientY: 98 });
  dispatchDoc('pointermove', { target: heading, pointerType: 'pen', clientX: 142, clientY: 99 });
  assert.equal(
    posted.some((m) => m.type === 'od-edit-hover'),
    false,
    'Apple Pencil hover/move without active drag must not leave sticky hover guides'
  );
  dispatchDoc('pointerdown', {
    target: heading,
    pointerType: 'pen',
    pointerId: 10,
    button: 0,
    clientX: 140,
    clientY: 98,
  });
  dispatchDoc('pointerup', {
    target: heading,
    pointerType: 'pen',
    pointerId: 10,
    clientX: 140,
    clientY: 98,
  });
  dispatchDoc('click', {
    target: heading,
    clientX: 140,
    clientY: 98,
    preventDefault() {},
    stopPropagation() {},
  });
  fakeNow += 130;
  dispatchDoc('pointerdown', {
    target: heading,
    pointerType: 'pen',
    pointerId: 11,
    button: 0,
    clientX: 141,
    clientY: 98,
  });
  dispatchDoc('pointerup', {
    target: heading,
    pointerType: 'pen',
    pointerId: 11,
    clientX: 141,
    clientY: 98,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(
    heading.getAttribute('data-od-editing'),
    'true',
    'Apple Pencil double-tap must enter inline contenteditable editing'
  );
});

test('Mobile/iPad Split-View chat persistence, notification/command canvas navigation, 100dvh modal wiring, Viewer custom DS preview, and Curtain touch scroll contracts', async () => {
  const [
    globalsCss,
    appSrc,
    chatSrc,
    rightSrc,
    cmdSrc,
    studioModalsSrc,
    dsModalsSrc,
    dsAcquireSrc,
    verModalSrc,
    verStageSrc,
    drawOverlaySrc,
    floatingPopoverSrc,
    injectSrc,
    resetPwSrc,
  ] = await Promise.all([
    readRepoFile('apps/web/app/globals.css'),
    readRepoFile('apps/web/src/components/od/OpenDesignApp.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectChatPane.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    readRepoFile('apps/web/src/components/od/CommandPaletteModal.tsx'),
    readRepoFile('apps/web/src/components/StudioModals.tsx'),
    readRepoFile('apps/web/src/components/od/DesignSystemModals.tsx'),
    readRepoFile('apps/web/src/components/od/DesignSystemAcquireModals.tsx'),
    readRepoFile('apps/web/src/components/od/VersionTreeModal.tsx'),
    readRepoFile('apps/web/src/components/od/VersionVisualStage.tsx'),
    readRepoFile('packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'),
    readRepoFile('packages/open-design-kit/src/draw-overlay/FloatingStagePopover.tsx'),
    readRepoFile('packages/open-design-kit/src/edit-mode/inject.ts'),
    readRepoFile('apps/web/app/reset-password/page.tsx'),
  ]);

  // 1. 100dvh modal/drawer classes defined in globals.css AND wired across all modals & reset-password
  assert.match(globalsCss, /\.od-drawer-max-h\s*\{[\s\S]*?calc\(100dvh\s*-\s*72px\)/);
  assert.match(globalsCss, /\.od-version-modal-h\s*\{[\s\S]*?calc\(100dvh\s*-\s*16px\)/);
  assert.equal((studioModalsSrc.match(/\bod-modal-max-h\b/g) || []).length, 3);
  assert.match(studioModalsSrc, /\bod-drawer-max-h\b/);
  assert.equal((dsModalsSrc.match(/\bod-modal-max-h\b/g) || []).length, 2);
  assert.equal((dsAcquireSrc.match(/\bod-modal-max-h\b/g) || []).length, 3);
  assert.match(verModalSrc, /\bod-version-modal-h\b/);
  assert.match(cmdSrc, /\bod-modal-max-h\b/);
  assert.match(resetPwSrc, /\bod-viewport-shell\b[^\n]*\boverflow-y-auto\b/);
  assert.match(resetPwSrc, /\bm-auto\b/);

  // 2. OpenDesignApp keeps ProjectChatPane mounted across mobile tab switches & Split View resizes,
  //    routes mobile collapse button to 'canvas', and switches mobilePane to 'canvas' on notification/command jumps
  assert.doesNotMatch(
    appSrc,
    /\(isMobileViewport\s*\?\s*mobilePane\s*===\s*'chat'\s*:\s*!chatCollapsed\)\s*&&/,
    'OpenDesignApp must keep ProjectChatPane mounted so unsent drafts & attachments survive tab/breakpoint switches'
  );
  assert.match(appSrc, /if\s*\(isMobileViewportRef\.current\)\s*\{\s*setMobilePane\('canvas'\);\s*return;\s*\}/);
  assert.match(appSrc, /openProjectTab\(targetProj\.id\);\s*setMobilePane\('canvas'\);/);
  assert.match(appSrc, /onViewStageOnCanvas=\{handleViewStageOnCanvas\}/);
  assert.match(chatSrc, /new ResizeObserver\(/);

  // 3. Stage 1 Step 04 renders Eye preview button for BOTH custom/subscribed AND built-in design systems
  assert.equal(
    (rightSrc.match(/aria-label="预览规范组件"/g) || []).length,
    2,
    'Both custom/subscribed and built-in design system cards in Stage 1 Step 04 must expose touch/Viewer Eye preview button'
  );
  assert.match(rightSrc, /<div ref=\{deckStateMenuRef\} className="relative shrink-0">/);
  assert.match(injectSrc, /handleCollabTouchPointerEnd/);

  // 4. VersionVisualStage supports axis-locked Curtain touch scroll + touch double-tap 50% reset;
  //    PreviewDrawOverlay supports touch double-tap toolbar reset; FloatingStagePopover tracks visualViewport
  assert.match(verStageSrc, /subMode === 'onion' \|\| subMode === 'flash' \|\| subMode === 'curtain'/);
  assert.match(verStageSrc, /lastCurtainTouchTapRef/);
  assert.match(drawOverlaySrc, /lastToolbarTouchTapRef/);
  assert.match(floatingPopoverSrc, /window\.visualViewport/);

  // 5. CommandPaletteModal SSR exposes interactive close button for touch devices in both zh and en
  assert.equal(ZH_TO_EN_EXACT['关闭命令面板'], 'Close command palette');
  const cmdEnHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(CommandPaletteModal, {
        open: true,
        projects: [],
        activeProject: null,
        designSystems: [],
        onClose: () => undefined,
        onOpenProject: () => undefined,
        onNewProject: () => undefined,
        onChangeStage: () => undefined,
        onSelectDesignSystem: () => undefined,
        onOpenDesignSystems: () => undefined,
        onOpenModelSettings: () => undefined,
        onOpenShare: () => undefined,
      })
    )
  );
  assert.match(cmdEnHtml, /\bod-modal-max-h\b/);
  assert.match(cmdEnHtml, /<button[^>]*aria-label="Close command palette"[^>]*>ESC<\/button>/);
});

test('Full-screen iPad/iPhone env(safe-area-inset-*) geometry & iOS/iPadOS Safari <16px input auto-zoom prevention are wired across all chrome, docks, modals, and standalone pages', async () => {
  const [
    globalsCss,
    chromeSrc,
    homeSrc,
    chatSrc,
    rightSrc,
    cmdSrc,
    studioModalsSrc,
    dsModalsSrc,
    dsAcquireSrc,
    verModalSrc,
    bellSrc,
    sharePageSrc,
    resetPwSrc,
    appSrc,
  ] = await Promise.all([
    readRepoFile('apps/web/app/globals.css'),
    readRepoFile('apps/web/src/components/od/WorkspaceChrome.tsx'),
    readRepoFile('apps/web/src/components/od/EntryHomeView.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectChatPane.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    readRepoFile('apps/web/src/components/od/CommandPaletteModal.tsx'),
    readRepoFile('apps/web/src/components/StudioModals.tsx'),
    readRepoFile('apps/web/src/components/od/DesignSystemModals.tsx'),
    readRepoFile('apps/web/src/components/od/DesignSystemAcquireModals.tsx'),
    readRepoFile('apps/web/src/components/od/VersionTreeModal.tsx'),
    readRepoFile('apps/web/src/components/od/NotificationBell.tsx'),
    readRepoFile('apps/web/app/share/[slug]/page.tsx'),
    readRepoFile('apps/web/app/reset-password/page.tsx'),
    readRepoFile('apps/web/src/components/od/OpenDesignApp.tsx'),
  ]);

  // 1. Safe-area custom properties + progressive 100dvh safe-area adjustments in globals.css
  assert.match(globalsCss, /--od-safe-top:\s*env\(safe-area-inset-top,\s*0px\)/);
  assert.match(globalsCss, /--od-safe-right:\s*env\(safe-area-inset-right,\s*0px\)/);
  assert.match(globalsCss, /--od-safe-bottom:\s*env\(safe-area-inset-bottom,\s*0px\)/);
  assert.match(globalsCss, /--od-safe-left:\s*env\(safe-area-inset-left,\s*0px\)/);

  for (const cls of [
    'od-safe-chrome-top',
    'od-safe-rail-backdrop',
    'od-safe-rail-drawer',
    'od-safe-pb-2_5',
    'od-safe-pb-3',
    'od-safe-stage-pad',
    'od-safe-float-bottom-4',
    'od-safe-modal-overlay',
    'od-safe-cmd-overlay',
    'od-safe-deck-header',
    'od-safe-deck-stage',
    'od-safe-page-pad',
    'od-safe-bell-popover',
    'od-safe-presence-popover',
  ]) {
    assert.match(globalsCss, new RegExp(`\\.${cls}\\b`), `globals.css must define .${cls}`);
  }

  // 2. Surface wiring across chrome, drawers, docks, modals, popovers, /share/[slug], /reset-password, and toast
  assert.match(chromeSrc, /\bod-safe-chrome-top\b/);
  assert.match(homeSrc, /\bod-safe-rail-backdrop\b/);
  assert.match(homeSrc, /\bod-safe-rail-drawer\b/);
  assert.match(homeSrc, /\bod-safe-pb-3\b/);
  assert.match(chatSrc, /\bod-safe-pb-3\b/);
  assert.match(rightSrc, /\bod-safe-stage-pad\b/);
  assert.match(rightSrc, /\bod-safe-float-bottom-4\b/);
  assert.match(rightSrc, /\bod-safe-deck-header\b/);
  assert.match(rightSrc, /\bod-safe-deck-stage\b/);
  assert.match(rightSrc, /\bod-safe-presence-popover\b/);
  assert.match(cmdSrc, /\bod-safe-cmd-overlay\b/);
  assert.ok((studioModalsSrc.match(/\bod-safe-modal-overlay\b/g) || []).length >= 3);
  assert.ok((dsModalsSrc.match(/\bod-safe-modal-overlay\b/g) || []).length >= 2);
  assert.ok((dsAcquireSrc.match(/\bod-safe-modal-overlay\b/g) || []).length >= 3);
  assert.match(verModalSrc, /\bod-safe-modal-overlay\b/);
  assert.match(bellSrc, /\bod-safe-bell-popover\b/);
  assert.match(sharePageSrc, /\bod-safe-page-pad\b/);
  assert.match(resetPwSrc, /\bod-safe-modal-overlay\b/);
  assert.match(appSrc, /var\(--od-safe-bottom,\s*0px\)/);

  // 3. iOS / iPadOS Safari <16px input auto-zoom prevention scoped strictly to coarse/WebKit touch pointers
  //    (covers Excalidraw chrome inputs/selects while keeping .excalidraw-wysiwyg canvas zoom textarea 1:1)
  assert.match(
    globalsCss,
    /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?textarea:not\(\.excalidraw-wysiwyg\)[\s\S]*?font-size:\s*16px\s*!important/
  );
  assert.match(
    globalsCss,
    /@supports\s*\(-webkit-touch-callout:\s*none\)\s*\{[\s\S]*?select\s*\{[\s\S]*?font-size:\s*16px\s*!important/
  );
});

test('ManualEditPanel & TweaksInspectorDrawer non-occluding bottom-split on phones (<640px) & split-chat iPad Portrait (<1024px), initial-open double-tap pass-through, and measureOverlayDrawerInsets geometry', async () => {
  const [manualSrc, rightSrc] = await Promise.all([
    readRepoFile('apps/web/src/components/od/ManualEditPanel.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
  ]);

  assert.match(manualSrc, /openingOverlayPassThrough/);
  assert.match(manualSrc, /sm:max-xl:pointer-events-none/);
  assert.match(manualSrc, /lg:max-xl:pointer-events-none/);
  assert.match(rightSrc, /bottomSplitBelowLg=\{!chatCollapsed\}/);

  const sampleTarget: ManualEditTarget = {
    id: 'cta-btn',
    tagName: 'button',
    kind: 'button',
    label: '同步领队离线地图',
    selector: '#cta-btn',
    text: '同步领队离线地图',
    canEditText: true,
    rect: { x: 24, y: 64, width: 180, height: 42 },
    styles: {
      color: 'rgb(255, 255, 255)',
      backgroundColor: 'rgb(24, 23, 21)',
      borderColor: 'rgba(0, 0, 0, 0)',
      borderRadius: '8px',
      fontSize: '14px',
      fontWeight: '600',
      padding: '10px 16px',
      margin: '0px',
    },
    attributes: {},
    fields: { text: '同步领队离线地图' },
    ancestors: [],
    children: [],
  };

  // Phone-only bottom split (chatCollapsed = true -> bottomSplitBelowLg = false)
  const phoneSplitHtml = renderToStaticMarkup(
    React.createElement(ManualEditPanel, {
      target: sampleTarget,
      bottomSplitBelowLg: false,
      onPreviewStyles: () => undefined,
      onPreviewText: () => undefined,
      onApplyPatch: () => undefined,
      onQuoteToChat: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(phoneSplitHtml, /\bod-landscape-side-inspector\b/);
  assert.match(phoneSplitHtml, /\bmax-sm:static\b/);
  assert.match(phoneSplitHtml, /(?:^|\s)max-sm:h-\[44%\](?:\s|$)/);
  assert.match(phoneSplitHtml, /\bmax-sm:min-h-0\b/);
  assert.match(phoneSplitHtml, /\bmax-sm:w-full\b/);
  assert.match(phoneSplitHtml, /\bmax-sm:rotate-90\b/);
  assert.doesNotMatch(phoneSplitHtml, /\bmd:max-lg:static\b/);
  assert.doesNotMatch(phoneSplitHtml, /min-h-\[188px\]|min-h-\[196px\]/);

  // Split-chat iPad Portrait (768px-1023px, md:max-lg:) bottom split while keeping 640px-767px single-pane iPad Mini full-height
  const ipadSplitChatHtml = renderToStaticMarkup(
    React.createElement(ManualEditPanel, {
      target: sampleTarget,
      bottomSplitBelowLg: true,
      onPreviewStyles: () => undefined,
      onPreviewText: () => undefined,
      onApplyPatch: () => undefined,
      onQuoteToChat: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(ipadSplitChatHtml, /\bmd:max-lg:static\b/);
  assert.match(ipadSplitChatHtml, /(?:^|\s)md:max-lg:h-\[40%\](?:\s|$)/);
  assert.match(ipadSplitChatHtml, /\bmd:max-lg:min-h-0\b/);
  assert.match(ipadSplitChatHtml, /\bmd:max-lg:w-full\b/);
  assert.match(ipadSplitChatHtml, /\bmd:max-lg:rotate-90\b/);

  // Verify measureOverlayDrawerInsets returns { left: 0, right: 0 } when drawer is static bottom-docked
  // and returns positive right inset when drawer is absolute side-overlayed
  const prevWin = (globalThis as any).window;
  let drawerPosition = 'static';
  try {
    (globalThis as any).window = {
      getComputedStyle: () => ({
        display: 'flex',
        visibility: 'visible',
        position: drawerPosition,
      }),
    };
    const mockDrawer: any = {
      getAttribute: (k: string) => (k === 'data-workspace-drawer' ? 'right' : null),
      getBoundingClientRect: () =>
        drawerPosition === 'static'
          ? { left: 8, right: 367, top: 440, bottom: 750, width: 359, height: 310 }
          : { left: 540, right: 808, top: 8, bottom: 750, width: 268, height: 742 },
    };
    const mockStage: any = {
      clientWidth: drawerPosition === 'static' ? 359 : 800,
      clientLeft: 0,
      getBoundingClientRect: () =>
        drawerPosition === 'static'
          ? { left: 8, right: 367, top: 8, bottom: 432, width: 359, height: 424 }
          : { left: 8, right: 808, top: 8, bottom: 750, width: 800, height: 742 },
    };
    const mockWorkspace: any = {
      querySelectorAll: () => [mockDrawer],
    };

    const staticInsets = measureOverlayDrawerInsets(mockWorkspace, mockStage);
    assert.deepEqual(
      staticInsets,
      { left: 0, right: 0 },
      'static bottom-split drawer must report zero horizontal overlay insets so stage toolbars center cleanly'
    );

    drawerPosition = 'absolute';
    mockStage.clientWidth = 800;
    const overlayInsets = measureOverlayDrawerInsets(mockWorkspace, mockStage);
    assert.equal(overlayInsets.left, 0);
    assert.equal(overlayInsets.right, 276);
  } finally {
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
  }
});

test('Pages & Links touch pointer drag-reorder, iPad Portrait split-chat stage-header density, stateMenu clamping, MentionTextarea touch scroll threshold, and Split-View mobilePane protection', async () => {
  const [rightSrc, appSrc, mentionSrc] = await Promise.all([
    readRepoFile('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    readRepoFile('apps/web/src/components/od/OpenDesignApp.tsx'),
    readRepoFile('apps/web/src/components/od/MentionTextarea.tsx'),
  ]);

  // 1. Pages & Links touch drag-reorder via Pointer Events + pointer capture + edge auto-scroll
  assert.match(rightSrc, /data-screen-card-fp=\{fp\}/);
  assert.match(rightSrc, /data-screen-drag-handle=\{fp\}/);
  assert.match(rightSrc, /touchScreenDragRef/);
  assert.match(rightSrc, /resolveTouchDropScreenFp\(e\.clientY\)/);
  assert.match(rightSrc, /reorderScreenFromTo\(drag\.sourceFp,\s*drag\.overFp\)/);
  assert.match(rightSrc, /setPointerCapture\(e\.pointerId\)/);
  assert.match(rightSrc, /touch-none select-none/);

  // 2. iPad Portrait (!chatCollapsed) stage-header responsive density WITHOUT CSS container-type containment
  //    (container-type: inline-size would trap position: fixed fullscreen deckMode)
  assert.doesNotMatch(rightSrc, /container-type:\s*inline-size|\b@container\b/);
  assert.match(rightSrc, /chatCollapsed\s*\?\s*'hidden md:inline'\s*:\s*'hidden lg:inline'/);
  assert.match(rightSrc, /stateMenuShiftX/);

  // 3. OpenDesignApp handleExpandChat must NOT poison mobilePane to 'chat' on >= 768px viewports
  assert.match(
    appSrc,
    /const handleExpandChat = useCallback\(\(\) => \{\s*setChatCollapsed\(false\);\s*if \(isMobileViewportRef\.current\) \{\s*setMobilePane\('chat'\);\s*\}\s*\},\s*\[\]\);/
  );

  // 4. MentionTextarea separates immediate mouse pointerdown selection from touch tap (<= 10px scroll threshold)
  assert.match(mentionSrc, /touchTapStartRef/);
  assert.match(mentionSrc, /if \(e\.pointerType === 'mouse'\)/);
  assert.match(mentionSrc, /Math\.hypot\(e\.clientX - start\.x,\s*e\.clientY - start\.y\) <= 10/);
});

test('Stage 2 & Stage 3 real-time touch collaborator cursor cleanup: VM runtime proves zero ghost cursors after both touch drag lift AND stationary tap + trailing synthetic mousemove', async () => {
  const sketchSrc = await readRepoFile(
    'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'
  );
  assert.match(sketchSrc, /activeTouchPointerIds/);
  assert.match(
    sketchSrc,
    /touchCursorClearTimer\s*=\s*setTimeout\(\(\)\s*=>\s*\{[\s\S]{0,160}?if\s*\(activeTouchPointerIds\.size\s*===\s*0\)\s*\{\s*clearLocalCursorIfActive\(\);/
  );

  const injected = injectHiDesignPreviewBridges(
    '<!doctype html><html><head></head><body><button id="btn">Tap</button></body></html>',
    {
      filePath: 'index.html',
      collabPointerTracking: true,
    }
  );
  const shimMatches = [...injected.matchAll(/<script data-od-sandbox-shim>([\s\S]*?)<\/script>/g)];
  assert.ok(shimMatches.length >= 1, 'must inject HiDesign runtime bridge script');
  const runtimeScript = shimMatches[shimMatches.length - 1]![1]!;

  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const docElListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const posted: any[] = [];
  let nowMs = 50_000;

  const docEl: any = {
    clientWidth: 390,
    clientHeight: 760,
    attrs: new Map<string, string>([['data-hidesign-state', 'populated']]),
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    },
    removeAttribute(k: string) {
      this.attrs.delete(k);
    },
    hasAttribute(k: string) {
      return this.attrs.has(k);
    },
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, contains: () => false },
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = docElListeners.get(type) || [];
      list.push(fn);
      docElListeners.set(type, list);
    },
  };

  const mockDocument: any = {
    readyState: 'complete',
    documentElement: docEl,
    body: { appendChild() {}, querySelectorAll: () => [] },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({
      style: {},
      setAttribute() {},
      appendChild() {},
      remove() {},
    }),
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const mockWindow: any = {
    innerWidth: 390,
    innerHeight: 760,
    PointerEvent: function PointerEvent() {},
    history: { pushState() {}, replaceState() {} },
    parent: {
      postMessage(payload: any) {
        posted.push(JSON.parse(JSON.stringify(payload)));
      },
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame(cb: () => void) {
      cb();
      return 1;
    },
    cancelAnimationFrame() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };
  mockWindow.self = mockWindow;

  const FakeDate = Object.assign(
    function () {
      return new Date(nowMs);
    },
    { now: () => nowMs }
  );

  vm.runInNewContext(runtimeScript, {
    window: mockWindow,
    document: mockDocument,
    Date: FakeDate,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: mockWindow.setTimeout,
    clearTimeout: mockWindow.clearTimeout,
  });

  const emitDoc = (type: string, ev: any) => {
    for (const fn of docListeners.get(type) || []) fn({ type, ...ev });
  };

  // Case 1: Stationary touch tap (NO pointermove!) followed by iOS/Chrome synthetic compatibility mousemove
  //         MUST NEVER resurrect or emit a frozen active remote ghost cursor!
  posted.length = 0;
  emitDoc('touchstart', { touches: [{ clientX: 120, clientY: 240 }] });
  emitDoc('pointerdown', { pointerType: 'touch', clientX: 120, clientY: 240 });
  nowMs += 45;
  emitDoc('pointerup', { pointerType: 'touch', clientX: 120, clientY: 240 });
  emitDoc('touchend', { touches: [] });
  nowMs += 20;
  emitDoc('mousemove', { clientX: 120, clientY: 240 });

  const tapCursors = posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER');
  assert.equal(
    tapCursors.some((m) => m.active === true),
    false,
    'stationary touch tap + trailing compatibility mousemove must never broadcast an active ghost cursor'
  );

  // Case 2: Active touch drag broadcasts live cursor coordinates, immediately clears ({ active: false }) on finger lift,
  //         and ignores trailing synthetic mousemove!
  posted.length = 0;
  nowMs += 100;
  emitDoc('touchstart', { touches: [{ clientX: 80, clientY: 160 }] });
  emitDoc('pointerdown', { pointerType: 'touch', clientX: 80, clientY: 160 });
  nowMs += 40;
  emitDoc('pointermove', { pointerType: 'touch', clientX: 195, clientY: 380 });
  const afterDragMove = posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER');
  assert.equal(afterDragMove.length, 1);
  assert.equal(afterDragMove[0]?.active, true);
  assert.equal(afterDragMove[0]?.xPct, 50);
  assert.equal(afterDragMove[0]?.yPct, 50);

  nowMs += 40;
  emitDoc('pointerup', { pointerType: 'touch', clientX: 195, clientY: 380 });
  emitDoc('touchend', { touches: [] });
  nowMs += 15;
  emitDoc('mousemove', { clientX: 195, clientY: 380 });

  const allDragCursors = posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER');
  assert.equal(
    allDragCursors[allDragCursors.length - 1]?.active,
    false,
    'lifting finger after touch drag must end with { active: false } and stay cleared after synthetic mousemove'
  );
  assert.equal(
    allDragCursors.filter((m) => m.active === true).length,
    1,
    'trailing synthetic mousemove after pointerup must not re-activate cursor'
  );

  // Case 3: Apple Pencil (pointerType === 'pen') stroke & lift clears collaborator cursor immediately without leaving ghost cursor
  posted.length = 0;
  nowMs += 300;
  emitDoc('pointerdown', { pointerType: 'pen', pointerId: 21, clientX: 78, clientY: 152 });
  nowMs += 50;
  emitDoc('pointermove', { pointerType: 'pen', pointerId: 21, clientX: 156, clientY: 304 });
  assert.equal(
    posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER' && m.active === true).length,
    1,
    'Apple Pencil move must broadcast active collaborator cursor'
  );
  nowMs += 40;
  emitDoc('pointerup', { pointerType: 'pen', pointerId: 21, clientX: 156, clientY: 304 });
  nowMs += 15;
  emitDoc('mousemove', { clientX: 156, clientY: 304 });
  const penCursors = posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER');
  assert.equal(
    penCursors[penCursors.length - 1]?.active,
    false,
    'lifting Apple Pencil must immediately emit { active: false } so no frozen ghost cursor lingers'
  );

  // Case 4: Multi-touch 2-finger pinch keeps cursor active when Finger 1 lifts and clears only when Finger 2 lifts
  posted.length = 0;
  nowMs += 300;
  emitDoc('touchstart', { touches: [{ clientX: 60, clientY: 100 }] });
  emitDoc('pointerdown', { pointerType: 'touch', pointerId: 31, clientX: 60, clientY: 100 });
  emitDoc('touchstart', {
    touches: [
      { clientX: 60, clientY: 100 },
      { clientX: 200, clientY: 260 },
    ],
  });
  emitDoc('pointerdown', { pointerType: 'touch', pointerId: 32, clientX: 200, clientY: 260 });
  nowMs += 50;
  emitDoc('pointermove', { pointerType: 'touch', pointerId: 31, clientX: 78, clientY: 114 });
  assert.equal(posted.some((m) => m.type === 'HIDESIGN_COLLAB_POINTER' && m.active === true), true);
  // Finger 1 lifts while Finger 2 stays on screen
  emitDoc('pointerup', { pointerType: 'touch', pointerId: 31, clientX: 78, clientY: 114 });
  emitDoc('touchend', { touches: [{ clientX: 200, clientY: 260 }] });
  assert.equal(
    posted.some((m) => m.type === 'HIDESIGN_COLLAB_POINTER' && m.active === false),
    false,
    'lifting first finger during 2-finger gesture must not prematurely clear active cursor while second finger remains down'
  );
  // Finger 2 lifts
  emitDoc('pointerup', { pointerType: 'touch', pointerId: 32, clientX: 200, clientY: 260 });
  emitDoc('touchend', { touches: [] });
  assert.equal(
    posted[posted.length - 1]?.active,
    false,
    'lifting last remaining finger must clear collaborator cursor'
  );

  // Case 5: Desktop mouse pointermove + pointerleave continues to broadcast & clear cleanly
  posted.length = 0;
  nowMs += 2_000;
  emitDoc('pointermove', { pointerType: 'mouse', clientX: 97.5, clientY: 190 });
  assert.equal(posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER' && m.active === true).length, 1);
  emitDoc('pointerleave', { pointerType: 'mouse' });
  const mouseCursors = posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER');
  assert.equal(mouseCursors[mouseCursors.length - 1]?.active, false);
});

test('PreviewDrawOverlay arrow tool + multi-touch pointerId isolation, VersionTreeModal popover clamping, Pages & Links long-press reorder, and Stage 2 short-landscape min-h-0 safety', async () => {
  const [
    globalsCss,
    drawSrc,
    injectSrc,
    sketchSrc,
    sketchHostSrc,
    rightSrc,
    verModalSrc,
    chatSrc,
    shareSrc,
  ] = await Promise.all([
    readRepoFile('apps/web/app/globals.css'),
    readRepoFile('packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'),
    readRepoFile('packages/open-design-kit/src/edit-mode/inject.ts'),
    readRepoFile('packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
    readRepoFile('apps/web/src/components/od/SketchCanvasHost.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    readRepoFile('apps/web/src/components/od/VersionTreeModal.tsx'),
    readRepoFile('apps/web/src/components/od/ProjectChatPane.tsx'),
    readRepoFile('apps/web/app/share/[slug]/page.tsx'),
  ]);

  // 1. PreviewDrawOverlay exposes box / pen / arrow / text tools in zh & en and isolates activeDrawPointerIdRef against palm touches
  assert.match(drawSrc, /export type DrawToolKind = 'box' \| 'pen' \| 'arrow' \| 'text'/);
  assert.match(drawSrc, /activeDrawPointerIdRef/);
  assert.match(drawSrc, /data-draw-arrow="true"/);
  assert.match(injectSrc, /m\.kind === 'arrow'/);

  const drawZhHtml = renderToStaticMarkup(
    React.createElement(
      PreviewDrawOverlay,
      {
        active: true,
        locale: 'zh',
        onClose: () => undefined,
        onSubmitAnnotation: () => undefined,
      },
      React.createElement('div', null, 'canvas')
    )
  );
  assert.match(drawZhHtml, /aria-label="框选区域"/);
  assert.match(drawZhHtml, /aria-label="手绘标记"/);
  assert.match(drawZhHtml, /aria-label="箭头标注"/);
  assert.match(drawZhHtml, /aria-label="文字说明"/);

  const drawEnHtml = renderToStaticMarkup(
    React.createElement(
      PreviewDrawOverlay,
      {
        active: true,
        locale: 'en',
        onClose: () => undefined,
        onSubmitAnnotation: () => undefined,
      },
      React.createElement('div', null, 'canvas')
    )
  );
  assert.match(drawEnHtml, /aria-label="Arrow Mark"/);

  // 2. Short-height landscape side-inspector & Stage 2 short-height min-h:0 prevent crushing canvas or pushing sketch-action-bar off-screen
  assert.match(globalsCss, /@media\s*\(min-width:\s*640px\)\s*and\s*\(max-height:\s*560px\)/);
  assert.match(globalsCss, /\.od-landscape-side-inspector/);
  assert.match(globalsCss, /@media\s*\(max-height:\s*560px\)\s*\{[\s\S]*?\[data-hidesign-sketch-host="true"\]\s*\{\s*min-height:\s*0;/);
  assert.match(sketchSrc, /data-hidesign-sketch-host="true"/);
  assert.match(sketchHostSrc, /data-hidesign-sketch-host="true"/);
  assert.match(
    sketchSrc,
    /if\s*\(activeTouchPointerIds\.size\s*>\s*0\)\s*\{\s*return;\s*\}/,
    'Stage 2 multi-touch pinch must keep pointer gesture active until last finger lifts'
  );

  // 3. VersionTreeModal clamps all 4 popovers horizontally & vertically inside dialogShellRef, and ProjectChatPane respects safe container width
  assert.match(verModalSrc, /dialogShellRef/);
  assert.match(verModalSrc, /envPopoverPanelRef/);
  assert.match(verModalSrc, /moreMenuPanelRef/);
  assert.match(verModalSrc, /clampPopovers/);
  assert.doesNotMatch(chatSrc, /max-w-\[calc\(100vw-24px\)\]/);

  // 4. Pages & Links supports both grip handle drag AND stationary 280ms card long-press reorder; Share pin composer includes guest author field
  assert.match(rightSrc, /touchCardLongPressRef/);
  assert.match(rightSrc, /suppressCardClickUntilRef/);
  assert.match(rightSrc, /e\.pointerType === 'touch' \|\| e\.pointerType === 'pen'/);
  assert.match(shareSrc, /你的称呼（选填）/);
});

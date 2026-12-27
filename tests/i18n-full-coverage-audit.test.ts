import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import { NextRequest } from 'next/server';
import {
  buildCustomSpecimenHtml,
  buildFallbackDesignMd,
  ensureEnglishExactCatalogLoaded,
  evaluateStageWorkflow,
  formatCollaboratorDisplayName,
  formatSystemWorkspaceDisplayName,
  isEnglishExactCatalogLoaded,
  localizeSystemVersionLabel,
  registerEnglishExactCatalog,
  setEnglishExactCatalogImporterForTests,
  translateUiText,
  ZH_TO_EN_EXACT,
  type AssetCatalog,
  type AuthUser,
  type ByokVaultStatus,
  type LocalRuntimesResponse,
  type ProjectRecord,
} from '../packages/shared/src/index';
import {
  AuthActionError,
  createNewProject,
  flushPendingProjectStoreWrites,
  registerUser,
} from '../packages/db/src/index';
import { createCustomDesignSystem } from '../packages/agent-core/src/assetsLoader';
import { formatModelErrorForUser } from '../packages/agent-core/src/modelRouter';
import {
  buildGenerateWireframeSketchParameters,
  buildPatchSketchElementsParameters,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/orchestrator';
import { findHeadlessBrowserBinary } from '../packages/agent-core/src/websiteBrowserCapture';
import { analyzeWebsiteDesignSignals } from '../packages/agent-core/src/websiteDesignExtractor';
import { injectHiDesignPreviewBridges } from '../packages/open-design-kit/src/edit-mode/inject';
import { GenUISurfaceCard } from '../packages/open-design-kit/src/genui/GenUISurfaceCard';
import { KitLocaleProvider } from '../packages/open-design-kit/src/i18n';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import { buildInteractiveMultiPageBundleHtml } from '../apps/web/src/lib/exporters';
import { middleware } from '../apps/web/middleware';
import { POST as assetsRoutePost } from '../apps/web/app/api/assets/route';
import { POST as extractUrlRoutePost } from '../apps/web/app/api/assets/extract-url/route';
import { POST as loginRoutePost } from '../apps/web/app/api/auth/login/route';
import { POST as registerRoutePost } from '../apps/web/app/api/auth/register/route';
import { readJsonBodyWithLimit } from '../apps/web/src/lib/requestBodyLimit';
import {
  checkRequestByokPermission,
  checkWorkspacePermission,
  handleAuthRouteError,
} from '../apps/web/src/lib/authz';
import { AccountWorkspacePanel } from '../apps/web/src/components/od/AccountWorkspacePanel';
import { ProjectChatPane } from '../apps/web/src/components/od/ProjectChatPane';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome';
import { DesignSystemPreviewModal } from '../apps/web/src/components/od/DesignSystemModals';
import {
  CritiqueDrawer,
  ModelSettingsModal,
  ShareHandoffModal,
} from '../apps/web/src/components/StudioModals';

const CJK_RE = /[\u4e00-\u9fff]/;
const ISOLATED_TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'hidesign-i18n-coverage-test-')
);
process.env.HIDESIGN_DATA_DIR = ISOLATED_TEST_DATA_DIR;
test.after(async () => {
  await flushPendingProjectStoreWrites(ISOLATED_TEST_DATA_DIR).catch(() => undefined);
  await fsp.rm(ISOLATED_TEST_DATA_DIR, { recursive: true, force: true }).catch(() => undefined);
});

function assertZeroCjk(label: string, htmlOrText: string): void {
  const cleaned = htmlOrText
    .replace(
      /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
      '<button data-hidesign-lang-switcher="true"></button>'
    )
    .replace(/\ssrcDoc="[^"]*"/gi, '');
  const match = CJK_RE.exec(cleaned);
  if (match) {
    const idx = match.index;
    const ctx = cleaned.slice(Math.max(0, idx - 60), Math.min(cleaned.length, idx + 80));
    assert.fail(`[${label}] leaked untranslated CJK "${match[0]}" near:\n${ctx}`);
  }
}

function synthesizeSampleFromPatternRegex(reStr: string): string {
  let body = reStr.replace(/^\/\^/, '').replace(/\$\/i?$/, '');
  body = body
    .replaceAll('(\\d{1,2})', '3')
    .replaceAll('(\\d{4})', '2026')
    .replaceAll('(\\d{2})', '05')
    .replaceAll('(\\d+)', '3')
    .replaceAll('([0-9a-zA-Z_-]+)', 'abc')
    .replaceAll('([^「」]+)', '管理员')
    .replaceAll('([\\s\\S]+)', 'Sample')
    .replaceAll('([^\\s（(]+)', 'index.html')
    .replaceAll('([^\\s]+\\.html)', 'index.html')
    .replaceAll('(.+?)', 'Sample')
    .replaceAll('(.+)', 'Sample')
    .replaceAll('(.*)', 'Sample')
    .replaceAll('[（(]', '（')
    .replaceAll('[）)]', '）')
    .replaceAll('[：:]', '：')
    .replaceAll('[，,]', '，')
    .replaceAll('[「"]?', '「')
    .replaceAll('[」"]?', '」')
    .replace(/\(\?:([^|)]+)\|[^)]+\)\?/g, '$1')
    .replace(/\(\?:([^|)]+)\|[^)]+\)/g, '$1')
    .replace(/\(\?:([^)]+)\)\?/g, '$1')
    .replace(/\(\?:([^)]+)\)/g, '$1')
    .replaceAll('\\s*', ' ')
    .replaceAll('\\s+', ' ')
    .replaceAll('\\.', '.')
    .replaceAll('\\(', '(')
    .replaceAll('\\)', ')')
    .replaceAll('\\[', '[')
    .replaceAll('\\]', ']')
    .replaceAll('\\/', '/')
    .replaceAll('\\+', '+')
    .replaceAll('\\?', '?');
  return body.replace(/\s+/g, ' ').trim();
}

test('ZH_TO_EN_PATTERNS has zero shadowed rules and translates compound P1-A / VersionDiff / Provenance strings cleanly', () => {
  registerEnglishExactCatalog(ZH_TO_EN_EXACT);

  // 1. Regression checks for previously shadowed rules
  assert.equal(translateUiText('已批量导入 3 套设计规范', 'en'), 'Imported 3 design systems');
  assert.equal(translateUiText('已批量导入 1 套设计规范', 'en'), 'Imported 1 design system');
  assert.equal(
    translateUiText('忽略格式异常的 tokens.json，已使用 CSS/Markdown 内容组装规范', 'en'),
    'Ignored malformed tokens.json and assembled system from CSS/Markdown'
  );
  assert.equal(translateUiText('移除 3 处元素', 'en'), '-3 elements');
  assert.equal(translateUiText('移除 1 个元素', 'en'), '-1 element');
  assert.equal(translateUiText('移除 3 个', 'en'), '-3 removed');
  assert.equal(translateUiText('移除 (3)', 'en'), 'Removed (3)');
  assert.equal(translateUiText('移除 gpt-4o', 'en'), 'Remove gpt-4o');
  assert.equal(translateUiText('品牌规范', 'en'), 'Brand System');

  // 2. P1-A localized wireframe patch summary & provenance & sync displayContent
  assert.equal(
    translateUiText('局部精修线框（更新 6、新增 30、移除 2、规整手绘 4，共 114 个元素）', 'en'),
    'Refined wireframe (6 updated, +30 added, -2 removed, 4 tidied, 114 total)'
  );
  assert.equal(
    localizeSystemVersionLabel('局部精修线框（更新 6、新增 30、移除 2、规整手绘 4，共 114 个元素）', 'en'),
    'Refined wireframe (6 updated, +30 added, -2 removed, 4 tidied, 114 total)'
  );
  assert.equal(
    translateUiText('局部精修线框（局部调整）', 'en'),
    'Refined wireframe (localized adjustment)'
  );
  assert.equal(translateUiText('来自订阅源：远程订阅', 'en'), 'From subscription: Remote feed');
  assert.equal(translateUiText('导入来源：外部规范', 'en'), 'Imported from: External spec');
  assert.equal(
    translateUiText('已载入三阶段交互示范「Studio Flow」', 'en'),
    'Loaded 3-stage interactive showcase "Studio Flow"'
  );
  assert.equal(
    translateUiText('按最新想法（产品简报、设计规范）同步更新草图', 'en'),
    'Sync wireframe from updated Brief (Product Brief, Design Systems)'
  );
  assert.equal(
    translateUiText('按最新想法（视觉规范与产品方案）同步更新原型', 'en'),
    'Sync prototype from updated Brief (design system & product spec)'
  );
  assert.equal(
    translateUiText('按最新想法与草图（84 元素）同步更新原型', 'en'),
    'Sync prototype from latest Brief & wireframe (84 elements)'
  );
  assert.equal(
    translateUiText('按最新草图（84 元素）同步更新原型', 'en'),
    'Sync prototype from latest wireframe (84 elements)'
  );
  assert.equal(
    translateUiText('确认决策：Fulfillment Queue、Batch Print', 'en'),
    'Confirmed selection: Fulfillment Queue, Batch Print'
  );
  assert.equal(
    translateUiText('执行「1 想法」需求与功能边界走查', 'en'),
    'Run Stage 1 requirement & scope completeness review'
  );
  assert.equal(
    translateUiText('执行「2 草图」交互流转与状态覆盖走查', 'en'),
    'Run Stage 2 wireframe flow & state coverage review'
  );
  assert.equal(
    localizeSystemVersionLabel('局部精修线框', 'en'),
    'Localized wireframe refinement'
  );

  // 3. Automated shadowing & CJK-leak audit across all single-line rules in ZH_TO_EN_PATTERNS
  const runtimeSrc = fs.readFileSync(
    path.resolve('packages/shared/src/i18nRuntime.ts'),
    'utf8'
  );
  const lines = runtimeSrc.split('\n');
  let inPatterns = false;
  const patternEntries: Array<{ line: number; reSrc: string; re: RegExp }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes('const ZH_TO_EN_PATTERNS:')) inPatterns = true;
    if (inPatterns && lines[i].startsWith('];')) break;
    if (inPatterns) {
      const m = /^\s*\[(\/\^.+\$\/i?),/.exec(lines[i]);
      if (m) {
        const reSrc = m[1];
        const flags = reSrc.endsWith('/i') ? 'i' : '';
        const inner = reSrc.slice(1, reSrc.lastIndexOf('/'));
        try {
          patternEntries.push({ line: i + 1, reSrc, re: new RegExp(inner, flags) });
        } catch {
          // multi-line rule
        }
      }
    }
  }
  assert.ok(patternEntries.length >= 200);

  for (let idx = 0; idx < patternEntries.length; idx += 1) {
    const entry = patternEntries[idx];
    const sample = synthesizeSampleFromPatternRegex(entry.reSrc);
    if (!entry.re.test(sample)) continue;
    for (let j = 0; j < idx; j += 1) {
      const earlier = patternEntries[j];
      assert.equal(
        earlier.re.test(sample),
        false,
        `ZH_TO_EN_PATTERNS L${entry.line} (${entry.reSrc}) is shadowed by earlier L${earlier.line} (${earlier.reSrc}) on sample "${sample}"`
      );
    }
    const out = translateUiText(sample, 'en');
    assert.equal(
      CJK_RE.test(out),
      false,
      `ZH_TO_EN_PATTERNS L${entry.line} (${entry.reSrc}) leaked CJK on "${sample}" -> "${out}"`
    );
  }
});

test('Repo-wide TypeScript AST audit guarantees zero untranslated UI toast, error, displayContent, and diagnostic strings', () => {
  registerEnglishExactCatalog(ZH_TO_EN_EXACT);

  function walkCodeFiles(dir: string, out: string[] = []): string[] {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.next' || ent.name === 'node_modules' || ent.name === 'dist') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkCodeFiles(full, out);
      else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith('.d.ts')) out.push(full);
    }
    return out;
  }

  const files = [
    ...walkCodeFiles('apps/web/app'),
    ...walkCodeFiles('apps/web/src'),
    ...walkCodeFiles('packages/open-design-kit/src'),
    ...walkCodeFiles('packages/shared/src'),
    ...walkCodeFiles('packages/agent-core/src'),
    ...walkCodeFiles('packages/db/src'),
  ];

  const sinkFnRe =
    /^(t|translateUiText|notify|onToast|showToast|pushToast|promptMissingModelConfig|setError|setFormError|setAuthError|setActionError|setPasscodeError|setLoadError|setMissingNotice|setSubError|setInviteError|setResetError|setTestError|setSaveError)$/;

  function sampleExpr(expr: ts.Expression, sf: ts.SourceFile): string[] {
    if (ts.isParenthesizedExpression(expr)) return sampleExpr(expr.expression, sf);
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
    if (ts.isConditionalExpression(expr)) {
      const cond = expr.condition.getText(sf);
      if (/\bisEn\b/.test(cond) && !/!\s*isEn/.test(cond)) return sampleExpr(expr.whenTrue, sf);
      if (/!\s*isEn\b|locale\s*!==\s*['"]en['"]|locale\s*===\s*['"]zh['"]/.test(cond)) {
        return sampleExpr(expr.whenFalse, sf);
      }
      if (/locale\s*===\s*['"]en['"]/.test(cond)) return sampleExpr(expr.whenTrue, sf);
      return [...sampleExpr(expr.whenTrue, sf), ...sampleExpr(expr.whenFalse, sf)];
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return [...sampleExpr(expr.left, sf), ...sampleExpr(expr.right, sf)];
    }
    if (ts.isTemplateExpression(expr)) {
      let acc = [expr.head.text];
      for (const sp of expr.templateSpans) {
        const et = sp.expression.getText(sf);
        let vals: string[];
        if (
          ts.isConditionalExpression(sp.expression) ||
          ts.isStringLiteral(sp.expression) ||
          ts.isTemplateExpression(sp.expression)
        ) {
          vals = sampleExpr(sp.expression, sf);
        } else if (/\bms\b|latency|duration|timeout|sec|retryAfter/i.test(et)) {
          vals = ['42'];
        } else if (/status|code/i.test(et)) {
          vals = ['500'];
        } else if (
          /count|length|num|total|used|limit|idx|size|removed|created|updated|failed|revived|backedUp|max|min/i.test(
            et
          )
        ) {
          vals = ['3'];
        } else if (/file|path|screen|fp/i.test(et)) {
          vals = ['index.html'];
        } else {
          vals = ['Sample'];
        }
        const next: string[] = [];
        for (const p of acc) {
          for (const v of vals) next.push(p + v + sp.literal.text);
        }
        acc = next.slice(0, 8);
      }
      return acc;
    }
    return [];
  }

  const failures: string[] = [];

  for (const f of files) {
    if (f.includes('i18nCatalog.ts') || f.includes('i18nRuntime.ts')) continue;
    const src = fs.readFileSync(f, 'utf8');
    const sf = ts.createSourceFile(
      f,
      src,
      ts.ScriptTarget.Latest,
      true,
      f.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const fnName = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : '';
        if (sinkFnRe.test(fnName) && node.arguments[0]) {
          for (const s of sampleExpr(node.arguments[0], sf)) {
            if (CJK_RE.test(s)) {
              const testStr =
                fnName === 'promptMissingModelConfig'
                  ? `请先配置模型或启用本地 CLI 后再${s}`
                  : s;
              const tr = translateUiText(testStr, 'en');
              if (CJK_RE.test(tr)) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
                failures.push(`[${fnName}] ${f}:${line} "${s}" => "${tr}"`);
              }
            }
          }
        }
      }
      if (ts.isPropertyAssignment(node)) {
        const propName = node.name.getText(sf).replace(/['"]/g, '');
        if (
          [
            'error',
            'invalidBodyError',
            'displayContent',
            'buttonLabel',
            'reason',
            'disabledReason',
          ].includes(propName)
        ) {
          for (const s of sampleExpr(node.initializer, sf)) {
            if (CJK_RE.test(s)) {
              const tr = translateUiText(s, 'en');
              if (CJK_RE.test(tr)) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
                failures.push(`[prop:${propName}] ${f}:${line} "${s}" => "${tr}"`);
              }
            }
          }
        }
      }
      if (
        ts.isNewExpression(node) &&
        node.expression.getText(sf).endsWith('Error') &&
        node.arguments?.[0]
      ) {
        for (const s of sampleExpr(node.arguments[0], sf)) {
          if (CJK_RE.test(s)) {
            const tr = translateUiText(s, 'en');
            if (CJK_RE.test(tr)) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              failures.push(`[throw Error] ${f}:${line} "${s}" => "${tr}"`);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  assert.deepEqual(failures, []);
});

test('SSR English mode covers P0-B / P1-A surfaces: Chat tooltip hygiene, Share pinned snapshots, Model Routing, All-Stage Critique, Provenance & GenUISurfaceCard', async () => {
  registerEnglishExactCatalog(ZH_TO_EN_EXACT);
  const noop = () => {};
  const asyncNoop = async () => {};

  const catalog: AssetCatalog = {
    extractedAt: '2026-12-27T00:00:00.000Z',
    upstream: 'hidesign',
    license: 'Apache-2.0',
    designSystems: [
      {
        id: 'vercel',
        slug: 'vercel',
        name: 'Vercel (Geist)',
        category: 'AI 与开发',
        description: '黑白高对比工程质感，单像素细边框与等宽数字排版。',
        swatch: { accent: '#171717', bg: '#ffffff', ink: '#171717' },
        files: ['DESIGN.md', 'tokens.css'],
        tags: ['深色界面'],
      },
      {
        id: 'custom-audio',
        slug: 'custom-audio',
        name: 'Quiet Studio',
        category: '音乐播放',
        description: 'Minimal audio player system.',
        isCustom: true,
        source: { type: 'subscription' },
        swatch: { accent: '#15803d', bg: '#faf9f6', ink: '#181715' },
        files: ['DESIGN.md', 'tokens.css'],
      },
    ],
    templates: [],
    skills: [],
  };

  const baseProject = await createNewProject(
    'Atlas Dispatch',
    'A keyboard-first dispatch console for regional courier teams.'
  );
  const project: ProjectRecord = {
    ...baseProject,
    activeStage: 'prototype',
    shareEnabled: true,
    shareConfig: {
      pinnedVersionId: 'ver-sys-1',
      hasPasscode: true,
      expiresAt: '2027-01-15T12:00:00.000Z',
      allowComments: true,
      exposeInternalComments: false,
    },
    files: {
      'index.html': '<!doctype html><html><body><main><h1>Dispatch</h1></main></body></html>',
    },
    versions: [
      {
        id: 'ver-sys-1',
        projectId: baseProject.id,
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: '按草图生成可交互原型',
        content: '<!doctype html><html><body><main><h1>Dispatch</h1></main></body></html>',
        createdAt: '2026-12-27T00:00:00.000Z',
      },
      {
        id: 'ver-user-2',
        projectId: baseProject.id,
        parentVersionId: 'ver-sys-1',
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'Custom Courier Milestone',
        content: '<!doctype html><html><body><main><h1>Dispatch v2</h1></main></body></html>',
        createdAt: '2026-12-27T00:10:00.000Z',
      },
    ],
    critiques: [
      {
        id: 'crit-1',
        stage: 'idea',
        personaName: 'Maya Lin',
        personaRole: '产品策略与信息层级',
        severity: 'warning',
        title: 'Clarify exception cutoff rules',
        comment: 'Specify late-pickup escalation thresholds.',
        fixPrompt: 'Add cutoff rules to brief',
        resolved: false,
      },
      {
        id: 'crit-2',
        stage: 'sketch',
        personaName: 'Evan Chen',
        personaRole: '无障碍与键盘操作审计',
        severity: 'opportunity',
        title: 'Add keyboard shortcut hint bar',
        comment: 'Expose batch triage hotkeys.',
        fixPrompt: 'Add shortcut bar',
        resolved: false,
      },
    ],
    messages: [
      {
        id: 'm-1',
        role: 'user',
        stage: 'sketch',
        // Internal Chinese LLM tool instruction that MUST NOT leak into title="" tooltip when displayContent is present
        content: '请根据下方「3 原型」最新定稿的页面结构，调用 patch_sketch_elements 逆向同步更新线框画布。',
        displayContent: '从最新原型（4 个页面）逆向同步线框流转结构',
        createdAt: '2026-12-27T00:01:00.000Z',
      },
      {
        id: 'm-2',
        role: 'assistant',
        stage: 'sketch',
        content: 'Updated wireframe flow.',
        actionsTaken: ['局部精修线框（更新 6、新增 30，共 114 个元素）'],
        toolSteps: [
          {
            id: 'ts-1',
            name: 'patch_sketch_elements',
            label: '局部精修线框（局部调整）',
            status: 'done',
            durationMs: 120,
          },
        ],
        createdAt: '2026-12-27T00:01:05.000Z',
      },
      {
        id: 'm-3',
        role: 'user',
        stage: 'idea',
        content: '请对当前「1 想法」执行全面的需求完备性与功能边界走查...',
        displayContent: '执行「1 想法」需求与功能边界走查',
        createdAt: '2026-12-27T00:02:00.000Z',
      },
    ],
  };

  const renderEn = (el: React.ReactElement) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, el));

  // 1. ProjectChatPane: zero leaked Chinese internal prompt in title="" & localized patch_sketch_elements step
  const chatHtml = renderEn(
    React.createElement(ProjectChatPane, {
      project,
      stage: 'prototype',
      workflow: evaluateStageWorkflow(project),
      activeFilePath: 'index.html',
      catalog,
      byok: { provider: 'openai', model: 'gpt-4o', apiKey: '__SERVER_VAULT__' },
      vaultProvider: 'openai',
      streaming: {
        active: false,
        thinking: '',
        text: '',
        toolSteps: [],
      },
      queuedItems: [],
      quotedContext: null,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageVault: true,
      onClearQuote: noop,
      onSetQuote: noop,
      onCollapse: noop,
      onSwitchStage: noop,
      onExecuteStageProposal: noop,
      onSelectDesignSystem: noop,
      onOpenDesignSystemPreview: noop,
      onOpenCreateDesignSystem: noop,
      onRespondGenUI: noop,
      onSendMessage: asyncNoop,
      onEnqueueMessage: noop,
      onRemoveQueuedItem: noop,
      onStopStreaming: noop,
      onSelectSavedModel: noop,
      onOpenModelSettings: noop,
    })
  );
  assertZeroCjk('ProjectChatPane (persisted P1-A turns & tooltips)', chatHtml);
  assert.match(chatHtml, /Reverse-sync wireframe flow from 4 prototype screens/);
  assert.match(chatHtml, /Run Stage 1 requirement &amp; scope completeness review/);
  assert.match(chatHtml, /Refined wireframe \(localized adjustment\)/);

  // 2. ShareHandoffModal: pinned system snapshot localizes while custom label stays verbatim
  const shareHtml = renderEn(
    React.createElement(ShareHandoffModal, {
      open: true,
      onClose: noop,
      project,
      designMd: '# Design',
      tokensCss: ':root {}',
      canShareProject: true,
      canManageComments: true,
      onToggleShareEnabled: asyncNoop,
      onUpdateShareSettings: asyncNoop,
    })
  );
  assertZeroCjk('ShareHandoffModal (shareEnabled + pinned snapshot)', shareHtml);
  assert.match(shareHtml, /Build interactive prototype from sketch \(index\.html\)/);
  assert.match(shareHtml, /Custom Courier Milestone \(index\.html\)/);

  // 3. ModelSettingsModal with >= 2 saved models (Smart Routing) + Local CLI runtimes
  const vaultStatus: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-4o',
    keyPreview: 'sk-•••1234',
    activeModelId: 'openai::gpt-4o',
    autoFailoverEnabled: true,
    fastModelId: 'openai::gpt-4o-mini',
    flagshipModelId: 'openai::gpt-4o',
    savedModels: [
      {
        id: 'openai::gpt-4o',
        provider: 'openai',
        model: 'gpt-4o',
        keyPreview: 'sk-•••1234',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
      {
        id: 'openai::gpt-4o-mini',
        provider: 'openai',
        model: 'gpt-4o-mini',
        keyPreview: 'sk-•••5678',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
    ],
  };
  const localRuntimes: LocalRuntimesResponse = {
    enabled: true,
    checkedAt: '2026-12-27T00:00:00.000Z',
    runtimes: [
      {
        provider: 'local-claude',
        label: '本地 Claude Code',
        binary: 'claude',
        enabled: true,
        installed: true,
        authenticated: false,
        loginHint: '请在终端运行 `claude auth login` 完成授权登录',
        reason: '尚未登录 Claude Code',
      },
    ],
  };
  for (const prov of ['openai', 'local-claude'] as const) {
    const modelModalHtml = renderEn(
      React.createElement(ModelSettingsModal, {
        open: true,
        onClose: noop,
        config: { provider: prov, model: 'gpt-4o', apiKey: '' },
        vaultStatus,
        localRuntimes,
        canManageVault: true,
        onSave: noop,
        onSelectSavedModel: noop,
        onRemoveSavedModel: noop,
        onUpdateModelRouting: asyncNoop,
        onClearVault: asyncNoop,
        onRefreshLocalRuntimes: asyncNoop,
      })
    );
    assertZeroCjk(`ModelSettingsModal (${prov})`, modelModalHtml);
  }

  // 4. CritiqueDrawer across all 3 stages (ready & unready) + Chinese personaRole translation
  for (const st of ['idea', 'sketch', 'prototype'] as const) {
    for (const ready of [true, false]) {
      const critHtml = renderEn(
        React.createElement(CritiqueDrawer, {
          open: true,
          onClose: noop,
          critiques: ready ? project.critiques : [],
          activeStage: st,
          hasIdeaReady: ready,
          hasSketchElements: ready,
          hasPrototypeFiles: ready,
          activeHtml: project.files['index.html'],
          activeFilePath: 'index.html',
          files: project.files,
          screens: project.productGraph.screens,
          isLiveModel: true,
          canWriteProject: true,
          canManageVault: true,
          onRunReview: noop,
          onFixCritique: noop,
          onFixAllCritiques: noop,
          onFixAntiSlop: noop,
        })
      );
      assertZeroCjk(`CritiqueDrawer (${st}, ready=${ready})`, critHtml);
    }
  }

  // 5. DesignSystemPreviewModal provenance fallback ('远程订阅' -> 'Remote feed')
  const dsPreviewHtml = renderEn(
    React.createElement(DesignSystemPreviewModal, {
      open: true,
      item: catalog.designSystems[1],
      designMd: '# Quiet Studio',
      tokensCss: ':root {}',
      isActive: false,
      canEdit: true,
      onClose: noop,
      onApply: noop,
      onEdit: noop,
    })
  );
  assertZeroCjk('DesignSystemPreviewModal (subscription fallback)', dsPreviewHtml);
  assert.match(dsPreviewHtml, /From subscription: Remote feed/);
  assert.match(dsPreviewHtml, /Music &amp; Audio/);

  // 6. GenUISurfaceCard in chat mode with extended priority tags & system title
  const genuiHtml = renderToStaticMarkup(
    React.createElement(
      KitLocaleProvider,
      { locale: 'en' },
      React.createElement(GenUISurfaceCard, {
        variant: 'chat',
        spec: {
          id: 'g-1',
          kind: 'multi-choice',
          title: '核心功能',
          options: [
            { id: 'o1', label: 'Live Map', tag: '必备' },
            { id: 'o2', label: 'SLA Alerts', tag: '高优' },
            { id: 'o3', label: 'Analytics', tag: '延后' },
            { id: 'o4', label: 'Webhooks', tag: '增强' },
          ],
        },
      })
    )
  );
  assertZeroCjk('GenUISurfaceCard (chat variant tags & title)', genuiHtml);
  assert.match(genuiHtml, /Product Features/);
  assert.match(genuiHtml, />Core</);
  assert.match(genuiHtml, />High Priority</);
  assert.match(genuiHtml, />Later</);
  assert.match(genuiHtml, />Advanced</);

  // 7. ProjectRightWorkspace Stage 1 & Stage 3 with hydrating summary (empty designMd & sketchSceneJson)
  const hydratingProj: ProjectRecord = {
    ...project,
    listSummaryOnly: true,
    sketchSceneJson: '',
  };
  for (const st of ['idea', 'prototype'] as const) {
    const wsHtml = renderEn(
      React.createElement(ProjectRightWorkspace, {
        project: { ...hydratingProj, activeStage: st },
        stage: st,
        workflow: evaluateStageWorkflow({ ...hydratingProj, activeStage: st }),
        chatCollapsed: false,
        catalog,
        designMd: '',
        tokensCss: '',
        saving: false,
        agentBusy: false,
        isLiveModel: true,
        openCritiqueCount: 0,
        onOpenModelSettings: noop,
        onExpandChat: noop,
        onChangeStage: noop,
        onSelectTension: noop,
        shufflingTensionId: null,
        onUpdateTension: noop,
        onShuffleTension: noop,
        onSelectDesignSystem: noop,
        onPreviewDesignSystem: noop,
        onEditDesignSystem: noop,
        onDuplicateDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onOpenExtractUrlDesignSystem: noop,
        onOpenImportDesignSystem: noop,
        onSelectWireframeTemplate: noop,
        onChangeWireframeConfig: noop,
        onGenerateIdeaSpec: noop,
        onUpdateIdeaScope: noop,
        onUpdateIdeaScopeOption: noop,
        onAddIdeaScopeOption: noop,
        onDeleteIdeaScopeOption: noop,
        onRefineIdeaScope: noop,
        onSyncSketchFromIdea: noop,
        onSyncPrototypeFromIdea: noop,
        onReverseSyncFromPrototype: noop,
        onDismissReverseDrift: noop,
        onSaveSketch: asyncNoop,
        onGenerateWireframe: noop,
        onTidySketchFreedraw: noop,
        onSyncPrototypeFromSketch: noop,
        onUpdateBrief: noop,
        onSelectScreenFile: noop,
        onCreateScreenFile: noop,
        onRenameScreenFile: noop,
        onDeleteScreenFile: noop,
        onReorderScreens: noop,
        onDuplicateScreenFile: noop,
        onSetEntryScreen: noop,
        onChangePrototypeArchitecture: noop,
        onSplitSingleToMultiPage: noop,
        onMergeMultiToSinglePage: noop,
        onCollapseToSinglePage: noop,
        onGenerateMissingStates: noop,
        onConvertBrokenLinksToInPage: noop,
        onSaveTweaks: noop,
        onSaveCode: noop,
        onCommitManualEdit: noop,
        onFixRuntimeError: noop,
        onAddComment: noop,
        onResolveComment: noop,
        onDeleteComment: noop,
        onDigestComments: noop,
        onQuoteToChat: noop,
        onOpenCritique: noop,
        onOpenShare: noop,
        onOpenVersionHistory: noop,
        onSubmitDrawAnnotation: noop,
        canWriteProject: true,
        canWriteDesignSystem: true,
        canCreateComment: true,
        canManageComments: true,
        canShareProject: true,
        canManageVault: true,
      })
    );
    assertZeroCjk(`ProjectRightWorkspace (${st}, hydrating summary)`, wsHtml);
  }
});

test('Edge middleware, readJsonBodyWithLimit, authz helpers & Agent tool schemas enforce English parity when locale="en"', async () => {
  // 1. Simulate unloaded exact catalog (Edge Runtime browser export condition) and verify middleware CSRF response is English
  registerEnglishExactCatalog({});
  try {
    const csrfReq = new NextRequest('http://localhost:3000/api/projects', {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        origin: 'https://evil.example.com',
        'x-hidesign-locale': 'en',
      },
    });
    const csrfRes = middleware(csrfReq);
    assert.equal(csrfRes.status, 403);
    const csrfJson = (await csrfRes.json()) as { error: string; code: string };
    assert.equal(csrfJson.code, 'CSRF_ORIGIN_MISMATCH');
    assert.equal(CJK_RE.test(csrfJson.error), false);
    assert.match(csrfJson.error, /Cross-origin request blocked/);
  } finally {
    registerEnglishExactCatalog(ZH_TO_EN_EXACT);
  }

  // 2. readJsonBodyWithLimit localizes invalidBodyError for English callers
  const badJsonReq = new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hidesign-locale': 'en',
    },
    body: '{not-valid-json',
  });
  const parsed = await readJsonBodyWithLimit(badJsonReq, {
    invalidBodyError: '请求格式不正确',
  });
  assert.equal(parsed.ok, false);
  if (!parsed.ok) {
    assert.equal(parsed.status, 400);
    const errJson = (await parsed.response.json()) as { error: string };
    assert.equal(errJson.error, 'Invalid request payload');
  }

  // 3. checkWorkspacePermission & checkRequestByokPermission localize 403 errors when request has English locale
  const viewerUser: AuthUser = {
    id: 'u-viewer',
    email: 'viewer@example.com',
    name: 'Viewer',
    workspaceId: 'ws-1',
    workspaceName: 'Studio',
    role: 'viewer',
    isWorkspaceOwner: false,
    permissions: ['project:read', 'comment:create'],
    isGuest: false,
    authSource: 'session',
  };
  const enReq = new Request('http://localhost:3000/api/agent/stream', {
    method: 'POST',
    headers: { 'x-hidesign-locale': 'en' },
  });
  const permDenied = checkWorkspacePermission(viewerUser, 'project:write', undefined, enReq);
  assert.ok(permDenied);
  const permJson = (await permDenied.json()) as { error: string };
  assert.equal(CJK_RE.test(permJson.error), false);

  const byokDenied = checkRequestByokPermission(
    viewerUser,
    { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-override' },
    enReq
  );
  assert.ok(byokDenied);
  const byokJson = (await byokDenied.json()) as { error: string };
  assert.equal(CJK_RE.test(byokJson.error), false);
  assert.match(byokJson.error, /Vault/);

  const authErrRes = handleAuthRouteError(
    new AuthActionError('邀请码无效或已被撤销', 400, 'INVALID_INVITE'),
    '加入空间失败',
    enReq
  );
  assert.equal(authErrRes.status, 400);
  const authErrJson = (await authErrRes.json()) as { error: string; code: string };
  assert.equal(authErrJson.code, 'INVALID_INVITE');
  assert.equal(CJK_RE.test(authErrJson.error), false);

  // 4. Sketch tool parameter schemas & streamCloudDesignAgent tool definitions emit English defaults/descriptions in locale="en"
  const genSketchEn = buildGenerateWireframeSketchParameters('en');
  assert.equal(genSketchEn.parse({ elements: [{ type: 'rectangle' }] }).label, 'Wireframe sketch');
  const patchSketchEn = buildPatchSketchElementsParameters('en');
  assert.equal(patchSketchEn.parse({}).label, 'Localized wireframe refinement');

  let capturedToolSchemasJson = '';
  const mockModel = new MockLanguageModelV1({
    doStream: async (opts) => {
      capturedToolSchemasJson = JSON.stringify(opts.mode);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: 'Wireframe updated.' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 10, completionTokens: 5 },
            },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });

  const proj = await createNewProject('English Schema Audit', 'Test tool schemas');

  // Verify ModelNotConfiguredError also localizes to English when locale="en"
  await assert.rejects(
    () =>
      streamCloudDesignAgent(
        proj,
        {
          projectId: proj.id,
          stage: 'sketch',
          prompt: 'Draw wireframe',
          locale: 'en',
        },
        () => {}
      ),
    (err: Error) => {
      assert.equal(CJK_RE.test(err.message), false, `ModelNotConfiguredError leaked CJK: ${err.message}`);
      return true;
    }
  );

  await streamCloudDesignAgent(
    proj,
    {
      projectId: proj.id,
      stage: 'sketch',
      prompt: 'Draw a dashboard wireframe',
      locale: 'en',
    },
    () => {},
    undefined,
    {
      provider: 'openai',
      modelId: 'gpt-4o',
      visionSupported: true,
      model: mockModel,
    }
  );
  assert.equal(
    /Short Chinese|Chinese description|Chinese DESIGN\.md|Chinese display title/i.test(
      capturedToolSchemasJson
    ),
    false,
    `English Agent run leaked Chinese schema instructions: ${capturedToolSchemasJson}`
  );
});

test('Headless Chrome verifies zero leaked CJK in live rendered English prototype sandbox, fallback states & offline bundle', async (t) => {
  const browser = findHeadlessBrowserBinary();
  if (!browser) {
    t.skip('No local Chrome/Chromium binary detected');
    return;
  }

  registerEnglishExactCatalog(ZH_TO_EN_EXACT);
  const proj = await createNewProject(
    'Nimbus Metrics',
    'Real-time API latency & error budget monitor.'
  );
  proj.files = {
    'index.html':
      '<!doctype html><html lang="en"><head><title>Overview</title></head><body><main><h1>Overview</h1><form><button type="submit">Apply Filter</button></form></main></body></html>',
    'alerts.html':
      '<!doctype html><html lang="en"><head><title>Alerts</title></head><body><main><h1>Alerts</h1></main></body></html>',
  };
  proj.productGraph.screens = [
    { id: 's1', code: '01', title: 'Overview', route: '/index', filePath: 'index.html', purpose: 'Main dashboard' },
    { id: 's2', code: '02', title: 'Alerts', route: '/alerts', filePath: 'alerts.html', purpose: 'Alert rules' },
  ];

  const bridgedHtml = injectHiDesignPreviewBridges(proj.files['index.html'], {
    editMode: false,
    commentMode: false,
    tokensCss: ':root { --accent: #181715; }',
    locale: 'en',
    parentOrigin: '*',
  });
  const bundleHtml = buildInteractiveMultiPageBundleHtml(proj, ':root {}', 'en');

  const server = http.createServer((req, res) => {
    if (req.url === '/bundle') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(bundleHtml);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(bridgedHtml);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const srvPort = (server.address() as net.AddressInfo).port;
  const cdpPort = await new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });

  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-chrome-i18n-test-'));
  const chromeArgs = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cdpPort}`,
    'about:blank',
  ];
  const chrome = spawn(browser.executablePath, chromeArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    let wsUrl = '';
    for (let i = 0; i < 40; i += 1) {
      try {
        const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
          r.json()
        )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        const page = list.find((p) => p.type === 'page');
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // wait for Chrome CDP
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(wsUrl, 'Failed to connect to Headless Chrome CDP');

    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    let seq = 0;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id && pending.has(msg.id)) {
        const handler = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) handler.reject(new Error(msg.error.message));
        else handler.resolve(msg.result);
      }
    });

    const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
      const id = ++seq;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    const evalInPage = async <T = unknown>(expression: string): Promise<T> => {
      const res = (await sendCdp('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })) as { result?: { value?: T } };
      return res.result?.value as T;
    };

    await sendCdp('Page.enable');
    await sendCdp('Runtime.enable');

    // 1. Verify sandboxed preview fallback states (empty, loading, error) render 100% English in live DOM
    await sendCdp('Page.navigate', { url: `http://127.0.0.1:${srvPort}/` });
    await new Promise((r) => setTimeout(r, 500));

    for (const mode of ['empty', 'loading', 'error'] as const) {
      await evalInPage(`window.postMessage({ type: 'HIDESIGN_SET_STATE', mode: '${mode}' }, '*')`);
      await new Promise((r) => setTimeout(r, 120));
      const domText = await evalInPage<string>(`document.body.innerText`);
      assert.equal(
        CJK_RE.test(domText),
        false,
        `Sandbox fallback mode "${mode}" leaked CJK in Headless Chrome: ${domText}`
      );
    }

    // 2. Verify offline multi-page interactive bundle chrome has 0 CJK in Headless Chrome
    await sendCdp('Page.navigate', { url: `http://127.0.0.1:${srvPort}/bundle` });
    await new Promise((r) => setTimeout(r, 500));
    const bundleReport = await evalInPage<{ text: string; attrs: string[] }>(`(() => {
      const attrs = [];
      for (const el of document.querySelectorAll('[title], [aria-label], [placeholder]')) {
        for (const k of ['title', 'aria-label', 'placeholder']) {
          const v = el.getAttribute(k);
          if (v) attrs.push(v);
        }
      }
      return { text: document.body.innerText, attrs };
    })()`);
    assert.equal(CJK_RE.test(bundleReport.text), false, bundleReport.text);
    for (const attr of bundleReport.attrs) {
      assert.equal(CJK_RE.test(attr), false, attr);
    }

    ws.close();
  } finally {
    try {
      chrome.kill('SIGKILL');
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test(
  'Real Headless Chrome Full-Stack Production E2E (RUN_CHROME_E2E=1): dynamic zh -> en lazy catalog switch, chat tooltip hygiene, Share pinned snapshots, /share/[slug] & /reset-password zero-CJK parity',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Chrome/Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const userProjectsPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const userProjectsMtimeBefore = fs.existsSync(userProjectsPath)
      ? fs.statSync(userProjectsPath).mtimeMs
      : null;

    const allocFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => resolve(p));
        });
        s.on('error', reject);
      });

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-i18n-prod-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-i18n-prod-e2e-chrome-'));
    const nextPort = await allocFreePort();
    const cdpPort = await allocFreePort();

    const nowIso = new Date().toISOString();
    const projId = 'proj-i18n-prod-e2e';
    const shareSlug = 'share-i18n-audit-e2e-998877';
    const htmlDoc =
      '<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Atlas Ops</title></head><body><main><h1>Atlas Ops Console</h1></main></body></html>';

    const seededProject: ProjectRecord = {
      id: projId,
      workspaceId: 'ws-demo',
      name: 'Atlas Ops Console',
      slug: 'atlas-ops-console',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      shareSlug,
      shareEnabled: true,
      shareConfig: {
        allowComments: true,
        pinnedVersionId: 'ver-proto-sys-1',
      },
      sketchSceneJson: JSON.stringify({
        elements: [
          {
            id: 'rect-1',
            type: 'rectangle',
            x: 80,
            y: 80,
            width: 320,
            height: 200,
            isDeleted: false,
          },
        ],
      }),
      selectedTemplateSlug: 'web-prototype',
      wireframeTemplateSlug: 'wireframe-greybox',
      wireframeDevice: 'desktop',
      wireframeLayout: 'single-screen',
      selectedDesignSystemSlug: 'linear.app',
      productGraph: {
        brief: 'Incident triage & SLO error budget console for platform SRE teams.',
        designSystemSlug: 'linear.app',
        tweaks: { themePolarity: 'auto', darkMode: false },
        screenArchitecture: 'single-spa',
        designTensions: [],
        genuiSurfaces: [],
        screens: [
          {
            id: 'scr-1',
            code: '01',
            title: 'Incident Overview',
            route: '/index',
            filePath: 'index.html',
            purpose: 'Primary SLO dashboard',
          },
        ],
      },
      files: {
        'index.html': htmlDoc,
      },
      versions: [
        {
          id: 'ver-proto-sys-1',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: '按草图生成可交互原型',
          content: htmlDoc,
          createdAt: nowIso,
        },
      ],
      comments: [],
      critiques: [],
      messages: [
        {
          id: 'msg-user-1',
          role: 'user',
          stage: 'prototype',
          displayContent: '按最新草图（84 元素）同步更新原型',
          content: '请严格对照包含 84 个元素的草图结构同步更新现有原型页面。',
          createdAt: nowIso,
        },
        {
          id: 'msg-asst-1',
          role: 'assistant',
          stage: 'prototype',
          content: 'Updated Incident Overview screen to match the latest wireframe.',
          toolSteps: [
            {
              id: 'ts-1',
              name: 'patch_sketch_elements',
              label: '局部精修线框（更新 6、新增 30，共 114 个元素）',
              status: 'done',
            },
          ],
          createdAt: nowIso,
        },
      ],
      updatedAt: nowIso,
    };

    await fsp.writeFile(
      path.join(tmpDataDir, 'projects.json'),
      JSON.stringify({ projects: [seededProject] }, null, 2)
    );

    const nextProc = spawn(
      process.execPath,
      ['server.mjs', '--prod', '--port', String(nextPort)],
      {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_AUTH_MODE: 'none',
        },
        stdio: 'ignore',
      }
    );

    let chromeProc: ReturnType<typeof spawn> | null = null;
    try {
      let ready = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Production server.mjs failed to become ready');

      chromeProc = spawn(
        browser.executablePath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,900',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          `--user-data-dir=${profileDir}`,
          `--remote-debugging-port=${cdpPort}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let wsUrl = '';
      for (let i = 0; i < 50; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((p) => p.type === 'page');
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(wsUrl, 'Failed to attach to Headless Chrome CDP');

      const ws = new WebSocket(wsUrl);
      await new Promise((res, rej) => {
        ws.addEventListener('open', res, { once: true });
        ws.addEventListener('error', rej, { once: true });
      });

      let seq = 0;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message: string };
        };
        if (msg.id && pending.has(msg.id)) {
          const h = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) h.reject(new Error(msg.error.message));
          else h.resolve(msg.result);
        }
      });

      const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
        const id = ++seq;
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });
      };

      const evalInPage = async <T = unknown>(expression: string): Promise<T> => {
        const res = (await sendCdp('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })) as { result?: { value?: T } };
        return res.result?.value as T;
      };

      const scanDomForLeakedCjk = () =>
        evalInPage<{ leaks: string[]; bodyText: string }>(`(() => {
          const CJK = /[\\u4e00-\\u9fff]/;
          const ALLOW = new Set(['中', '中文', '简体中文', '切换到中文']);
          const leaks = [];
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let n;
          while ((n = walker.nextNode())) {
            const p = n.parentElement;
            if (!p) continue;
            if (p.closest('style, script, noscript, iframe')) continue;
            const st = window.getComputedStyle(p);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            const t = (n.nodeValue || '').trim();
            if (t && CJK.test(t) && !ALLOW.has(t)) leaks.push('TEXT: ' + t);
          }
          for (const el of document.querySelectorAll('[title], [aria-label], [placeholder]')) {
            for (const attr of ['title', 'aria-label', 'placeholder']) {
              const v = (el.getAttribute(attr) || '').trim();
              if (
                v &&
                CJK.test(v) &&
                !ALLOW.has(v) &&
                !v.includes('中文 / English') &&
                !v.includes('切换为中文') &&
                !v.includes('Switch to Chinese')
              ) {
                leaks.push(attr.toUpperCase() + ': ' + v);
              }
            }
          }
          return { leaks, bodyText: document.body.innerText };
        })()`);

      await sendCdp('Page.enable');
      await sendCdp('Runtime.enable');

      // 1. Start in default Chinese ('zh') on Home, then dynamically switch to 'en' (lazy chunk load)
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      for (let i = 0; i < 40; i += 1) {
        const hasToggle = await evalInPage<boolean>(
          `Boolean(document.querySelector('[data-hidesign-locale-toggle], button'))`
        );
        if (hasToggle) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await new Promise((r) => setTimeout(r, 400));

      const clickedEn = await evalInPage<boolean>(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const enBtn = btns.find((b) => (b.textContent || '').trim() === 'EN' || (b.getAttribute('aria-label') || '').includes('English'));
        if (!enBtn) return false;
        enBtn.click();
        return true;
      })()`);
      assert.equal(clickedEn, true, 'Expected EN language toggle button on Home');

      // Wait for lazy EnglishExactCatalog chunk load & re-render
      for (let i = 0; i < 40; i += 1) {
        const lang = await evalInPage<string>(`document.documentElement.lang`);
        if (lang === 'en') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 350));

      const homeScan = await scanDomForLeakedCjk();
      assert.deepEqual(homeScan.leaks, [], `Home dynamic zh->en leaked CJK: ${homeScan.leaks.join(' | ')}`);

      // 2. Navigate to /p/${projId}, verify chat bubble tooltip hygiene, P1-A toolStep translation & Share pinned snapshot
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/p/${projId}` });
      for (let i = 0; i < 50; i += 1) {
        const loaded = await evalInPage<boolean>(
          `document.body.innerText.includes('Sync prototype from latest wireframe (84 elements)')`
        );
        if (loaded) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await new Promise((r) => setTimeout(r, 350));

      const wsScan = await scanDomForLeakedCjk();
      assert.deepEqual(wsScan.leaks, [], `Workspace /p/${projId} leaked CJK: ${wsScan.leaks.join(' | ')}`);

      // Open Share modal and verify pinned snapshot dropdown localizes system snapshot label
      const openedShare = await evalInPage<boolean>(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) => {
          const txt = (b.innerText || '').trim();
          return txt === 'Share & Export' || txt === 'Share';
        });
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedShare, true, 'Expected Share button in Stage 3 toolbar');
      await new Promise((r) => setTimeout(r, 350));

      const shareModalScan = await scanDomForLeakedCjk();
      assert.deepEqual(
        shareModalScan.leaks,
        [],
        `ShareHandoffModal leaked CJK: ${shareModalScan.leaks.join(' | ')}`
      );
      assert.match(shareModalScan.bodyText, /Build interactive prototype from sketch/);

      // 3. Public /share/[slug] & /reset-password pages in English mode
      for (const route of [`/share/${shareSlug}`, '/reset-password']) {
        await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}${route}` });
        await new Promise((r) => setTimeout(r, 600));
        const routeScan = await scanDomForLeakedCjk();
        assert.deepEqual(
          routeScan.leaks,
          [],
          `Route ${route} leaked CJK: ${routeScan.leaks.join(' | ')}`
        );
      }

      ws.close();
    } finally {
      try {
        chromeProc?.kill('SIGKILL');
      } catch {
        // ignore
      }
      try {
        nextProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);

      if (userProjectsMtimeBefore !== null) {
        assert.equal(
          fs.statSync(userProjectsPath).mtimeMs,
          userProjectsMtimeBefore,
          'Live .hidesign-data/projects.json must never be touched by tests'
        );
      }
    }
  }
);

test('Pipe-delimited error splits, Local CLI / Fake-IP / backup sub-clauses, custom-component JSX boundaries & API route request plumbing have zero CJK leaks', () => {
  registerEnglishExactCatalog(ZH_TO_EN_EXACT);

  // 1. Every pipe-delimited ('｜') key in ZH_TO_EN_EXACT and OpenDesignApp stream-error template MUST translate both halves cleanly when split on '｜'
  for (const key of Object.keys(ZH_TO_EN_EXACT)) {
    if (!key.includes('｜')) continue;
    for (const part of key.split('｜')) {
      const tr = translateUiText(part.trim(), 'en');
      assert.equal(
        CJK_RE.test(tr),
        false,
        `ZH_TO_EN_EXACT pipe-split segment leaked CJK: "${part}" -> "${tr}"`
      );
    }
  }

  const dynamicPipeErrors = [
    '重连流中断：Failed to fetch｜请刷新页面或点击重试。',
    '网络连接中断：ECONNRESET｜请检查服务或网络状态后点击重试。',
    '重连进行中的任务失败 (HTTP 502)｜请点击重试继续生成。',
    '当前服务端未启用本地 CLI｜请打开右上角「模型配置」切换至云端 API。',
    '本地 CLI 已被服务端禁用｜请在右上角「模型配置」中切换云端 API 或启用本地 CLI 环境变量。',
    '多租户鉴权模式下默认禁用宿主机本地 CLI｜请在右上角「模型配置」中切换云端 API 或启用本地 CLI 环境变量。',
  ];
  for (const fullErr of dynamicPipeErrors) {
    assert.equal(CJK_RE.test(translateUiText(fullErr, 'en')), false, fullErr);
    for (const part of fullErr.split('｜')) {
      const tr = translateUiText(part.trim(), 'en');
      assert.equal(CJK_RE.test(tr), false, `Split error part leaked CJK: "${part}" -> "${tr}"`);
    }
  }

  // 2. Local CLI & provider fallback sub-phrase translations in formatModelErrorForUser
  const modelErrorCases = [
    formatModelErrorForUser(new Error('ENOENT: claude not found'), 'local-claude', 'default'),
    formatModelErrorForUser(new Error('not logged in'), 'local-claude', 'default'),
    formatModelErrorForUser(new Error('ETIMEDOUT'), 'local-codex', 'default'),
    formatModelErrorForUser(new Error('mcp failed'), 'local-claude', 'default'),
    formatModelErrorForUser(new Error(''), 'local-codex', 'default'),
    formatModelErrorForUser(new Error('401 Unauthorized'), undefined, 'gpt-4o'),
    formatModelErrorForUser(
      new Error(
        '自定义 Base URL 域名解析到了保留/透明代理 Fake-IP 地址段 (198.18.0.0/15)，已拦截（SSRF 防护）'
      ),
      'openai',
      'gpt-4o'
    ),
  ];
  for (const diag of modelErrorCases) {
    const enErr = translateUiText(diag.error, 'en');
    const enHint = translateUiText(diag.hint, 'en');
    assert.equal(CJK_RE.test(enErr), false, `Model error leaked CJK: "${diag.error}" -> "${enErr}"`);
    assert.equal(CJK_RE.test(enHint), false, `Model hint leaked CJK: "${diag.hint}" -> "${enHint}"`);
  }

  // 3. Auto-backup targets, Version Studio preview headers & collaborator/workspace sub-phrases
  assert.equal(
    translateUiText('AI 覆盖前自动备份（草图 · 并发改动）', 'en'),
    'Auto-backup before AI overwrite (Sketch · concurrent edit)'
  );
  assert.equal(
    translateUiText('并发编辑自动备份（草图）', 'en'),
    'Concurrent edit backup (Sketch)'
  );
  assert.equal(
    translateUiText('历史预览 · 按草图生成可交互原型', 'en'),
    'Snapshot Preview · Build interactive prototype from sketch'
  );
  assert.equal(
    translateUiText('历史预览 · Custom User Label', 'en'),
    'Snapshot Preview · Custom User Label'
  );
  assert.equal(
    translateUiText('创建者：本地工作室（空间所有者）', 'en'),
    'Author: Local User (Workspace Owner)'
  );
  assert.equal(translateUiText('本地工作室 (我) (3)', 'en'), 'Local User (You) (3)');
  assert.equal(
    translateUiText('切换空间：本地工作室 的空间', 'en'),
    "Switch Workspace: Local User's Workspace"
  );
  assert.equal(
    formatSystemWorkspaceDisplayName('HiDesign 本地空间', 'en'),
    'HiDesign Local Studio'
  );
  assert.equal(formatSystemWorkspaceDisplayName('默认空间', 'en'), 'Default Workspace');
  assert.equal(formatSystemWorkspaceDisplayName('砚山设计组', 'en'), '砚山设计组');
  assert.equal(formatCollaboratorDisplayName('已解锁工作区', 'en'), 'Local User');
  assert.equal(formatCollaboratorDisplayName('林溪', 'en'), '林溪');

  // 4. AST check: every API route calling checkWorkspacePermission / checkRequestByokPermission / handleAuthRouteError MUST pass `request`
  function walkRouteFiles(dir: string, out: string[] = []): string[] {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkRouteFiles(full, out);
      else if (ent.name === 'route.ts') out.push(full);
    }
    return out;
  }
  const missingReqCalls: string[] = [];
  for (const rf of walkRouteFiles('apps/web/app/api')) {
    const src = fs.readFileSync(rf, 'utf8');
    const sf = ts.createSourceFile(rf, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const fn = node.expression.text;
        if (
          fn === 'checkWorkspacePermission' ||
          fn === 'checkRequestByokPermission' ||
          fn === 'handleAuthRouteError'
        ) {
          const lastArg = node.arguments[node.arguments.length - 1]?.getText(sf).trim();
          if (lastArg !== 'request') {
            const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            missingReqCalls.push(`${rf}:${ln} ${node.getText(sf)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.deepEqual(missingReqCalls, []);

  // 5. AST check: custom React component wrappers that do NOT run localizeNode internally (e.g. PreviewDrawOverlay, FloatingStagePopover) must NEVER receive unlocalized JSX CJK children
  function walkTsxFiles(dir: string, out: string[] = []): string[] {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.next' || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkTsxFiles(full, out);
      else if (ent.name.endsWith('.tsx')) out.push(full);
    }
    return out;
  }
  const unlocalizedWrapperCjk: string[] = [];
  for (const tf of [...walkTsxFiles('apps/web/app'), ...walkTsxFiles('apps/web/src')]) {
    const src = fs.readFileSync(tf, 'utf8');
    const sf = ts.createSourceFile(tf, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isJsxText(node) && CJK_RE.test(node.text)) {
        let cur: ts.Node | undefined = node.parent;
        while (cur) {
          if (ts.isCallExpression(cur)) {
            const fn = cur.expression.getText(sf);
            if (/\b(localizeNode|localizeUiNode|t|tx|translateUiText)$/.test(fn)) break;
          }
          if (ts.isConditionalExpression(cur) && /\b(isEn|locale)\b/.test(cur.condition.getText(sf))) {
            break;
          }
          if (ts.isJsxElement(cur)) {
            const tag = cur.openingElement.tagName.getText(sf);
            if (
              /^[A-Z]/.test(tag) &&
              tag !== 'React.Fragment' &&
              tag !== 'Fragment' &&
              tag !== 'Link' &&
              tag !== 'StudioSelect' &&
              tag !== 'RawText'
            ) {
              const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              unlocalizedWrapperCjk.push(`${tf}:${ln} <${tag}> -> "${node.text.trim()}"`);
              break;
            }
          }
          cur = cur.parent;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.deepEqual(unlocalizedWrapperCjk, []);
});

test('SSR English mode covers live streamingHtmlPreview badge inside PreviewDrawOverlay, mid-stream toolSteps, pipe-split chat error cards & system workspace/collaborator chrome', async () => {
  registerEnglishExactCatalog(ZH_TO_EN_EXACT);
  const noop = () => {};
  const asyncNoop = async () => {};
  const renderEn = (el: React.ReactElement) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, el));

  const baseProject = await createNewProject('Stream & Error Audit', 'Test live streaming & errors');
  const nowIso = '2026-12-27T00:00:00.000Z';
  const project: ProjectRecord = {
    ...baseProject,
    activeStage: 'prototype',
    files: {
      'index.html': '<!doctype html><html><body><main><h1>Overview</h1></main></body></html>',
    },
    messages: [
      {
        id: 'err-no-model',
        role: 'assistant',
        stage: 'prototype',
        content: '',
        error:
          '尚未配置模型｜请点击右上角「模型配置」填写云端 API Key，或启用本机已登录的 Codex / Claude Code CLI。未配置期间仍可手绘草图、新建空白页、编辑源码与直改样式。',
        errorCode: 'MODEL_NOT_CONFIGURED',
        retryPrompt: 'Build overview',
        createdAt: nowIso,
      },
      {
        id: 'err-cli-disabled',
        role: 'assistant',
        stage: 'prototype',
        content: '',
        error:
          '本地 CLI 已被服务端禁用｜请在右上角「模型配置」中切换云端 API 或启用本地 CLI 环境变量。',
        errorCode: 'MODEL_NOT_CONFIGURED',
        retryPrompt: 'Build overview',
        createdAt: nowIso,
      },
      {
        id: 'err-net-drop',
        role: 'assistant',
        stage: 'prototype',
        content: '',
        error: '网络连接中断：Failed to fetch｜请检查服务或网络状态后点击重试。',
        errorCode: 'MODEL_ERROR',
        retryPrompt: 'Build overview',
        createdAt: nowIso,
      },
      {
        id: 'err-restart',
        role: 'assistant',
        stage: 'prototype',
        content: '',
        error: '服务重启导致本次生成中断｜你的原始提问已保留，点击「重试上一条」即可继续。',
        errorCode: 'MODEL_ERROR',
        retryPrompt: 'Build overview',
        createdAt: nowIso,
      },
    ],
  };

  // 1. ProjectRightWorkspace Stage 3 with active streamingHtmlPreview inside <PreviewDrawOverlay>
  const streamingWsHtml = renderEn(
    React.createElement(ProjectRightWorkspace, {
      project,
      stage: 'prototype',
      workflow: evaluateStageWorkflow(project),
      chatCollapsed: false,
      catalog: null,
      designMd: '# Spec',
      tokensCss: ':root {}',
      saving: false,
      agentBusy: true,
      isLiveModel: true,
      openCritiqueCount: 0,
      streamingHtmlPreview: {
        toolCallId: 'tc-live-1',
        filePath: 'index.html',
        html: '<main><h1>Streaming...</h1></main>',
      },
      onOpenModelSettings: noop,
      onExpandChat: noop,
      onChangeStage: noop,
      onSelectTension: noop,
      shufflingTensionId: null,
      onUpdateTension: noop,
      onShuffleTension: noop,
      onSelectDesignSystem: noop,
      onPreviewDesignSystem: noop,
      onEditDesignSystem: noop,
      onDuplicateDesignSystem: noop,
      onOpenCreateDesignSystem: noop,
      onOpenExtractUrlDesignSystem: noop,
      onOpenImportDesignSystem: noop,
      onSelectWireframeTemplate: noop,
      onChangeWireframeConfig: noop,
      onGenerateIdeaSpec: noop,
      onUpdateIdeaScope: noop,
      onUpdateIdeaScopeOption: noop,
      onAddIdeaScopeOption: noop,
      onDeleteIdeaScopeOption: noop,
      onRefineIdeaScope: noop,
      onSyncSketchFromIdea: noop,
      onSyncPrototypeFromIdea: noop,
      onReverseSyncFromPrototype: noop,
      onDismissReverseDrift: noop,
      onSaveSketch: asyncNoop,
      onGenerateWireframe: noop,
      onTidySketchFreedraw: noop,
      onSyncPrototypeFromSketch: noop,
      onUpdateBrief: noop,
      onSelectScreenFile: noop,
      onCreateScreenFile: noop,
      onRenameScreenFile: noop,
      onDeleteScreenFile: noop,
      onReorderScreens: noop,
      onDuplicateScreenFile: noop,
      onSetEntryScreen: noop,
      onChangePrototypeArchitecture: noop,
      onSplitSingleToMultiPage: noop,
      onMergeMultiToSinglePage: noop,
      onCollapseToSinglePage: noop,
      onGenerateMissingStates: noop,
      onConvertBrokenLinksToInPage: noop,
      onSaveTweaks: noop,
      onSaveCode: noop,
      onCommitManualEdit: noop,
      onFixRuntimeError: noop,
      onAddComment: noop,
      onResolveComment: noop,
      onDeleteComment: noop,
      onDigestComments: noop,
      onQuoteToChat: noop,
      onOpenCritique: noop,
      onOpenShare: noop,
      onOpenVersionHistory: noop,
      onSubmitDrawAnnotation: noop,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canCreateComment: true,
      canManageComments: true,
      canShareProject: true,
      canManageVault: true,
    })
  );
  assertZeroCjk('ProjectRightWorkspace (live streamingHtmlPreview badge)', streamingWsHtml);
  assert.match(streamingWsHtml, /Live streaming preview/);
  assert.match(streamingWsHtml, /Interactive scripts activate on completion/);

  // 2. ProjectChatPane with pipe-split errors & mid-stream zh->en live streaming toolSteps
  const chatHtml = renderEn(
    React.createElement(ProjectChatPane, {
      project,
      stage: 'prototype',
      workflow: evaluateStageWorkflow(project),
      activeFilePath: 'index.html',
      catalog: null,
      byok: { provider: 'local-claude', model: 'default', apiKey: '' },
      vaultProvider: 'local-claude',
      streaming: {
        active: true,
        thinking: 'Inspecting wireframe structure...',
        text: 'Generating responsive layout...',
        toolSteps: [
          {
            id: 'live-ts-1',
            name: 'patch_sketch_elements',
            label: '局部精修线框（更新 4、新增 8，共 42 个元素）',
            status: 'done',
            durationMs: 95,
          },
          {
            id: 'live-ts-2',
            name: 'write_html',
            label: '正在编写页面源码...',
            status: 'running',
          },
        ],
      },
      queuedItems: [],
      quotedContext: null,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageVault: true,
      onClearQuote: noop,
      onSetQuote: noop,
      onCollapse: noop,
      onSwitchStage: noop,
      onExecuteStageProposal: noop,
      onSelectDesignSystem: noop,
      onOpenDesignSystemPreview: noop,
      onOpenCreateDesignSystem: noop,
      onRespondGenUI: noop,
      onSendMessage: asyncNoop,
      onEnqueueMessage: noop,
      onRemoveQueuedItem: noop,
      onStopStreaming: noop,
      onSelectSavedModel: noop,
      onOpenModelSettings: noop,
      onRetryPrompt: noop,
    })
  );
  assertZeroCjk('ProjectChatPane (pipe-split errors & mid-stream zh->en toolSteps)', chatHtml);
  assert.match(chatHtml, /No AI model configured/);
  assert.match(chatHtml, /Local CLI is disabled on this server/);
  assert.match(chatHtml, /Connection interrupted: Failed to fetch/);
  assert.match(chatHtml, /Authoring HTML screen\.\.\./);
  assert.match(chatHtml, /Refined wireframe \(4 updated, \+8 added, 42 total\)/);

  // 3. WorkspaceChrome & AccountWorkspacePanel with system default user & workspace names
  const systemUser: AuthUser = {
    id: 'u-sys',
    email: 'viewer@example.com',
    name: '本地工作室',
    workspaceId: 'ws-sys',
    workspaceName: 'HiDesign 本地空间',
    role: 'viewer',
    isWorkspaceOwner: false,
    permissions: ['project:read', 'comment:create'],
    authSource: 'session',
  };
  const chromeHtml = renderEn(
    React.createElement(WorkspaceChrome, {
      activeView: 'project',
      activeProjectId: project.id,
      openProjectIds: [project.id],
      projects: [project],
      railOpen: true,
      isLiveModel: true,
      modelLabel: '本地 Claude Code',
      authMode: 'accounts',
      authRequired: true,
      user: systemUser,
      canWriteProject: false,
      onToggleRail: noop,
      onGoHome: noop,
      onSelectProjectTab: noop,
      onCloseProjectTab: noop,
      onOpenNewProject: noop,
      onOpenCommandPalette: noop,
      onOpenModelSettings: noop,
      onOpenAuth: noop,
      onNavigateNotification: noop,
    })
  );
  assertZeroCjk('WorkspaceChrome (system workspace & collaborator names)', chromeHtml);
  assert.match(chromeHtml, /HiDesign Local Studio · Local User/);

  const acctHtml = renderEn(
    React.createElement(AccountWorkspacePanel, {
      open: true,
      user: systemUser,
      workspaces: [
        {
          id: 'ws-sys',
          name: 'HiDesign 本地空间',
          slug: 'local',
          role: 'viewer',
          isOwner: false,
          isCurrent: true,
          memberCount: 2,
          projectCount: 3,
          createdAt: nowIso,
        },
        {
          id: 'ws-personal',
          name: 'Alex 的空间',
          slug: 'alex-space',
          role: 'owner',
          isOwner: true,
          isCurrent: false,
          memberCount: 1,
          projectCount: 1,
          createdAt: nowIso,
        },
      ],
      onWorkspaceSync: noop,
      onProfileUpdated: noop,
      onLogout: asyncNoop,
      onAccountDeleted: asyncNoop,
    })
  );
  assertZeroCjk('AccountWorkspacePanel (system workspace names)', acctHtml);
  assert.match(acctHtml, /Alex&#x27;s Workspace/);
});

test('English URL extraction, custom design system creation, account registration, API route error localization & lazy catalog offline recovery work end-to-end', async () => {
  registerEnglishExactCatalog(ZH_TO_EN_EXACT);

  // 1. Website URL signal extraction in locale="en" emits 100% English draft name, tags, description & DESIGN.md
  const extracted = analyzeWebsiteDesignSignals({
    finalUrl: 'https://linear.app',
    html: '<!doctype html><html><head><title>Linear — Plan and build products</title></head><body style="background:#08090a;color:#f7f8f8"></body></html>',
    stylesheets: [':root { --accent: #5e6ad2; --radius: 8px; }'],
    locale: 'en',
  });
  assert.equal(CJK_RE.test(extracted.draft.name), false, extracted.draft.name);
  assert.match(extracted.draft.name, /Style$/);
  assert.equal(CJK_RE.test(extracted.draft.description), false, extracted.draft.description);
  assert.equal(CJK_RE.test(extracted.draft.designMd), false, extracted.draft.designMd);
  assert.match(extracted.draft.designMd, /URL-Extracted Visual Design System/);
  for (const tag of extracted.draft.tags) {
    assert.equal(CJK_RE.test(tag), false, tag);
  }

  // 2. Custom Design System creation & cloning in locale="en" emit 100% English fallback DESIGN.md & specimen HTML
  const createdEn = await createCustomDesignSystem(
    {
      name: 'Nordic Slate',
      accentColor: '#1d4ed8',
      bgColor: '#ffffff',
      styleMood: 'minimal',
      skipLlmEnrichment: true,
      locale: 'en',
    },
    'ws-i18n-en-ds'
  );
  assert.equal(CJK_RE.test(createdEn.category), false, createdEn.category);
  assert.equal(CJK_RE.test(createdEn.description), false, createdEn.description);

  const fallbackMdEn = buildFallbackDesignMd({
    name: createdEn.name,
    category: createdEn.category,
    mood: 'minimal',
    description: createdEn.description,
    bg: '#ffffff',
    surface: '#fafafa',
    fg: '#181715',
    muted: '#68665f',
    accent: '#1d4ed8',
    accentOn: '#ffffff',
    border: 'rgba(0,0,0,0.08)',
    radius: 8,
    fontDisplay: 'Inter, sans-serif',
    fontBody: 'Inter, sans-serif',
    locale: 'en',
  });
  assert.equal(CJK_RE.test(fallbackMdEn), false, fallbackMdEn);
  assert.match(fallbackMdEn, /Custom Visual Design System/);

  const specimenHtmlEn = buildCustomSpecimenHtml({
    name: createdEn.name,
    category: createdEn.category,
    description: createdEn.description,
    tokensCss: ':root { --bg: #ffffff; --fg: #181715; --accent: #1d4ed8; }',
    locale: 'en',
  });
  assert.equal(
    CJK_RE.test(specimenHtmlEn.replace(/<script[\s\S]*?<\/script>/gi, '')),
    false,
    'English specimen HTML body leaked CJK'
  );

  // 3. registerUser with preferredLocale="en" creates an English personal workspace ("Alex's Workspace")
  const accountsEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HIDESIGN_DATA_DIR: ISOLATED_TEST_DATA_DIR,
    HIDESIGN_AUTH_MODE: 'accounts',
    HIDESIGN_ALLOW_SIGNUP: 'true',
  };
  const reg = await registerUser(
    {
      name: 'Alex',
      email: `alex-${Date.now()}@example.com`,
      password: 'Password123!',
      preferredLocale: 'en',
    },
    accountsEnv
  );
  assert.equal(reg.user.workspaceName, "Alex's Workspace");

  // 4. API routes localize validation & auth errors when x-hidesign-locale: en is present
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const prevAllowSignup = process.env.HIDESIGN_ALLOW_SIGNUP;
  try {
    process.env.HIDESIGN_AUTH_MODE = 'accounts';
    process.env.HIDESIGN_ALLOW_SIGNUP = 'false';

    const badLoginRes = await loginRoutePost(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hidesign-locale': 'en',
        },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword' }),
      })
    );
    assert.equal(badLoginRes.status, 401);
    const badLoginJson = (await badLoginRes.json()) as { error: string };
    assert.equal(CJK_RE.test(badLoginJson.error), false, badLoginJson.error);

    const closedSignupRes = await registerRoutePost(
      new Request('http://localhost:3000/api/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hidesign-locale': 'en',
        },
        body: JSON.stringify({
          name: 'Blocked User',
          email: `blocked-${Date.now()}@example.com`,
          password: 'Password123!',
        }),
      })
    );
    assert.equal(closedSignupRes.status, 403);
    const closedSignupJson = (await closedSignupRes.json()) as { error: string };
    assert.equal(CJK_RE.test(closedSignupJson.error), false, closedSignupJson.error);

    process.env.HIDESIGN_AUTH_MODE = 'none';
    const emptyExtractRes = await extractUrlRoutePost(
      new Request('http://localhost:3000/api/assets/extract-url', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hidesign-locale': 'en',
        },
        body: JSON.stringify({ url: '' }),
      })
    );
    assert.equal(emptyExtractRes.status, 400);
    const emptyExtractJson = (await emptyExtractRes.json()) as { error: string };
    assert.equal(CJK_RE.test(emptyExtractJson.error), false, emptyExtractJson.error);

    const emptyAssetNameRes = await assetsRoutePost(
      new Request('http://localhost:3000/api/assets', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hidesign-locale': 'en',
        },
        body: JSON.stringify({ name: '' }),
      })
    );
    assert.equal(emptyAssetNameRes.status, 400);
    const emptyAssetNameJson = (await emptyAssetNameRes.json()) as { error: string };
    assert.equal(CJK_RE.test(emptyAssetNameJson.error), false, emptyAssetNameJson.error);
  } finally {
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    if (prevAllowSignup === undefined) delete process.env.HIDESIGN_ALLOW_SIGNUP;
    else process.env.HIDESIGN_ALLOW_SIGNUP = prevAllowSignup;
  }

  // 5. Lazy EnglishExactCatalog offline failure & subsequent retry recovery
  registerEnglishExactCatalog({});
  assert.equal(isEnglishExactCatalogLoaded(), false);
  let offlineNow = true;
  setEnglishExactCatalogImporterForTests(async () => {
    if (offlineNow) {
      throw new Error('ChunkLoadError: Loading chunk i18nCatalog failed (offline)');
    }
    return { ZH_TO_EN_EXACT };
  });
  try {
    await assert.rejects(() => ensureEnglishExactCatalogLoaded(), /ChunkLoadError/);
    assert.equal(isEnglishExactCatalogLoaded(), false);
    // Regex translations still function while exact catalog chunk is offline
    assert.equal(translateUiText('3 页', 'en'), '3 screens');

    // Connectivity resumes -> retry succeeds and exact dictionary becomes active
    offlineNow = false;
    await ensureEnglishExactCatalogLoaded();
    assert.equal(isEnglishExactCatalogLoaded(), true);
    assert.equal(translateUiText('模型配置', 'en'), 'Model Settings');
  } finally {
    setEnglishExactCatalogImporterForTests(null);
    registerEnglishExactCatalog(ZH_TO_EN_EXACT);
  }
});

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): offline first-time EN chunk failure -> online recovery & HIDESIGN_AUTH_MODE=accounts viewer 403 RBAC zero-CJK flows',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Chrome/Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const allocFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => resolve(p));
        });
        s.on('error', reject);
      });

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-i18n-accounts-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-i18n-accounts-e2e-chrome-'));
    const nextPort = await allocFreePort();
    const cdpPort = await allocFreePort();

    const nextProc = spawn(
      process.execPath,
      ['server.mjs', '--prod', '--port', String(nextPort)],
      {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_AUTH_MODE: 'accounts',
          HIDESIGN_ALLOW_SIGNUP: 'true',
          HIDESIGN_ENCRYPTION_KEY: 'test-only-strong-encryption-key-for-e2e-32chars!!',
        },
        stdio: 'ignore',
      }
    );

    let chromeProc: ReturnType<typeof spawn> | null = null;
    try {
      let ready = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Accounts-mode production server.mjs failed to become ready');

      chromeProc = spawn(
        browser.executablePath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,900',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          `--user-data-dir=${profileDir}`,
          `--remote-debugging-port=${cdpPort}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let wsUrl = '';
      for (let i = 0; i < 50; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((p) => p.type === 'page');
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(wsUrl, 'Failed to attach to Headless Chrome CDP');

      const ws = new WebSocket(wsUrl);
      await new Promise((res, rej) => {
        ws.addEventListener('open', res, { once: true });
        ws.addEventListener('error', rej, { once: true });
      });

      let seq = 0;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message: string };
        };
        if (msg.id && pending.has(msg.id)) {
          const h = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) h.reject(new Error(msg.error.message));
          else h.resolve(msg.result);
        }
      });

      const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
        const id = ++seq;
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });
      };

      const evalInPage = async <T = unknown>(expression: string): Promise<T> => {
        const res = (await sendCdp('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })) as { result?: { value?: T } };
        return res.result?.value as T;
      };

      const scanDomForLeakedCjk = () =>
        evalInPage<{ leaks: string[]; bodyText: string }>(`(() => {
          const CJK = /[\\u4e00-\\u9fff]/;
          const ALLOW = new Set(['中', '中文', '简体中文', '切换到中文']);
          const leaks = [];
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let n;
          while ((n = walker.nextNode())) {
            const p = n.parentElement;
            if (!p) continue;
            if (p.closest('style, script, noscript, iframe')) continue;
            const st = window.getComputedStyle(p);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            const t = (n.nodeValue || '').trim();
            if (t && CJK.test(t) && !ALLOW.has(t)) leaks.push('TEXT: ' + t);
          }
          for (const el of document.querySelectorAll('[title], [aria-label], [placeholder]')) {
            for (const attr of ['title', 'aria-label', 'placeholder']) {
              const v = (el.getAttribute(attr) || '').trim();
              if (
                v &&
                CJK.test(v) &&
                !ALLOW.has(v) &&
                !v.includes('中文 / English') &&
                !v.includes('切换为中文') &&
                !v.includes('Switch to Chinese')
              ) {
                leaks.push(attr.toUpperCase() + ': ' + v);
              }
            }
          }
          return { leaks, bodyText: document.body.innerText };
        })()`);

      await sendCdp('Page.enable');
      await sendCdp('Runtime.enable');
      await sendCdp('Network.enable');

      // 1. Load accounts-mode gate in default 'zh', then go OFFLINE before clicking 'EN' for the first time
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      for (let i = 0; i < 40; i += 1) {
        const hasBtn = await evalInPage<boolean>(`document.querySelectorAll('button').length > 0`);
        if (hasBtn) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await new Promise((r) => setTimeout(r, 400));

      await sendCdp('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });

      const clickedEnOffline = await evalInPage<boolean>(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const enBtn = btns.find((b) => (b.textContent || '').trim() === 'EN' || (b.getAttribute('aria-label') || '').includes('English'));
        if (!enBtn) return false;
        enBtn.click();
        return true;
      })()`);
      assert.equal(clickedEnOffline, true, 'Expected EN toggle button while offline');
      await new Promise((r) => setTimeout(r, 350));

      const storedOfflineLocale = await evalInPage<string | null>(
        `localStorage.getItem('hidesign_locale')`
      );
      assert.equal(storedOfflineLocale, 'en', 'Offline EN switch must preserve hidesign_locale=en');

      // Restore connectivity and fire browser online event -> lazy EnglishExactCatalog must auto-recover!
      await sendCdp('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      await evalInPage(`window.dispatchEvent(new Event('online'))`);

      for (let i = 0; i < 40; i += 1) {
        const scan = await scanDomForLeakedCjk();
        if (scan.leaks.length === 0) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const recoveredAuthScan = await scanDomForLeakedCjk();
      assert.deepEqual(
        recoveredAuthScan.leaks,
        [],
        `Offline -> online EN recovery leaked CJK on Auth gate: ${recoveredAuthScan.leaks.join(' | ')}`
      );

      // 2. Register Owner + Viewer accounts and exercise viewer 403 RBAC API payloads in English mode
      const ownerRes = await fetch(`http://127.0.0.1:${nextPort}/api/auth/register`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hidesign-locale': 'en',
        },
        body: JSON.stringify({
          name: 'OwnerUser',
          email: 'owner@example.com',
          password: 'Password123!',
          preferredLocale: 'en',
        }),
      });
      assert.equal(ownerRes.status, 201);
      const ownerCookie = (ownerRes.headers.get('set-cookie') || '').split(';')[0];
      const ownerJson = (await ownerRes.json()) as { user: AuthUser };
      assert.equal(ownerJson.user.workspaceName, "OwnerUser's Workspace");

      // Create viewer invite code in OwnerUser's Workspace
      const inviteRes = await fetch(
        `http://127.0.0.1:${nextPort}/api/workspaces/${ownerJson.user.workspaceId}/invites`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: ownerCookie,
            'x-hidesign-locale': 'en',
          },
          body: JSON.stringify({ role: 'viewer', maxUses: 5 }),
        }
      );
      assert.equal(inviteRes.status, 201);
      const inviteJson = (await inviteRes.json()) as { invite: { code: string } };

      // Register Viewer directly via invite code inside browser session
      const viewerRegistered = await evalInPage<{ status: number; wsName: string }>(`(async () => {
        const r = await fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'ViewerUser',
            email: 'viewer@example.com',
            password: 'Password123!',
            inviteCode: ${JSON.stringify(inviteJson.invite.code)},
            preferredLocale: 'en',
          }),
        });
        const j = await r.json();
        return { status: r.status, wsName: j.user?.workspaceName || '' };
      })()`);
      assert.equal(viewerRegistered.status, 201);
      assert.equal(viewerRegistered.wsName, "OwnerUser's Workspace");

      // Verify viewer 403 error payloads across project creation, BYOK override, invite management & invalid invite join are 100% English
      const viewerErrors = await evalInPage<string[]>(`(async () => {
        const endpoints = [
          ['/api/projects', 'POST', { name: 'Forbidden Project' }],
          ['/api/assets', 'POST', { name: 'Forbidden DS', byok: { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-123' } }],
          ['/api/workspaces/${ownerJson.user.workspaceId}/invites', 'POST', { role: 'editor' }],
          ['/api/workspaces/join', 'POST', { inviteCode: 'WS-INVALID999' }],
        ];
        const errs = [];
        for (const [url, method, body] of endpoints) {
          const r = await fetch(url, {
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          const j = await r.json();
          errs.push(String(j.error || ''));
        }
        return errs;
      })()`);
      for (const errText of viewerErrors) {
        assert.ok(errText.length > 0, 'Expected non-empty error string');
        assert.equal(
          CJK_RE.test(errText),
          false,
          `Accounts viewer 403/400 API response leaked CJK: ${errText}`
        );
      }

      // Reload authenticated Viewer Home + open Account & Workspaces panel -> verify 0 leaked CJK
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      await new Promise((r) => setTimeout(r, 700));
      const viewerHomeScan = await scanDomForLeakedCjk();
      assert.deepEqual(
        viewerHomeScan.leaks,
        [],
        `Authenticated Viewer Home leaked CJK: ${viewerHomeScan.leaks.join(' | ')}`
      );

      const openedAcct = await evalInPage<boolean>(`(() => {
        const btn = document.querySelector('[data-hidesign-account-trigger="true"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedAcct, true, 'Expected Account & Workspaces trigger in chrome');
      await new Promise((r) => setTimeout(r, 450));

      const acctPanelScan = await scanDomForLeakedCjk();
      assert.deepEqual(
        acctPanelScan.leaks,
        [],
        `AccountWorkspacePanel (Viewer) leaked CJK: ${acctPanelScan.leaks.join(' | ')}`
      );

      ws.close();
    } finally {
      try {
        chromeProc?.kill('SIGKILL');
      } catch {
        // ignore
      }
      try {
        nextProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);

import { z } from 'zod';
import {
  createWorkspaceResource,
  getCasBlobBuffer,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  ResourceActionError,
  updateWorkspaceResource,
  upsertWorkspaceBrandKit,
  type ResourceActorContext,
} from '@hidesign/db';
import {
  buildIconPackSymbolUri,
  computeProjectResourceClosure,
  dehydrateBrandAssetDataUrlsForPrompt,
  dehydrateSandboxRuntimeDomHtml,
  ensureEnglishExactCatalogLoaded,
  expandComponentResourceForCanvas,
  extractResourceLockCandidateUris,
  hasWorkspacePermission,
  isWorkspaceResourceKind,
  normalizeResourceLicenseType,
  resolveEntryScreenFilePath,
  resolveWorkspaceResourceByUri,
  suggestClosestResourceUris,
  summarizeResourceTechSpecs,
  tokenizeHtmlColorsAgainstTokensCss,
  translateUiText,
  WORKSPACE_RESOURCE_KINDS,
  WORKSPACE_ROLE_RANK,
  type ContextChipRef,
  type DesignSystemCatalogItem,
  type DesignSystemLinkedResources,
  type ProjectRecord,
  type ResourceLicenseType,
  type StageMode,
  type UiLocale,
  type VersionActorInfo,
  type WorkspaceBrandAssetRecord,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceKind,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';

export const CROSS_STAGE_RESOURCE_TOOLS = [
  'search_resources',
  'inspect_resource',
  'bind_project_resources',
  'save_workspace_resource',
  'save_brand_kit',
] as const;

export interface ResolvedProjectResourceBundle {
  mountedBrandKit: WorkspaceBrandKitRecord | null;
  mountedBrandKitAutoDefault: boolean;
  tier1Resources: WorkspaceResourceRecord[];
  tier1SourceById: Map<string, 'mention' | 'brand-kit' | 'design-system' | 'bound'>;
  catalogResources: WorkspaceResourceRecord[];
  availableBrandKits: WorkspaceBrandKitRecord[];
}

function parseCsvRowsPreview(rawCsv: string, maxRows = 20): Array<Record<string, string>> {
  const lines = rawCsv
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const splitLine = (line: string): string[] => {
    const cells: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };
  const headers = splitLine(lines[0]!);
  const rows: Array<Record<string, string>> = [];
  for (let r = 1; r < lines.length && rows.length < maxRows; r += 1) {
    const vals = splitLine(lines[r]!);
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c += 1) {
      const key = headers[c] || `col_${c + 1}`;
      obj[key] = vals[c] ?? '';
    }
    rows.push(obj);
  }
  return rows;
}

export function resolveActiveProjectResourceBundle(opts: {
  project: ProjectRecord;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
  activeDesignSystem?: DesignSystemCatalogItem | null;
  contextRefs?: readonly ContextChipRef[];
}): ResolvedProjectResourceBundle {
  const { project, resources, brandKits, activeDesignSystem, contextRefs } = opts;
  const availableBrandKits = brandKits.filter((k) => !k.deprecated);
  const catalogResources = resources.filter(
    (r) => !r.deprecated && (!r.projectId || r.projectId === project.id)
  );

  let mountedBrandKit: WorkspaceBrandKitRecord | null = null;
  let mountedBrandKitAutoDefault = false;
  const explicitKitId = (project.productGraph.brandKitId || '').trim();
  if (explicitKitId) {
    mountedBrandKit =
      brandKits.find((k) => k.id === explicitKitId || k.slug === explicitKitId) || null;
  } else if (availableBrandKits.length > 0) {
    mountedBrandKit =
      availableBrandKits.find((k) => k.isDefault && k.officialLocked) ||
      availableBrandKits.find((k) => k.isDefault) ||
      (!project.productGraph.designSystemLocked
        ? availableBrandKits.find((k) => k.officialLocked)
        : undefined) ||
      null;
    if (mountedBrandKit) {
      mountedBrandKitAutoDefault = true;
    }
  }

  const tier1Resources: WorkspaceResourceRecord[] = [];
  const tier1SourceById = new Map<string, 'mention' | 'brand-kit' | 'design-system' | 'bound'>();

  const addByUri = (
    rawUri: string | undefined | null,
    source: 'mention' | 'brand-kit' | 'design-system' | 'bound'
  ) => {
    const trimmed = (rawUri || '').trim();
    if (!trimmed) return;
    const hit = resolveWorkspaceResourceByUri(trimmed, resources);
    if (!hit) return;
    if (!tier1SourceById.has(hit.resource.id)) {
      tier1SourceById.set(hit.resource.id, source);
      tier1Resources.push(hit.resource);
    }
  };

  const addKitResources = (
    kit: WorkspaceBrandKitRecord,
    source: 'mention' | 'brand-kit'
  ) => {
    for (const u of kit.resourceUris || []) addByUri(u, source);
  };

  // 1. Explicit @mentions take highest priority
  for (const ref of contextRefs || []) {
    if (ref.kind === 'brand-kit') {
      const kit = brandKits.find(
        (k) => k.id === ref.value || k.slug === ref.value || k.name === ref.value
      );
      if (kit) addKitResources(kit, 'mention');
    } else if (ref.kind === 'resource') {
      const byId = resources.find((r) => r.id === ref.value);
      if (byId) {
        if (!tier1SourceById.has(byId.id)) {
          tier1SourceById.set(byId.id, 'mention');
          tier1Resources.push(byId);
        }
      } else {
        addByUri(ref.value, 'mention');
      }
    }
  }

  // 2. Mounted Brand Kit
  if (mountedBrandKit) {
    addKitResources(mountedBrandKit, 'brand-kit');
  }

  // 3. Active Design System linkedResources
  const dsLinks = activeDesignSystem?.linkedResources;
  if (dsLinks) {
    addByUri(dsLinks.fontDisplayUri, 'design-system');
    addByUri(dsLinks.fontBodyUri, 'design-system');
    addByUri(dsLinks.fontMonoUri, 'design-system');
    addByUri(dsLinks.logoUri, 'design-system');
    for (const u of dsLinks.iconPackUris || []) addByUri(u, 'design-system');
  }

  // 4. Project boundResourceUris
  for (const uri of project.productGraph.boundResourceUris || []) {
    addByUri(uri, 'bound');
  }

  return {
    mountedBrandKit,
    mountedBrandKitAutoDefault,
    tier1Resources,
    tier1SourceById,
    catalogResources,
    availableBrandKits,
  };
}

function formatSingleTier1ResourceContract(
  res: WorkspaceResourceRecord,
  stage: StageMode,
  sourceTag: string
): string {
  const meta = res.metaJson;
  const lockBadge = res.officialLocked ? ' [OFFICIAL]' : '';
  const head = `- [${res.kind}] "${res.name}"${lockBadge} (${sourceTag}) -> \`${res.uri}\``;

  switch (meta.kind) {
    case 'font': {
      const axes =
        meta.axes && meta.axes.length > 0
          ? ` | variableAxes: ${meta.axes
              .map((a) => `${a.tag}(${a.min}..${a.max})`)
              .join(', ')}`
          : '';
      const weightGuard = meta.preventSyntheticBold
        ? ` | STRICT WEIGHT GUARD: single-weight font (${meta.fontWeight}) — set \`font-weight: ${meta.fontWeight}; font-synthesis: none;\` and NEVER apply synthetic bold above ${meta.fontWeight}`
        : '';
      const roleHint = meta.recommendedRole ? ` | role: ${meta.recommendedRole}` : '';
      return `${head}\n  CSS font-family: \`"${meta.fontFamily}"\` | weight: ${meta.fontWeight}${axes} | CJK coverage: ${meta.cjkCharCount} chars${roleHint}${weightGuard}`;
    }
    case 'vector': {
      const hasDark = Boolean(meta.hasDarkVariant || res.darkVariantSha256);
      const polarity = hasDark
        ? `dual-polarity (auto-switches light/dark variant in dark mode when referenced via <img src="${res.uri}">)`
        : `single-polarity (${meta.polarityHint})`;
      return `${head}\n  viewBox: ${meta.viewBox || 'auto'} | currentColor: ${Boolean(meta.usesCurrentColor)} | polarity: ${polarity}${
        stage === 'prototype' ? ` | HTML: \`<img src="${res.uri}" alt="${res.name}">\`` : ''
      }`;
    }
    case 'icon-pack': {
      const sampleIcons = meta.iconNames
        .slice(0, 20)
        .map((n) => `\`${buildIconPackSymbolUri(res.slug, n)}\``)
        .join(', ');
      const moreHint =
        meta.iconNames.length > 20
          ? ` (+${meta.iconNames.length - 20} more — call \`inspect_resource\` with uriOrId="${res.uri}" for full list)`
          : '';
      const protoHint =
        stage === 'prototype'
          ? `\n  HTML usage: \`<img src="res://icon/${res.slug}/<symbol>" alt="" />\` (or call \`inspect_resource\` with uriOrId="${res.uri}" to inline \`currentColor\` \`<svg>\`)`
          : '';
      return `${head}\n  ${meta.iconCount} monoline SVG icons: ${sampleIcons}${moreHint}${protoHint}`;
    }
    case 'image': {
      return `${head}\n  dimensions: ${meta.width}x${meta.height} (aspect-ratio: ${meta.aspectRatio}) | alpha: ${meta.hasAlpha}${
        meta.dominantColor ? ` | dominant: ${meta.dominantColor}` : ''
      }`;
    }
    case 'spritesheet': {
      const animEntries = Object.entries(meta.animations || {});
      const anims =
        animEntries.length > 0
          ? ` | animations: ${animEntries
              .map(([animName, a]) => `${animName}[frames ${a.from}..${a.to}${a.loop === false ? ', once' : ''}]`)
              .join(', ')}`
          : '';
      const defaultAnimAttr = animEntries[0] ? ` data-hd-sprite-anim="${animEntries[0][0]}"` : '';
      const protoHint =
        stage === 'prototype'
          ? `\n  runtime binding: \`<canvas data-hd-sprite="${res.uri}"${defaultAnimAttr}></canvas>\` or \`window.HiDesignAssets?.mountSprite(canvas, "${res.uri}", { animation })\``
          : '';
      return `${head}\n  sheet: ${meta.width}x${meta.height} | frame: ${meta.frameWidth}x${meta.frameHeight} (${meta.frameCount} frames @ ${meta.fps}fps)${anims}${protoHint}`;
    }
    case 'component': {
      const slots = meta.slots.length > 0 ? meta.slots.join(', ') : 'none';
      const tokens = meta.consumedTokens.slice(0, 8).join(', ') || 'CSS tokens';
      return `${head}\n  slots: [${slots}] | tokens: [${tokens}] | script: ${meta.hasScript} — call \`inspect_resource\` with uriOrId="${res.uri}" to get exact expandable HTML stamped with \`data-hd-component="${res.uri}"\``;
    }
    case 'motion': {
      const protoHint =
        stage === 'prototype'
          ? ` | runtime binding: \`<div data-hd-motion="${res.uri}" data-hd-motion-autoplay="true" data-hd-motion-loop="${Boolean(meta.seamlessLoop)}"></div>\` or \`window.HiDesignAssets?.mountMotion(el, "${res.uri}", { autoplay: true, loop: ${Boolean(meta.seamlessLoop)} })\``
          : '';
      return `${head}\n  motionFormat: ${meta.motionFormat} | ${meta.width}x${meta.height} | ${meta.durationSec}s @ ${meta.fps}fps | loop: ${meta.seamlessLoop}${protoHint}`;
    }
    case 'audio': {
      const triggers = meta.triggerTags.length > 0 ? meta.triggerTags.join(', ') : 'ui';
      return `${head}\n  duration: ${meta.durationSec}s | loopable: ${meta.seamlessLoop} | triggers: [${triggers}]${
        stage === 'prototype'
          ? ` | JS playback: \`window.HiDesignAssets?.playAudio("${res.uri}")\``
          : ''
      }`;
    }
    case 'video-loop': {
      return `${head}\n  ${meta.width}x${meta.height} | duration: ${meta.durationSec}s | muted loop: \`<video src="${res.uri}" autoplay loop muted playsinline></video>\``;
    }
    case 'dataset': {
      const cols = meta.columns
        .slice(0, 14)
        .map(
          (c) =>
            `${c.name}:${c.type}${
              c.enumValues && c.enumValues.length > 0
                ? `[${c.enumValues.slice(0, 4).join('|')}]`
                : ''
            }`
        )
        .join(', ');
      const samples = meta.sampleRows
        .slice(0, 2)
        .map((row) => JSON.stringify(row).slice(0, 260))
        .join(' ; ');
      const stageRule =
        stage === 'idea'
          ? 'Align Step 01/03 business entities & field names with these real columns.'
          : stage === 'sketch'
            ? 'Populate wireframe table headers, filter bars, and card labels with these exact column names instead of "Title / Item 1".'
            : `Load live data in prototype JS via \`await (await fetch("${res.uri}")).json()\` or \`await window.HiDesignAssets?.getDataset("${res.uri}")\` (or declarative \`data-hd-dataset="${res.uri}"\` + \`data-hd-field="<column>"\`; never invent plastic Lorem/Item-1 data).`;
      return `${head}\n  format: ${meta.sourceFormat} (${meta.rowCount} rows) | columns: ${cols}\n  sampleRows: ${samples}\n  rule: ${stageRule}`;
    }
    case 'glossary': {
      const pref = meta.preferredTerms
        .slice(0, 12)
        .map((t) =>
          t.definition ? `"${t.term}" (${t.definition})` : `"${t.term}"`
        )
        .join(', ');
      const forbidden = meta.forbiddenTerms
        .slice(0, 15)
        .map((f) =>
          f.replacement ? `"${f.forbidden}" (use "${f.replacement}")` : `"${f.forbidden}"`
        )
        .join(', ');
      return `${head}\n  preferredTerms: ${pref || '(none)'}${
        forbidden ? `\n  FORBIDDEN TERMS (NEVER output in brief, wireframe, or HTML): ${forbidden}` : ''
      }`;
    }
    case 'stencil': {
      const items = meta.itemNames.slice(0, 12).join(', ');
      return `${head}\n  Stage 2 wireframe stencil (${meta.itemCount} modules, target: ${meta.deviceTarget}): modules=[${items}] — call \`inspect_resource\` with uriOrId="${res.uri}" in Stage 2 to mirror exact wireframe module geometry`;
    }
    case 'template': {
      return `${head}\n  targetStage: ${meta.stage} | device: ${meta.deviceTarget} | screens: ${meta.screenCount} (${meta.screens.map((s) => s.title || s.filePath).join(' -> ')}) — call \`inspect_resource\` with uriOrId="${res.uri}" to inspect screen structure`;
    }
    case 'skill': {
      const applies =
        meta.effectiveStages.includes(stage) || meta.effectiveStages.includes('critique');
      const preview = applies && res.inlinePreviewText
        ? `\n  craft rules:\n    ${res.inlinePreviewText
            .trim()
            .slice(0, 700)
            .replace(/\r?\n/g, '\n    ')}`
        : meta.summaryRules.length > 0
          ? `\n  summary: ${meta.summaryRules.join(' ; ')}`
          : ` (call \`inspect_resource\` with uriOrId="${res.uri}" for full rules)`;
      return `${head}\n  stages: [${meta.effectiveStages.join(', ')}] | enforcement: ${meta.enforcement}${preview}`;
    }
    case 'checklist': {
      const items = meta.checkItems
        .slice(0, 10)
        .map((it) => `[${it.severity}] ${it.title}`)
        .join(' ; ');
      return `${head}\n  Design Review Checklist (${meta.checkItems.length} items): ${items}`;
    }
  }
}

export function buildProgressiveResourceAgentPrompt(opts: {
  project: ProjectRecord;
  stage: StageMode;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
  activeDesignSystem?: DesignSystemCatalogItem | null;
  contextRefs?: readonly ContextChipRef[];
}): {
  tier1Prompt: string;
  tier2Prompt: string;
  combinedPrompt: string;
  reviewChecklistPrompt: string;
} {
  const bundle = resolveActiveProjectResourceBundle(opts);
  const {
    mountedBrandKit,
    mountedBrandKitAutoDefault,
    tier1Resources,
    tier1SourceById,
    catalogResources,
    availableBrandKits,
  } = bundle;

  // Build Tier 1 (mounted Brand Kit + bound + @mentioned exact contracts)
  const tier1Lines: string[] = [];
  if (mountedBrandKit) {
    tier1Lines.push(
      `Mounted Brand Kit: "${mountedBrandKit.name}" (id="${mountedBrandKit.id}"${
        mountedBrandKit.officialLocked ? ', OFFICIAL LOCKED' : ''
      }${mountedBrandKitAutoDefault ? ', workspace default' : ''})${
        mountedBrandKit.designSystemSlug
          ? ` — Design System: \`${mountedBrandKit.designSystemSlug}\``
          : ''
      }${mountedBrandKit.description ? ` — ${mountedBrandKit.description}` : ''}`
    );
  }
  if (tier1Resources.length > 0) {
    const cappedTier1 = tier1Resources.slice(0, 18);
    for (const res of cappedTier1) {
      const src = tier1SourceById.get(res.id) || 'bound';
      tier1Lines.push(formatSingleTier1ResourceContract(res, opts.stage, src));
    }
    if (tier1Resources.length > cappedTier1.length) {
      tier1Lines.push(
        `  (+${tier1Resources.length - cappedTier1.length} additional bound resources — call \`search_resources\` / \`inspect_resource\` to inspect)`
      );
    }
  }

  const tier1StageFooter =
    tier1Lines.length > 0
      ? opts.stage === 'prototype'
        ? `STAGE 3 RESOURCE RUNTIME CONTRACT:\n- Reference all workspace/project assets via clean \`res://...\` URIs directly in HTML/CSS/JS (NEVER inline Base64 blobs, NEVER load blocked external CDNs). The sandbox runtime resolves \`res://font/*\`, \`res://vector/*\` (with automatic dark-mode logo variant switching), \`res://icon/<pack>/<name>\`, \`res://image/*\`, \`res://spritesheet/*\`, \`res://audio/*\`, \`res://video-loop/*\`, and \`fetch("res://dataset/*")\` offline at 0ms.\n- When inserting a workspace \`component\`, call \`inspect_resource\` first and embed its expanded HTML keeping \`data-hd-component="res://component/<slug>" data-hd-component-sha="<sha256>"\` intact so Direct Edit remains editable.`
        : opts.stage === 'sketch'
          ? `STAGE 2 RESOURCE CONTRACT:\n- Use mounted \`dataset\` real column names and \`glossary\` preferred terms in wireframe headers/tables/cards (never "Title / Item 1"), and call \`inspect_resource\` on mounted \`stencil\` resources to mirror standard wireframe module proportions.`
          : `STAGE 1 RESOURCE CONTRACT:\n- Align Step 01 brief & Step 03 feature modules with mounted \`glossary\` terminology and \`dataset\` business fields. When creating or updating a custom Design System (\`create_design_system\` / \`update_design_system\`), bind matching workspace \`res://font/*\` and \`res://vector/*\` via \`linkedResources\`.`
      : '';

  const tier1Prompt =
    tier1Lines.length > 0
      ? [
          `ACTIVE PROJECT DESIGN RESOURCES (TIER 1 — EXACT CONTRACTS):`,
          ...tier1Lines,
          tier1StageFooter,
        ]
          .filter(Boolean)
          .join('\n')
      : '';

  // Build Review Checklist & Glossary Audit block (active whenever checklists or glossaries exist in Tier 1)
  const checklistBlocks: string[] = [];
  for (const res of tier1Resources) {
    if (res.metaJson.kind === 'checklist') {
      const itemsText = res.metaJson.checkItems
        .map(
          (it, idx) =>
            `  ${idx + 1}. [${it.severity}] ${it.title}${it.category ? ` (${it.category})` : ''}`
        )
        .join('\n');
      checklistBlocks.push(`Checklist "${res.name}" (${res.uri}):\n${itemsText}`);
    } else if (res.metaJson.kind === 'glossary' && res.metaJson.forbiddenTerms.length > 0) {
      checklistBlocks.push(
        `Glossary Forbidden Terms "${res.name}" (${res.uri}): Flag any occurrence of ${res.metaJson.forbiddenTerms
          .map((f) => `"${f.forbidden}"${f.reason ? ` (${f.reason})` : ''}`)
          .join(', ')}`
      );
    }
  }
  const reviewChecklistPrompt =
    checklistBlocks.length > 0
      ? `TEAM DESIGN REVIEW CHECKLIST & GLOSSARY GATES (MUST evaluate when \`run_design_review\` is called):\n${checklistBlocks.join('\n')}`
      : '';

  // Build Tier 2 (~150-token workspace catalog summary for unmounted resources & Brand Kits)
  const unmountedResources = catalogResources.filter((r) => !tier1SourceById.has(r.id));
  const otherKits = availableBrandKits.filter((k) => k.id !== mountedBrandKit?.id);
  const countByKind = new Map<WorkspaceResourceKind, WorkspaceResourceRecord[]>();
  for (const r of unmountedResources) {
    const arr = countByKind.get(r.kind) || [];
    arr.push(r);
    countByKind.set(r.kind, arr);
  }

  const tier2Parts: string[] = [];
  if (otherKits.length > 0) {
    tier2Parts.push(
      `Brand Kits (${otherKits.length}): ${otherKits
        .slice(0, 6)
        .map((k) => `${k.name}${k.officialLocked ? '[OFFICIAL]' : ''} (id=${k.id})`)
        .join(', ')}`
    );
  }
  if (countByKind.size > 0) {
    const kindSummaries: string[] = [];
    for (const kind of WORKSPACE_RESOURCE_KINDS) {
      const list = countByKind.get(kind);
      if (!list || list.length === 0) continue;
      const examples = list
        .slice(0, 2)
        .map((r) => r.slug)
        .join(', ');
      kindSummaries.push(`${kind}:${list.length} (${examples})`);
    }
    if (kindSummaries.length > 0) {
      tier2Parts.push(`Unmounted Resources: ${kindSummaries.join(' | ')}`);
    }
  }

  const tier2Prompt =
    tier2Parts.length > 0
      ? `WORKSPACE DESIGN RESOURCE LIBRARY OVERVIEW (TIER 2 — ON-DEMAND TOOLS AVAILABLE):\n- ${tier2Parts.join(
          '\n- '
        )}\n- Tools available in ALL stages: \`search_resources\` (filter by keyword/kind/officialLocked), \`inspect_resource\` (expand icon-pack symbols, component HTML, dataset rows, stencil geometry, or skill/checklist Markdown), \`bind_project_resources\` (mount a Brand Kit or \`res://\` resources onto this project), \`save_workspace_resource\` (author or precipitate a glossary, checklist, skill, dataset, dual-polarity vector logo, icon-pack, auto-tokenized component, motion, template, or stencil into the library), and \`save_brand_kit\` (assemble/update a Workspace Brand Kit).`
      : '';

  const combinedPrompt = [tier1Prompt, reviewChecklistPrompt, tier2Prompt]
    .filter(Boolean)
    .join('\n\n');

  return {
    tier1Prompt,
    tier2Prompt,
    combinedPrompt,
    reviewChecklistPrompt,
  };
}

export function formatMentionedResourceContextNote(
  ref: ContextChipRef,
  resources: readonly WorkspaceResourceRecord[],
  brandKits: readonly WorkspaceBrandKitRecord[],
  stage: StageMode
): string {
  if (ref.kind === 'brand-kit') {
    const kit = brandKits.find(
      (k) => k.id === ref.value || k.slug === ref.value || k.name === ref.value
    );
    if (!kit) return `- [brand-kit] ${ref.label}: ${ref.value}`;
    return `- Referenced Brand Kit "${kit.name}" (id=${kit.id}, designSystem=${kit.designSystemSlug || 'none'}, resources=[${(kit.resourceUris || []).join(', ')}]) — if applying this Brand Kit to the project, call \`bind_project_resources({ brandKitId: "${kit.id}" })\` so its Design System and resources persist across future turns.`;
  }
  if (ref.kind === 'resource') {
    const byId = resources.find((r) => r.id === ref.value);
    const hit = byId ? { resource: byId } : resolveWorkspaceResourceByUri(ref.value, resources);
    if (!hit) return `- [resource] ${ref.label}: ${ref.value}`;
    return formatSingleTier1ResourceContract(hit.resource, stage, '@mention');
  }
  return `- [${ref.kind}] ${ref.label}: ${ref.value}`;
}

export interface SearchResourcesToolArgs {
  query?: string;
  kind?: string;
  officialLocked?: boolean;
  polarity?: 'light' | 'dark' | 'dual';
  limit?: number;
}

export function executeSearchResourcesTool(opts: {
  args: SearchResourcesToolArgs;
  project?: Pick<ProjectRecord, 'id'>;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
  locale?: UiLocale;
}) {
  const { args, project, resources, brandKits, locale = 'zh' } = opts;
  const q = (args.query || '').trim().toLowerCase();
  const kindFilter =
    args.kind && isWorkspaceResourceKind(args.kind.trim()) ? args.kind.trim() : undefined;
  const limit = Math.min(40, Math.max(1, Number(args.limit) || 20));

  const visibleKits = brandKits.filter((kit) => {
    if (kit.deprecated) return false;
    if (
      typeof args.officialLocked === 'boolean' &&
      Boolean(kit.officialLocked) !== args.officialLocked
    ) {
      return false;
    }
    if (kindFilter) return false;
    if (!q) return true;
    return `${kit.name} ${kit.slug} ${kit.description || ''} ${kit.designSystemSlug || ''}`
      .toLowerCase()
      .includes(q);
  });

  const matchedResources = resources
    .filter((res) => {
      if (res.deprecated) return false;
      if (res.projectId && res.projectId !== project?.id) return false;
      if (kindFilter && res.kind !== kindFilter) return false;
      if (
        typeof args.officialLocked === 'boolean' &&
        Boolean(res.officialLocked) !== args.officialLocked
      ) {
        return false;
      }
      if (args.polarity === 'dual') {
        const isDual =
          res.metaJson.kind === 'vector' &&
          Boolean(res.metaJson.hasDarkVariant || res.darkVariantSha256);
        if (!isDual) return false;
      } else if (args.polarity === 'dark') {
        if (res.metaJson.kind === 'vector') {
          const fitsDark = Boolean(
            res.metaJson.hasDarkVariant ||
              res.darkVariantSha256 ||
              res.metaJson.polarityHint === 'dark-bg' ||
              res.metaJson.polarityHint === 'adaptive'
          );
          if (!fitsDark) return false;
        } else if (res.metaJson.kind === 'icon-pack') {
          if (!res.metaJson.usesCurrentColor) return false;
        } else if (!kindFilter) {
          return false;
        }
      } else if (args.polarity === 'light') {
        if (res.metaJson.kind === 'vector') {
          const fitsLight = Boolean(
            res.metaJson.hasDarkVariant ||
              res.darkVariantSha256 ||
              res.metaJson.polarityHint === 'light-bg' ||
              res.metaJson.polarityHint === 'adaptive'
          );
          if (!fitsLight) return false;
        } else if (res.metaJson.kind === 'icon-pack') {
          if (!res.metaJson.usesCurrentColor) return false;
        } else if (!kindFilter) {
          return false;
        }
      }
      if (!q) return true;
      const specSummary = summarizeResourceTechSpecs(res, locale);
      const extraMeta = JSON.stringify(res.metaJson);
      return `${res.name} ${res.slug} ${res.uri} ${res.kind} ${specSummary} ${extraMeta}`
        .toLowerCase()
        .includes(q);
    })
    .slice(0, limit)
    .map((res) => ({
      id: res.id,
      kind: res.kind,
      name: res.name,
      uri: res.uri,
      scope: res.projectId ? 'project-temp' : 'workspace',
      officialLocked: Boolean(res.officialLocked),
      licenseType: res.licenseType,
      specs: summarizeResourceTechSpecs(res, locale),
      ...(res.metaJson.kind === 'font'
        ? {
            fontFamily: res.metaJson.fontFamily,
            fontWeight: res.metaJson.fontWeight,
            preventSyntheticBold: Boolean(res.metaJson.preventSyntheticBold),
          }
        : {}),
      ...(res.metaJson.kind === 'icon-pack'
        ? {
            iconCount: res.metaJson.iconCount,
            sampleIcons: res.metaJson.iconNames
              .slice(0, 8)
              .map((n) => buildIconPackSymbolUri(res.slug, n)),
          }
        : {}),
    }));

  return {
    ok: true,
    brandKits: visibleKits.slice(0, 10).map((k) => ({
      id: k.id,
      slug: k.slug,
      name: k.name,
      designSystemSlug: k.designSystemSlug,
      officialLocked: Boolean(k.officialLocked),
      isDefault: Boolean(k.isDefault),
      resourceUris: k.resourceUris,
    })),
    resources: matchedResources,
    totalMatched: matchedResources.length,
  };
}

export async function executeInspectResourceTool(opts: {
  uriOrId: string;
  iconFilter?: string;
  maxRows?: number;
  project: ProjectRecord;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
}) {
  const target = (opts.uriOrId || '').trim();
  if (!target) {
    return { ok: false, error: 'uriOrId is required (e.g. "res://icon-pack/shop" or Brand Kit id).' };
  }

  // Check Brand Kit match first
  const matchedKit = opts.brandKits.find(
    (k) => k.id === target || k.slug === target || `kit://${k.slug}` === target
  );
  if (matchedKit) {
    return {
      ok: true,
      type: 'brand-kit' as const,
      brandKit: matchedKit,
      resolvedResources: (matchedKit.resourceUris || [])
        .map((u) => resolveWorkspaceResourceByUri(u, opts.resources)?.resource)
        .filter((r): r is WorkspaceResourceRecord => Boolean(r))
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          name: r.name,
          uri: r.uri,
          metaJson: r.metaJson,
        })),
    };
  }

  const accessible = opts.resources.filter(
    (r) => !r.projectId || r.projectId === opts.project.id
  );
  const directById = accessible.find((r) => r.id === target || r.slug === target);
  const resolved = directById
    ? { resource: directById }
    : resolveWorkspaceResourceByUri(target, accessible);

  if (!resolved) {
    const suggestions = suggestClosestResourceUris(
      target.startsWith('res://') ? target : `res://vector/${target}`,
      accessible.filter((r) => !r.deprecated)
    );
    return {
      ok: false,
      error: `Resource "${target}" not found in workspace or project library.`,
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  }

  const res = resolved.resource;
  const meta = res.metaJson;
  const rowCap = Math.min(30, Math.max(1, Number(opts.maxRows) || 20));

  if (meta.kind === 'icon-pack') {
    const filterQ = (opts.iconFilter || resolved.iconName || '').trim().toLowerCase();
    const filteredNames = filterQ
      ? meta.iconNames.filter((n) => n.toLowerCase().includes(filterQ))
      : meta.iconNames;
    const iconUris = filteredNames.map((n) => buildIconPackSymbolUri(res.slug, n));
    const svgs: Record<string, string> = {};
    const iconsMap = meta.icons || {};
    for (const name of filteredNames.slice(0, 24)) {
      if (iconsMap[name]) {
        svgs[buildIconPackSymbolUri(res.slug, name)] = iconsMap[name]!;
      }
    }
    return {
      ok: true,
      type: 'resource' as const,
      id: res.id,
      kind: res.kind,
      name: res.name,
      uri: res.uri,
      iconCount: meta.iconCount,
      iconUris,
      svgs,
    };
  }

  const casEntry = await getCasBlobBuffer(res.sha256).catch(() => null);
  const textByteCap =
    meta.kind === 'dataset' || meta.kind === 'template' ? 2 * 1024 * 1024 : 512 * 1024;
  const utf8Text =
    casEntry && casEntry.buffer.byteLength <= textByteCap
      ? casEntry.buffer.toString('utf8')
      : casEntry && meta.kind === 'dataset' && meta.sourceFormat === 'csv'
        ? casEntry.buffer.subarray(0, 128 * 1024).toString('utf8')
        : res.inlinePreviewText || '';

  if (meta.kind === 'component') {
    const expandedHtml = expandComponentResourceForCanvas(res, utf8Text);
    return {
      ok: true,
      type: 'resource' as const,
      id: res.id,
      kind: res.kind,
      name: res.name,
      uri: res.uri,
      sha256: res.sha256,
      slots: meta.slots,
      consumedTokens: meta.consumedTokens,
      hasScript: meta.hasScript,
      expandedHtml,
    };
  }

  if (meta.kind === 'dataset') {
    let rows: Array<Record<string, unknown>> = meta.sampleRows;
    if (utf8Text.trim()) {
      if (meta.sourceFormat === 'json') {
        try {
          const parsed = JSON.parse(utf8Text) as unknown;
          const arr = Array.isArray(parsed)
            ? parsed
            : parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown[] }).data)
              ? (parsed as { data: unknown[] }).data
              : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown[] }).items)
                ? (parsed as { items: unknown[] }).items
                : [];
          if (arr.length > 0) {
            rows = arr
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .slice(0, rowCap);
          }
        } catch {
          // fallback to sampleRows
        }
      } else {
        const csvRows = parseCsvRowsPreview(utf8Text, rowCap);
        if (csvRows.length > 0) rows = csvRows;
      }
    }
    return {
      ok: true,
      type: 'resource' as const,
      id: res.id,
      kind: res.kind,
      name: res.name,
      uri: res.uri,
      format: meta.sourceFormat,
      rowCount: meta.rowCount,
      columns: meta.columns,
      referencedResourceUris: meta.referencedResourceUris,
      rows,
    };
  }

  if (meta.kind === 'glossary' || meta.kind === 'skill' || meta.kind === 'checklist') {
    return {
      ok: true,
      type: 'resource' as const,
      id: res.id,
      kind: res.kind,
      name: res.name,
      uri: res.uri,
      metaJson: meta,
      markdown: utf8Text.slice(0, 16_000),
    };
  }

  if (meta.kind === 'stencil') {
    let stencilModules: Array<{
      name: string;
      elementCount: number;
      approxWidth: number;
      approxHeight: number;
      labels: string[];
    }> = [];
    if (utf8Text.trim()) {
      try {
        const parsed = JSON.parse(utf8Text) as {
          libraryItems?: Array<{
            name?: string;
            elements?: Array<{
              x?: number;
              y?: number;
              width?: number;
              height?: number;
              text?: string;
            }>;
          }>;
        };
        const libItems = Array.isArray(parsed.libraryItems) ? parsed.libraryItems : [];
        stencilModules = libItems.slice(0, 16).map((item, idx) => {
          const els = Array.isArray(item.elements) ? item.elements : [];
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          const labels: string[] = [];
          for (const el of els) {
            const x = Number(el.x) || 0;
            const y = Number(el.y) || 0;
            const w = Math.max(0, Number(el.width) || 0);
            const h = Math.max(0, Number(el.height) || 0);
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x + w > maxX) maxX = x + w;
            if (y + h > maxY) maxY = y + h;
            if (typeof el.text === 'string' && el.text.trim()) {
              labels.push(el.text.trim().slice(0, 40));
            }
          }
          return {
            name: item.name || meta.itemNames[idx] || `Module ${idx + 1}`,
            elementCount: els.length,
            approxWidth: Number.isFinite(maxX - minX) ? Math.round(maxX - minX) : 320,
            approxHeight: Number.isFinite(maxY - minY) ? Math.round(maxY - minY) : 180,
            labels: labels.slice(0, 10),
          };
        });
      } catch {
        // ignore malformed stencil preview
      }
    }
    return {
      ok: true,
      type: 'resource' as const,
      id: res.id,
      kind: res.kind,
      name: res.name,
      uri: res.uri,
      metaJson: meta,
      stencilModules,
    };
  }

  if (meta.kind === 'template') {
    const trimmedTpl = utf8Text.trim();
    if (trimmedTpl.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmedTpl) as {
          stage?: 'sketch' | 'prototype';
          deviceTarget?: string;
          files?: Record<string, string>;
          screens?: Array<{ filePath: string; title?: string; route?: string; html?: string }>;
          sketchSceneJson?: string;
        };
        const screenSummaries = meta.screens || [];
        const perScreenCap = Math.max(
          4_000,
          Math.floor(36_000 / Math.max(1, screenSummaries.length || 1))
        );
        const screens = screenSummaries.map((s) => {
          const explicitScreen = Array.isArray(parsed.screens)
            ? parsed.screens.find((ps) => ps?.filePath === s.filePath)
            : undefined;
          const rawScreenHtml = String(
            explicitScreen?.html ?? parsed.files?.[s.filePath] ?? ''
          );
          return {
            filePath: s.filePath,
            title: s.title,
            ...(s.route ? { route: s.route } : {}),
            linksTo: s.linksTo,
            htmlPreview: rawScreenHtml.slice(0, perScreenCap),
            truncated: rawScreenHtml.length > perScreenCap,
          };
        });
        return {
          ok: true,
          type: 'resource' as const,
          id: res.id,
          kind: res.kind,
          name: res.name,
          uri: res.uri,
          sha256: res.sha256,
          templateStage: parsed.stage || meta.stage,
          deviceTarget: parsed.deviceTarget || meta.deviceTarget,
          metaJson: meta,
          screens,
          ...(parsed.sketchSceneJson
            ? { sketchScenePreview: parsed.sketchSceneJson.slice(0, 16_000) }
            : {}),
        };
      } catch {
        // fall through to raw text preview if malformed JSON
      }
    }
    return {
      ok: true,
      type: 'resource' as const,
      id: res.id,
      kind: res.kind,
      name: res.name,
      uri: res.uri,
      sha256: res.sha256,
      templateStage: meta.stage,
      deviceTarget: meta.deviceTarget,
      metaJson: meta,
      screens: [
        {
          filePath: meta.screens[0]?.filePath || 'index.html',
          title: meta.screens[0]?.title || res.name,
          linksTo: meta.screens[0]?.linksTo || [],
          htmlPreview: utf8Text.slice(0, 24_000),
          truncated: utf8Text.length > 24_000,
        },
      ],
      contentPreview: utf8Text.slice(0, 24_000),
    };
  }

  return {
    ok: true,
    type: 'resource' as const,
    id: res.id,
    kind: res.kind,
    name: res.name,
    uri: res.uri,
    sha256: res.sha256,
    mimeType: res.mimeType,
    byteSize: res.byteSize,
    licenseType: res.licenseType,
    metaJson: meta,
    ...(meta.kind === 'vector' && Boolean(meta.hasDarkVariant || res.darkVariantSha256)
      ? {
          hasDarkVariant: true,
          usageNote: `Dual-polarity vector: reference via <img src="${res.uri}" alt="${res.name}"> so light/dark variants switch automatically on theme toggle.`,
        }
      : {}),
    ...(meta.kind === 'vector' || meta.kind === 'motion'
      ? { contentPreview: utf8Text.slice(0, 12_000) }
      : {}),
  };
}

export interface BindProjectResourcesToolArgs {
  brandKitId?: string | null;
  addResourceUris?: string[];
  removeResourceUris?: string[];
  replaceResourceUris?: string[];
  applyBrandKitDesignSystem?: boolean;
}

export type BindProjectResourcesResult =
  | {
      ok: true;
      brandKitId: string | null;
      brandKitName?: string;
      designSystemSlug?: string;
      boundResourceUris: string[];
      mountedResourceContracts?: string;
      appliedDesignSystemTokensCss?: string;
      warnings?: string[];
    }
  | {
      ok: false;
      error: string;
    };

export function executeBindProjectResourcesTool(opts: {
  args: BindProjectResourcesToolArgs;
  project: ProjectRecord;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
  stage?: StageMode;
  resolveActiveDesignSystem?: () => DesignSystemCatalogItem | null | undefined;
  onSwitchDesignSystemSlug?: (nextDsSlug: string) => void;
}): BindProjectResourcesResult {
  const {
    args,
    project,
    resources,
    brandKits,
    stage = 'prototype',
    resolveActiveDesignSystem,
    onSwitchDesignSystemSlug,
  } = opts;
  const accessible = resources.filter((r) => !r.projectId || r.projectId === project.id);
  const activeResourcesPool = accessible.filter((r) => !r.deprecated);
  const activeBrandKitsPool = brandKits.filter((k) => !k.deprecated);
  const warnings: string[] = [];
  let appliedKit: WorkspaceBrandKitRecord | null = null;
  const prevKitId = project.productGraph.brandKitId;
  const prevBoundUris = [...(project.productGraph.boundResourceUris || [])];
  const prevDsSlug = project.productGraph.designSystemSlug;

  if (args.brandKitId !== undefined) {
    if (args.brandKitId === null || args.brandKitId.trim() === '') {
      delete project.productGraph.brandKitId;
    } else {
      const kitQ = args.brandKitId.trim();
      const foundKit = brandKits.find(
        (k) =>
          k.id === kitQ ||
          k.slug === kitQ ||
          k.name.toLowerCase() === kitQ.toLowerCase()
      );
      if (!foundKit) {
        return {
          ok: false,
          error: `Brand Kit "${kitQ}" not found. Available Brand Kits: ${
            activeBrandKitsPool.map((k) => `${k.name} (id=${k.id})`).join(', ') || 'none'
          }`,
        };
      }
      if (foundKit.deprecated && prevKitId !== foundKit.id) {
        return {
          ok: false,
          error: `Brand Kit "${foundKit.name}" (${foundKit.id}) is marked deprecated and cannot be newly mounted. Available active Brand Kits: ${
            activeBrandKitsPool.map((k) => `${k.name} (id=${k.id})`).join(', ') || 'none'
          }`,
        };
      }
      project.productGraph.brandKitId = foundKit.id;
      appliedKit = foundKit;
      if (args.applyBrandKitDesignSystem !== false && foundKit.designSystemSlug) {
        onSwitchDesignSystemSlug?.(foundKit.designSystemSlug);
      }
    }
  }

  const currentSet = new Set<string>(
    Array.isArray(args.replaceResourceUris)
      ? []
      : project.productGraph.boundResourceUris || []
  );

  const incomingToAdd = [
    ...(Array.isArray(args.replaceResourceUris) ? args.replaceResourceUris : []),
    ...(Array.isArray(args.addResourceUris) ? args.addResourceUris : []),
  ];

  for (const rawUri of incomingToAdd) {
    const trimmed = (rawUri || '').trim();
    if (!trimmed) continue;
    const byId = accessible.find((r) => r.id === trimmed || r.slug === trimmed);
    const hit = byId ? { resource: byId } : resolveWorkspaceResourceByUri(trimmed, accessible);
    if (!hit) {
      const suggestions = suggestClosestResourceUris(trimmed, activeResourcesPool);
      warnings.push(
        `Resource URI "${trimmed}" not found.${
          suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : ''
        }`
      );
      continue;
    }
    if (hit.resource.deprecated && !prevBoundUris.includes(hit.resource.uri)) {
      const suggestions = suggestClosestResourceUris(hit.resource.uri, activeResourcesPool);
      warnings.push(
        `Resource "${hit.resource.uri}" ("${hit.resource.name}") is deprecated and skipped for new binding.${
          suggestions.length > 0 ? ` Active alternatives: ${suggestions.join(', ')}.` : ''
        }`
      );
      continue;
    }
    currentSet.add(hit.resource.uri);
  }

  const removedUris = new Set<string>();
  if (Array.isArray(args.replaceResourceUris)) {
    for (const oldUri of prevBoundUris) {
      if (!currentSet.has(oldUri)) removedUris.add(oldUri);
    }
  }
  for (const rawRemove of args.removeResourceUris || []) {
    const trimmed = (rawRemove || '').trim();
    if (!trimmed) continue;
    currentSet.delete(trimmed);
    removedUris.add(trimmed);
    const hit = resolveWorkspaceResourceByUri(trimmed, accessible);
    if (hit) {
      currentSet.delete(hit.resource.uri);
      removedUris.add(hit.resource.uri);
    }
  }

  if (prevKitId && prevKitId !== project.productGraph.brandKitId) {
    const prevKit = brandKits.find((k) => k.id === prevKitId || k.slug === prevKitId);
    for (const oldKitUri of prevKit?.resourceUris || []) {
      removedUris.add(oldKitUri);
    }
  }

  const nextBoundList = Array.from(currentSet);
  if (nextBoundList.length > 0) {
    project.productGraph.boundResourceUris = nextBoundList;
  } else {
    delete project.productGraph.boundResourceUris;
  }

  const activeDsItem = resolveActiveDesignSystem?.() || null;
  const dsLinkedUris: string[] = [];
  if (activeDsItem?.linkedResources) {
    const lr = activeDsItem.linkedResources;
    if (lr.fontDisplayUri) dsLinkedUris.push(lr.fontDisplayUri);
    if (lr.fontBodyUri) dsLinkedUris.push(lr.fontBodyUri);
    if (lr.fontMonoUri) dsLinkedUris.push(lr.fontMonoUri);
    if (lr.logoUri) dsLinkedUris.push(lr.logoUri);
    for (const u of lr.iconPackUris || []) dsLinkedUris.push(u);
  }

  // Synchronously pin `project.resourceLock` across all 3 stages for newly mounted Brand Kit,
  // Design System linkedResources, and bound resources, while pruning unbound URIs.
  const nextLock: Record<string, string> = { ...(project.resourceLock || {}) };
  const activeKit =
    appliedKit ||
    (project.productGraph.brandKitId
      ? brandKits.find(
          (k) =>
            k.id === project.productGraph.brandKitId ||
            k.slug === project.productGraph.brandKitId
        ) || null
      : null);
  const activeKitUris = new Set(activeKit?.resourceUris || []);

  if (removedUris.size > 0) {
    const referencedInProject = collectLiveProjectResourceLockUris(
      project,
      accessible,
      brandKits
    );
    for (const dsU of dsLinkedUris) {
      const dsHit = resolveWorkspaceResourceByUri(dsU, accessible);
      if (dsHit) referencedInProject.add(dsHit.resource.uri);
    }
    for (const rem of removedUris) {
      if (!referencedInProject.has(rem)) {
        delete nextLock[rem];
      }
    }
  }

  const toLockUris = [...Array.from(activeKitUris), ...dsLinkedUris, ...nextBoundList];
  for (const uri of toLockUris) {
    const hit = resolveWorkspaceResourceByUri(uri, accessible);
    if (!hit) continue;
    const pinned = nextLock[hit.resource.uri] || nextLock[uri] || hit.resource.sha256;
    nextLock[hit.resource.uri] = pinned;
  }

  if (Object.keys(nextLock).length > 0) {
    project.resourceLock = nextLock;
  } else {
    delete project.resourceLock;
  }

  const refreshedPrompt = buildProgressiveResourceAgentPrompt({
    project,
    stage,
    resources,
    brandKits,
    activeDesignSystem: activeDsItem,
  });
  const mountedResourceContracts = [
    refreshedPrompt.tier1Prompt,
    refreshedPrompt.reviewChecklistPrompt,
  ]
    .filter(Boolean)
    .join('\n\n');

  const dsChanged = prevDsSlug !== project.productGraph.designSystemSlug;

  return {
    ok: true,
    brandKitId: project.productGraph.brandKitId || null,
    ...(appliedKit ? { brandKitName: appliedKit.name } : {}),
    ...(appliedKit || dsChanged
      ? { designSystemSlug: project.productGraph.designSystemSlug }
      : {}),
    boundResourceUris: nextBoundList,
    ...(mountedResourceContracts ? { mountedResourceContracts } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function collectLiveProjectResourceLockUris(
  project: ProjectRecord,
  resources: readonly WorkspaceResourceRecord[],
  brandKits: readonly WorkspaceBrandKitRecord[],
  designSystemLinkedResources?: DesignSystemLinkedResources
): Set<string> {
  const accessible = resources.filter((r) => !r.projectId || r.projectId === project.id);
  const live = new Set<string>();
  const addWithCanonical = (rawUri: string | undefined) => {
    if (!rawUri) return;
    live.add(rawUri);
    const hit = resolveWorkspaceResourceByUri(rawUri, accessible);
    if (hit) live.add(hit.resource.uri);
  };

  for (const html of Object.values(project.files || {})) {
    if (!html) continue;
    for (const u of extractResourceLockCandidateUris(html)) addWithCanonical(u);
  }
  if (project.sketchSceneJson) {
    for (const u of extractResourceLockCandidateUris(project.sketchSceneJson)) {
      addWithCanonical(u);
    }
  }
  for (const boundUri of project.productGraph.boundResourceUris || []) {
    addWithCanonical(boundUri);
  }
  addWithCanonical(project.productGraph.tweaks.customFontDisplayUri);
  addWithCanonical(project.productGraph.tweaks.customFontBodyUri);

  if (designSystemLinkedResources) {
    addWithCanonical(designSystemLinkedResources.fontDisplayUri);
    addWithCanonical(designSystemLinkedResources.fontBodyUri);
    addWithCanonical(designSystemLinkedResources.fontMonoUri);
    addWithCanonical(designSystemLinkedResources.logoUri);
    for (const packUri of designSystemLinkedResources.iconPackUris || []) {
      addWithCanonical(packUri);
    }
    if (designSystemLinkedResources.brandKitId) {
      const dsKit = brandKits.find(
        (k) =>
          k.id === designSystemLinkedResources.brandKitId ||
          k.slug === designSystemLinkedResources.brandKitId
      );
      for (const kitUri of dsKit?.resourceUris || []) {
        addWithCanonical(kitUri);
      }
    }
  }

  if (project.productGraph.brandKitId) {
    const activeKit = brandKits.find(
      (k) =>
        k.id === project.productGraph.brandKitId ||
        k.slug === project.productGraph.brandKitId
    );
    for (const kitUri of activeKit?.resourceUris || []) {
      addWithCanonical(kitUri);
    }
  }

  if (accessible.length > 0) {
    const closure = computeProjectResourceClosure(project, accessible, {
      brandKits,
      designSystemLinkedResources,
    });
    for (const r of closure.resources) live.add(r.uri);
    for (const u of closure.referencedUris) addWithCanonical(u);
  }

  return live;
}

/**
 * Prunes any orphaned `project.resourceLock` entries that are no longer referenced by active
 * prototype screens, Stage 2 sketch canvas, tweaks, bound resources, active Design System linkedResources,
 * or mounted Brand Kit.
 */
export function pruneStaleProjectResourceLocks(
  project: ProjectRecord,
  resources: readonly WorkspaceResourceRecord[],
  brandKits: readonly WorkspaceBrandKitRecord[],
  designSystemLinkedResources?: DesignSystemLinkedResources
): void {
  if (!project.resourceLock || Object.keys(project.resourceLock).length === 0) return;
  const liveUris = collectLiveProjectResourceLockUris(
    project,
    resources,
    brandKits,
    designSystemLinkedResources
  );
  const nextLock: Record<string, string> = {};
  for (const [uri, sha] of Object.entries(project.resourceLock)) {
    if (liveUris.has(uri) && typeof sha === 'string' && sha) {
      nextLock[uri] = sha;
    }
  }
  if (Object.keys(nextLock).length > 0) {
    project.resourceLock = nextLock;
  } else {
    delete project.resourceLock;
  }
}

/**
 * Pins resolved workspace resources into `project.resourceLock` (preserving any existing locked SHA
 * for already-pinned URIs so intentional version locks remain deterministic).
 */
export function pinResourcesIntoProjectLock(
  project: ProjectRecord,
  toPin: readonly WorkspaceResourceRecord[]
): void {
  if (!toPin || toPin.length === 0) return;
  const nextLock: Record<string, string> = { ...(project.resourceLock || {}) };
  for (const res of toPin) {
    if (!res?.uri || !res?.sha256) continue;
    nextLock[res.uri] = nextLock[res.uri] || res.sha256;
  }
  if (Object.keys(nextLock).length > 0) {
    project.resourceLock = nextLock;
  }
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function syncCssFontStackWithResource(
  currentStack: string | undefined,
  fontResource: WorkspaceResourceRecord,
  fallbackTail: string
): string {
  if (fontResource.metaJson.kind !== 'font') {
    return currentStack || fallbackTail;
  }
  const sfntFamily = (fontResource.metaJson.fontFamily || '').trim();
  if (!sfntFamily) {
    return currentStack || fallbackTail;
  }
  const quotedSfnt = `'${sfntFamily.replace(/'/g, "\\'")}'`;
  let stack = (currentStack || '').trim();
  if (!stack) {
    return `${quotedSfnt}, ${fallbackTail}`;
  }
  const humanName = (fontResource.name || '').trim();
  if (humanName && humanName.toLowerCase() !== sfntFamily.toLowerCase()) {
    const humanPattern = new RegExp(
      `(?:'${escapeRegExp(humanName)}'|"${escapeRegExp(humanName)}"|${escapeRegExp(humanName)})`,
      'gi'
    );
    if (humanPattern.test(stack)) {
      stack = stack.replace(humanPattern, quotedSfnt);
    }
  }
  if (!stack.toLowerCase().includes(sfntFamily.toLowerCase())) {
    stack = `${quotedSfnt}, ${stack}`;
  }
  return stack;
}

export interface ResolvedDesignSystemLinkedResourcesResult {
  linkedResources?: DesignSystemLinkedResources;
  fontDisplay?: string;
  fontBody?: string;
  fontMono?: string;
  resolvedResources: WorkspaceResourceRecord[];
  warnings: string[];
}

/**
 * Validates, canonicalizes, and syncs `linkedResources` on `create_design_system` / `update_design_system`:
 * - Resolves URIs (or slugs/IDs) against accessible workspace resources and checks resource kinds.
 * - Syncs linked `res://font/*` true SFNT `metaJson.fontFamily` into `fontDisplay` / `fontBody` / `fontMono`
 *   (replacing accidental human display names like `"茶叙宋刻体"` with the `@font-face` family `"TeaHouseSerif"`).
 * - Emits actionable closest-URI suggestions when a hallucinated URI is passed.
 */
export function resolveAndSyncDesignSystemLinkedResources(opts: {
  linkedResources?: DesignSystemLinkedResources;
  fontDisplay?: string;
  fontBody?: string;
  fontMono?: string;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
  projectId?: string;
}): ResolvedDesignSystemLinkedResourcesResult {
  const { linkedResources, resources, brandKits, projectId } = opts;
  let fontDisplay = opts.fontDisplay;
  let fontBody = opts.fontBody;
  let fontMono = opts.fontMono;
  const warnings: string[] = [];
  const resolvedResources: WorkspaceResourceRecord[] = [];
  const seenResIds = new Set<string>();

  if (!linkedResources) {
    return {
      linkedResources: undefined,
      fontDisplay,
      fontBody,
      fontMono,
      resolvedResources,
      warnings,
    };
  }

  const accessible = resources.filter((r) => !r.projectId || (projectId && r.projectId === projectId));
  const activePool = accessible.filter((r) => !r.deprecated);
  const normalized: DesignSystemLinkedResources = {};

  const pushResolved = (res: WorkspaceResourceRecord) => {
    if (!seenResIds.has(res.id)) {
      seenResIds.add(res.id);
      resolvedResources.push(res);
    }
  };

  const resolveSlot = (
    rawUri: string | undefined,
    fieldName: string,
    expectedKinds: readonly WorkspaceResourceKind[]
  ): WorkspaceResourceRecord | null => {
    const trimmed = (rawUri || '').trim();
    if (!trimmed) return null;
    const byId = accessible.find((r) => r.id === trimmed || r.slug === trimmed);
    const hit = byId ? { resource: byId } : resolveWorkspaceResourceByUri(trimmed, accessible);
    if (!hit) {
      const suggestions = suggestClosestResourceUris(trimmed, activePool);
      warnings.push(
        `linkedResources.${fieldName} ("${trimmed}") was not found in workspace resources.${
          suggestions.length > 0 ? ` Closest available URIs: ${suggestions.join(', ')}.` : ''
        }`
      );
      return null;
    }
    if (!expectedKinds.includes(hit.resource.kind)) {
      warnings.push(
        `linkedResources.${fieldName} ("${trimmed}") resolved to kind "${hit.resource.kind}", expected ${expectedKinds.join(' or ')}.`
      );
      return null;
    }
    pushResolved(hit.resource);
    return hit.resource;
  };

  const displayFontRes = resolveSlot(linkedResources.fontDisplayUri, 'fontDisplayUri', ['font']);
  if (displayFontRes) {
    normalized.fontDisplayUri = displayFontRes.uri;
    fontDisplay = syncCssFontStackWithResource(
      fontDisplay,
      displayFontRes,
      'system-ui, -apple-system, sans-serif'
    );
  }

  const bodyFontRes = resolveSlot(linkedResources.fontBodyUri, 'fontBodyUri', ['font']);
  if (bodyFontRes) {
    normalized.fontBodyUri = bodyFontRes.uri;
    fontBody = syncCssFontStackWithResource(
      fontBody,
      bodyFontRes,
      'system-ui, -apple-system, sans-serif'
    );
  }

  const monoFontRes = resolveSlot(linkedResources.fontMonoUri, 'fontMonoUri', ['font']);
  if (monoFontRes) {
    normalized.fontMonoUri = monoFontRes.uri;
    fontMono = syncCssFontStackWithResource(
      fontMono,
      monoFontRes,
      'ui-monospace, SFMono-Regular, Menlo, monospace'
    );
  }

  const logoRes = resolveSlot(linkedResources.logoUri, 'logoUri', ['vector', 'image']);
  if (logoRes) {
    normalized.logoUri = logoRes.uri;
  }

  if (Array.isArray(linkedResources.iconPackUris) && linkedResources.iconPackUris.length > 0) {
    const validIconPacks: string[] = [];
    for (const rawPackUri of linkedResources.iconPackUris) {
      const packRes = resolveSlot(rawPackUri, 'iconPackUris', ['icon-pack']);
      if (packRes && !validIconPacks.includes(packRes.uri)) {
        validIconPacks.push(packRes.uri);
      }
    }
    if (validIconPacks.length > 0) {
      normalized.iconPackUris = validIconPacks;
    }
  }

  if (linkedResources.brandKitId && linkedResources.brandKitId.trim()) {
    const kitQ = linkedResources.brandKitId.trim();
    const activeKits = brandKits.filter((k) => !k.deprecated);
    const foundKit = brandKits.find(
      (k) => k.id === kitQ || k.slug === kitQ || k.name.toLowerCase() === kitQ.toLowerCase()
    );
    if (foundKit && !foundKit.deprecated) {
      normalized.brandKitId = foundKit.id;
      for (const kitUri of foundKit.resourceUris || []) {
        const hit = resolveWorkspaceResourceByUri(kitUri, accessible);
        if (hit && !hit.resource.deprecated) pushResolved(hit.resource);
      }
    } else if (foundKit?.deprecated) {
      warnings.push(
        `linkedResources.brandKitId ("${kitQ}") is marked deprecated and was skipped. Available active Brand Kits: ${
          activeKits.map((k) => `${k.name} (id=${k.id})`).join(', ') || 'none'
        }.`
      );
    } else {
      warnings.push(
        `linkedResources.brandKitId ("${kitQ}") was not found. Available Brand Kits: ${
          activeKits.map((k) => `${k.name} (id=${k.id})`).join(', ') || 'none'
        }.`
      );
    }
  }

  const hasAnyNormalized = Object.keys(normalized).length > 0;
  return {
    linkedResources: hasAnyNormalized ? normalized : undefined,
    fontDisplay,
    fontBody,
    fontMono,
    resolvedResources,
    warnings,
  };
}

export interface GlossaryViolationHit {
  glossaryName: string;
  glossaryUri: string;
  forbidden: string;
  replacement?: string;
  reason?: string;
}

const DOM_TECHNICAL_CALL_PREFIX_RE =
  /(?:querySelector(?:All)?|getElementById|getElementsBy(?:ClassName|TagName|Name)|(?:get|set|has|remove)Attribute|classList\.\w+|addEventListener|removeEventListener|createElement|closest|matches)\s*\(\s*$/;

const UI_RENDER_SINK_OR_COPY_PROP_PREFIX_RE =
  /(?:(?:\.\s*(?:textContent|innerText|innerHTML|outerHTML|placeholder|title|ariaLabel|value)\s*\+?=\s*)|(?:\b(?:insertAdjacentHTML|insertAdjacentText|alert|confirm)\s*\(\s*(?:['"][a-z]+['"]\s*,\s*)?)|(?:(?:^|[{,])\s*['"]?(?:title|name|drinkName|productName|itemName|label|text|copy|desc|description|subtitle|tagline|heading|caption|badge|cta|buttonText|message|notice|toast|tip|placeholder|summary|emptyText|errorText)['"]?\s*:\s*))$/i;

function isLikelyUserVisibleScriptLiteral(
  rawLit: string,
  prefixContext: string,
  hadHtmlMarkupInTemplate = false
): boolean {
  const lit = rawLit.trim();
  if (!lit) return false;
  if (/^(?:res:|brand-asset:|https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(lit)) {
    return false;
  }
  if (DOM_TECHNICAL_CALL_PREFIX_RE.test(prefixContext)) {
    return false;
  }
  const isUiSinkOrProp =
    hadHtmlMarkupInTemplate || UI_RENDER_SINK_OR_COPY_PROP_PREFIX_RE.test(prefixContext);
  if (!isUiSinkOrProp) {
    return false;
  }
  if (/[\u4e00-\u9fff]/.test(lit)) {
    return true;
  }
  if (/^[.#/\[@]/.test(lit)) {
    return false;
  }
  // Skip single-token kebab-case, snake_case, slash/colon MIME or storage keys (e.g. "vip-card", "bot_icon", "text/html")
  if (!/\s/.test(lit) && /[-_/:.]/.test(lit)) {
    return false;
  }
  return true;
}

function extractScriptStringLiteralsForGlossaryLint(scriptCode: string): string[] {
  const out: string[] = [];
  const len = scriptCode.length;

  const scanRange = (startIdx: number, stopAtClosingBrace: boolean): number => {
    let i = startIdx;
    let braceDepth = 0;
    while (i < len) {
      const ch = scriptCode[i]!;
      const next = scriptCode[i + 1];

      // Line comment
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < len && scriptCode[i] !== '\n' && scriptCode[i] !== '\r') i += 1;
        continue;
      }
      // Block comment
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < len && !(scriptCode[i] === '*' && scriptCode[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      // Single or double quoted string
      if (ch === "'" || ch === '"') {
        const quote = ch;
        const prefix = scriptCode.slice(Math.max(0, i - 40), i);
        i += 1;
        let buf = '';
        while (i < len) {
          const c = scriptCode[i]!;
          if (c === '\\') {
            buf += scriptCode[i + 1] ?? '';
            i += 2;
            continue;
          }
          if (c === quote || c === '\n' || c === '\r') {
            i += 1;
            break;
          }
          buf += c;
          i += 1;
        }
        if (isLikelyUserVisibleScriptLiteral(buf, prefix)) {
          out.push(buf.trim());
        }
        continue;
      }
      // Template literal (handles static copy segments + nested ${...} expressions)
      if (ch === '`') {
        const prefix = scriptCode.slice(Math.max(0, i - 40), i);
        i += 1;
        let chunk = '';
        while (i < len) {
          const c = scriptCode[i]!;
          if (c === '\\') {
            chunk += scriptCode[i + 1] ?? '';
            i += 2;
            continue;
          }
          if (c === '`') {
            i += 1;
            break;
          }
          if (c === '$' && scriptCode[i + 1] === '{') {
            const hadTags = /<[a-zA-Z][\s\S]*?>/.test(chunk);
            const cleanChunk = chunk.replace(/<[^>]+>/g, ' ').trim();
            if (cleanChunk && isLikelyUserVisibleScriptLiteral(cleanChunk, prefix, hadTags)) {
              out.push(cleanChunk);
            }
            chunk = '';
            i = scanRange(i + 2, true);
            continue;
          }
          chunk += c;
          i += 1;
        }
        const hadTags = /<[a-zA-Z][\s\S]*?>/.test(chunk);
        const cleanChunk = chunk.replace(/<[^>]+>/g, ' ').trim();
        if (cleanChunk && isLikelyUserVisibleScriptLiteral(cleanChunk, prefix, hadTags)) {
          out.push(cleanChunk);
        }
        continue;
      }
      if (stopAtClosingBrace) {
        if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}') {
          if (braceDepth === 0) {
            return i + 1;
          }
          braceDepth -= 1;
        }
      }
      i += 1;
    }
    return i;
  };

  scanRange(0, false);
  return out;
}

function extractVisibleCopyForGlossaryLint(raw: string, isHtml: boolean): string {
  if (!raw) return '';
  if (!isHtml) return raw;

  // 1. Strip HTML comments FIRST so commented-out attributes or copy never false-fire
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, ' ');

  // 2. Extract user-facing JS string & template literal copy from inline <script> blocks
  const scriptCopyChunks: string[] = [];
  const scriptBlockRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = scriptBlockRe.exec(withoutComments)) !== null) {
    const body = (sm[1] || '').trim();
    if (body) {
      scriptCopyChunks.push(...extractScriptStringLiteralsForGlossaryLint(body));
    }
  }

  // 3. Remove <script> and <style> before scanning HTML attributes & visible DOM/SVG text
  const markupWithoutScriptStyle = withoutComments
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  const attrTexts: string[] = [];
  const visibleAttrRe =
    /\b(?:placeholder|aria-label|aria-description|title|alt|data-tooltip)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let m: RegExpExecArray | null;
  while ((m = visibleAttrRe.exec(markupWithoutScriptStyle)) !== null) {
    const val = (m[1] || m[2] || '').trim();
    if (val) attrTexts.push(val);
  }

  const inputBtnTagRe = /<input\b([^>]*)>/gi;
  let im: RegExpExecArray | null;
  while ((im = inputBtnTagRe.exec(markupWithoutScriptStyle)) !== null) {
    const attrs = im[1] || '';
    if (!/\btype\s*=\s*(?:"(?:button|submit|reset)"|'(?:button|submit|reset)'|(?:button|submit|reset)\b)/i.test(attrs)) {
      continue;
    }
    const valM = /\bvalue\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const val = (valM?.[1] || valM?.[2] || '').trim();
    if (val) attrTexts.push(val);
  }

  const stripped = markupWithoutScriptStyle
    .replace(/<defs\b[^>]*>[\s\S]*?<\/defs>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();

  return [stripped, ...attrTexts, ...scriptCopyChunks].filter(Boolean).join(' \n ');
}

function containsForbiddenGlossaryTerm(visibleText: string, forbiddenRaw: string): boolean {
  const term = (forbiddenRaw || '').trim();
  if (!term || !visibleText) return false;
  // Pure ASCII alphanumeric phrases use word-boundary guards so "bot" / "VIP" never false-match
  // "bottom", "robot", "SVIP", or kebab-case technical slugs like "vip-card" / "bot-avatar",
  // while still matching mixed CJK+English copy like "立即开通VIP会员".
  if (/^[A-Za-z0-9][A-Za-z0-9 _-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(term)) {
    const boundaryClass = term.includes('-') ? '[A-Za-z0-9_]' : '[A-Za-z0-9_-]';
    const re = new RegExp(`(?<!${boundaryClass})${escapeRegExp(term)}(?!${boundaryClass})`, 'i');
    return re.test(visibleText);
  }
  return visibleText.toLowerCase().includes(term.toLowerCase());
}

/**
 * Deterministically audits generated Stage 1 (Brief/ProductGraph), Stage 2 (Sketch labels), or
 * Stage 3 (HTML Prototype) copy against active Tier-1 `glossary` `forbiddenTerms`, returning
 * actionable self-heal warnings with exact preferred replacement terms.
 */
export function lintGlossaryForbiddenTerms(opts: {
  content: string;
  tier1Resources: readonly WorkspaceResourceRecord[];
  isHtml?: boolean;
  locale?: UiLocale;
}): {
  hits: GlossaryViolationHit[];
  warnings: string[];
} {
  const { content, tier1Resources, isHtml = false, locale = 'zh' } = opts;
  const glossaries = tier1Resources.filter(
    (r) => r.metaJson.kind === 'glossary' && r.metaJson.forbiddenTerms.length > 0
  );
  if (!content || glossaries.length === 0) {
    return { hits: [], warnings: [] };
  }

  const visibleText = extractVisibleCopyForGlossaryLint(content, isHtml);
  if (!visibleText) {
    return { hits: [], warnings: [] };
  }

  const hits: GlossaryViolationHit[] = [];
  const preferredPoolByUri = new Map<string, string>();
  const seenKeys = new Set<string>();

  for (const res of glossaries) {
    if (res.metaJson.kind !== 'glossary') continue;
    const fallbackPreferred = res.metaJson.preferredTerms
      .slice(0, 5)
      .map((t) => `"${t.term}"`)
      .join(', ');
    if (fallbackPreferred) {
      preferredPoolByUri.set(res.uri, fallbackPreferred);
    }

    for (const entry of res.metaJson.forbiddenTerms) {
      const forbidden = (entry.forbidden || '').trim();
      if (!forbidden) continue;
      const dedupeKey = `${res.uri}::${forbidden.toLowerCase()}`;
      if (seenKeys.has(dedupeKey)) continue;
      if (containsForbiddenGlossaryTerm(visibleText, forbidden)) {
        seenKeys.add(dedupeKey);
        hits.push({
          glossaryName: res.name,
          glossaryUri: res.uri,
          forbidden,
          replacement: entry.replacement,
          reason: entry.reason,
        });
      }
    }
  }

  if (hits.length === 0) {
    return { hits: [], warnings: [] };
  }

  const warnings = hits.map((h) => {
    const pool = preferredPoolByUri.get(h.glossaryUri);
    if (locale === 'en') {
      const repHint = h.replacement
        ? ` Replace immediately with "${h.replacement}".`
        : pool
          ? ` Replace with preferred glossary terms (${pool}).`
          : '';
      const reasonHint = h.reason ? ` (${h.reason})` : '';
      return `[Brand Glossary Violation — ${h.glossaryName} (${h.glossaryUri})]: Forbidden term "${h.forbidden}" detected in generated copy${reasonHint}.${repHint}`;
    }
    const repHint = h.replacement
      ? ` 请立即替换为规范词「${h.replacement}」。`
      : pool
        ? ` 请替换为品牌词表规范用语（${pool}）。`
        : ' 请立即替换为品牌词表中的规范用语。';
    const reasonHint = h.reason ? `（原因：${h.reason}）` : '';
    return `[品牌术语词表违规 — ${h.glossaryName} (${h.glossaryUri})]：检测到禁用词「${h.forbidden}」${reasonHint}。${repHint}`;
  });

  return { hits, warnings };
}

// ============================================================================
// Bidirectional AI -> Resource Library Authoring, Precipitation & Brand Kits
// ============================================================================

export const SAVE_WORKSPACE_RESOURCE_PARAMETERS = z.object({
  kind: z
    .enum(WORKSPACE_RESOURCE_KINDS as unknown as [string, ...string[]])
    .describe(
      'Resource category to author or precipitate: "glossary" (Markdown/JSON brand terms & forbidden words), "checklist" (Markdown design review items), "skill" (Markdown craft rules), "dataset" (JSON array or CSV with header), "vector" (SVG logo/illustration), "icon-pack" (SVG <symbol> sprite, multiple <svg id="..."> icons, or { viewBox, icons } JSON), "component" (reusable HTML/CSS/JS UI component, auto-tokenized to CSS variables), "motion" (Canvas 2D JS/HTML snippet or Lottie JSON), "template" (Stage 2/3 screen or multi-screen template), "stencil" (Stage 2 Excalidraw wireframe module), or "image"'
    ),
  name: z
    .string()
    .describe('Concise human-readable display name for the resource'),
  slugHint: z
    .string()
    .optional()
    .describe(
      'Optional canonical lowercase ASCII kebab-case slug (e.g. "tea-glossary", "tea-menu", "brand-logo") determining the res://<kind>/<slug> URI'
    ),
  content: z
    .string()
    .optional()
    .describe(
      'UTF-8 resource payload: Markdown for glossary/checklist/skill, JSON or CSV for dataset, <svg> markup for vector/icon-pack, HTML/CSS/JS for component/template, Canvas JS or Lottie JSON for motion, or Excalidraw JSON for stencil. May be omitted when precipitating template/stencil/component directly from the project or a template resource.'
    ),
  darkVariantSvg: z
    .string()
    .optional()
    .describe(
      'Optional paired dark-background <svg> logo markup when kind is "vector" for automatic light/dark polarity switching'
    ),
  dataUrl: z
    .string()
    .optional()
    .describe('Optional data:...;base64,... payload when saving binary/encoded assets'),
  format: z
    .enum(['markdown', 'json', 'csv', 'svg', 'html', 'javascript'])
    .optional()
    .describe('Optional explicit content format hint (e.g. "csv" vs "json" for dataset)'),
  scope: z
    .enum(['workspace', 'project'])
    .optional()
    .describe(
      'Storage scope: "workspace" (default — L2 shared across all workspace projects) or "project" (L1 temporary asset scoped only to the current project)'
    ),
  updateExistingUriOrId: z
    .string()
    .optional()
    .describe(
      'Optional existing res://... URI or resource ID to update in-place as a new version (preserving historical SHA-256 locks)'
    ),
  overwriteBySlug: z
    .boolean()
    .optional()
    .describe(
      'When true and slugHint matches an existing resource of the same kind and scope, updates that resource to a new version instead of suffixing a new slug'
    ),
  precipitateFromProject: z
    .boolean()
    .optional()
    .describe(
      'Set true to precipitate directly from the active project artifacts when content is omitted: packages live Stage 3 screens (or Stage 2 wireframe) for "template", live Stage 2 wireframe elements for "stencil", or target screen/element for "component"'
    ),
  sourceScreenFilePath: z
    .string()
    .optional()
    .describe(
      'Optional Stage 3 screen file path (e.g. "index.html") to precipitate a template or UI component from'
    ),
  sourceTemplateUri: z
    .string()
    .optional()
    .describe(
      'Optional existing res://template/<slug> URI to precipitate a reusable UI component from'
    ),
  sourceOdId: z
    .string()
    .optional()
    .describe(
      'Optional data-od-id or HTML element id inside sourceScreenFilePath / sourceTemplateUri to extract and auto-tokenize when precipitating a "component"'
    ),
  templateStage: z
    .enum(['prototype', 'sketch'])
    .optional()
    .describe(
      'When precipitating kind="template" from the project, selects whether to package Stage 3 HTML screens ("prototype") or Stage 2 wireframe ("sketch")'
    ),
  designSystemSlug: z
    .string()
    .optional()
    .describe(
      'Optional design system slug whose tokens.css should be used when auto-tokenizing hardcoded hex colors in a "component" (defaults to the active project design system)'
    ),
  autoTokenizeColors: z
    .boolean()
    .optional()
    .describe(
      'When true (default for kind="component"), automatically converts matching hardcoded hex colors to semantic CSS variables like var(--bg), var(--surface), var(--fg), var(--accent)'
    ),
  bindToProject: z
    .boolean()
    .optional()
    .describe(
      'When true (default), immediately binds the saved resource onto the active project, pins its SHA-256 into project.resourceLock, and returns refreshed Tier-1 mountedResourceContracts'
    ),
  officialLocked: z
    .boolean()
    .optional()
    .describe(
      'Optional official brand lock flag (workspace owner/admin only; stripped with warning for editor role)'
    ),
  licenseType: z
    .enum(['open-commercial', 'enterprise-licensed', 'internal-demo'])
    .optional()
    .describe('Optional license classification (defaults to "enterprise-licensed")'),
});

export type SaveWorkspaceResourceToolArgs = z.infer<
  typeof SAVE_WORKSPACE_RESOURCE_PARAMETERS
>;

export const SAVE_BRAND_KIT_PARAMETERS = z.object({
  id: z
    .string()
    .optional()
    .describe(
      'Optional existing Brand Kit ID or slug to update in-place. Omit to create a new Brand Kit.'
    ),
  name: z
    .string()
    .describe('Display name of the Workspace Brand Kit'),
  slugHint: z
    .string()
    .optional()
    .describe('Optional canonical lowercase ASCII kebab-case slug hint'),
  description: z
    .string()
    .optional()
    .describe('Concise 1-2 sentence description of the Brand Kit visual identity and included assets'),
  designSystemSlug: z
    .string()
    .optional()
    .describe(
      'Design System slug paired with this Brand Kit (defaults to the active project designSystemSlug when omitted)'
    ),
  resourceUris: z
    .array(z.string())
    .optional()
    .describe(
      'List of res://... URIs (or resource IDs/slugs) to bundle into this Brand Kit. When omitted or when includeProjectBoundResources is true, merges resources currently bound/linked to the active project.'
    ),
  includeProjectBoundResources: z
    .boolean()
    .optional()
    .describe(
      'When true (or when resourceUris is omitted on creation), automatically includes the active project bound resources and active Design System linkedResources'
    ),
  tags: z
    .array(z.string())
    .optional()
    .describe('Optional short classification tags for the Brand Kit'),
  isDefault: z
    .boolean()
    .optional()
    .describe('Set true to mark this Brand Kit as the workspace default Brand Kit for new projects'),
  officialLocked: z
    .boolean()
    .optional()
    .describe(
      'Optional official brand lock flag (workspace owner/admin only; stripped with warning for editor role)'
    ),
  overwriteBySlug: z
    .boolean()
    .optional()
    .describe(
      'When true and slugHint matches an existing Brand Kit slug, updates that Brand Kit in-place'
    ),
  bindToProject: z
    .boolean()
    .optional()
    .describe(
      'When true (default), mounts this Brand Kit onto the active project, applies its designSystemSlug if different, pins all kit resources into project.resourceLock, and returns refreshed Tier-1 mountedResourceContracts'
    ),
});

export type SaveBrandKitToolArgs = z.infer<typeof SAVE_BRAND_KIT_PARAMETERS>;

function canActorManageOfficialLock(actor?: ResourceActorContext | VersionActorInfo): boolean {
  if (!actor || !actor.role) return true; // safe local single-user default
  if (actor.isWorkspaceOwner) return true;
  return (WORKSPACE_ROLE_RANK[actor.role] || 0) >= WORKSPACE_ROLE_RANK.admin;
}

function toResourceActorContext(
  actor?: ResourceActorContext | VersionActorInfo
): ResourceActorContext | undefined {
  if (!actor) return undefined;
  return {
    ...(actor.userId ? { userId: actor.userId } : {}),
    ...(actor.userName ? { userName: actor.userName } : {}),
    ...(actor.role ? { role: actor.role } : {}),
    ...(actor.isWorkspaceOwner !== undefined
      ? { isWorkspaceOwner: actor.isWorkspaceOwner }
      : {}),
  };
}

function stripUriSchemeFromSlugHint(raw: string): string {
  return raw
    .trim()
    .replace(/^res:\/\/[a-z0-9-]+\//i, '')
    .replace(/^kit:\/\//i, '')
    .trim();
}

function normalizeSlugLookup(raw: string): string {
  return stripUriSchemeFromSlugHint(raw)
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,14}$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

async function localizeToolThrownError(err: unknown, locale?: UiLocale): Promise<string> {
  const raw = err instanceof Error ? err.message : String(err);
  if (locale === 'en') {
    await ensureEnglishExactCatalogLoaded().catch(() => undefined);
    return translateUiText(raw, 'en');
  }
  return raw;
}

function migratePromotedResourceUriInProject(
  project: ProjectRecord,
  oldUri: string,
  newUri: string,
  newSha256: string
): void {
  if (!oldUri || !newUri || oldUri === newUri) return;

  if (Array.isArray(project.productGraph.boundResourceUris)) {
    const nextBound = Array.from(
      new Set(
        project.productGraph.boundResourceUris.map((u) => (u === oldUri ? newUri : u))
      )
    );
    project.productGraph.boundResourceUris = nextBound;
  }

  if (project.productGraph.tweaks.customFontDisplayUri === oldUri) {
    project.productGraph.tweaks.customFontDisplayUri = newUri;
  }
  if (project.productGraph.tweaks.customFontBodyUri === oldUri) {
    project.productGraph.tweaks.customFontBodyUri = newUri;
  }

  if (project.resourceLock && oldUri in project.resourceLock) {
    const nextLock = { ...project.resourceLock };
    delete nextLock[oldUri];
    nextLock[newUri] = newSha256;
    project.resourceLock = nextLock;
  }

  if (project.files) {
    for (const [fp, html] of Object.entries(project.files)) {
      if (typeof html === 'string' && html.includes(oldUri)) {
        project.files[fp] = html.split(oldUri).join(newUri);
      }
    }
  }
  if (typeof project.sketchSceneJson === 'string' && project.sketchSceneJson.includes(oldUri)) {
    project.sketchSceneJson = project.sketchSceneJson.split(oldUri).join(newUri);
  }
}

function formatHintToMimeType(
  format?: SaveWorkspaceResourceToolArgs['format'],
  kind?: WorkspaceResourceKind
): string | undefined {
  switch (format) {
    case 'csv':
      return 'text/csv';
    case 'json':
      return 'application/json';
    case 'markdown':
      return 'text/markdown';
    case 'svg':
      return 'image/svg+xml';
    case 'html':
      return 'text/html';
    case 'javascript':
      return 'application/javascript';
    default:
      if (kind === 'vector') return 'image/svg+xml';
      if (kind === 'component') return 'text/html';
      return undefined;
  }
}

const PRECIPITATE_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const HTML5_P_IMPLICIT_CLOSE_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'search',
  'section',
  'table',
  'ul',
]);

const HTML5_TABLE_SECTION_TAGS = new Set(['thead', 'tbody', 'tfoot']);

function shouldHtml5ImplicitlyCloseTopTag(topTag: string, nextOpenTag: string): boolean {
  if (topTag === 'li' && nextOpenTag === 'li') return true;
  if ((topTag === 'dt' || topTag === 'dd') && (nextOpenTag === 'dt' || nextOpenTag === 'dd')) {
    return true;
  }
  if (topTag === 'p' && HTML5_P_IMPLICIT_CLOSE_TAGS.has(nextOpenTag)) return true;
  if (topTag === 'option' && (nextOpenTag === 'option' || nextOpenTag === 'optgroup')) {
    return true;
  }
  if (topTag === 'optgroup' && nextOpenTag === 'optgroup') return true;
  if (
    (topTag === 'td' || topTag === 'th') &&
    (nextOpenTag === 'td' ||
      nextOpenTag === 'th' ||
      nextOpenTag === 'tr' ||
      HTML5_TABLE_SECTION_TAGS.has(nextOpenTag))
  ) {
    return true;
  }
  if (topTag === 'tr' && (nextOpenTag === 'tr' || HTML5_TABLE_SECTION_TAGS.has(nextOpenTag))) {
    return true;
  }
  if (HTML5_TABLE_SECTION_TAGS.has(topTag) && HTML5_TABLE_SECTION_TAGS.has(nextOpenTag)) {
    return true;
  }
  return false;
}

function stripStampedOdIdsFromComponent(html: string): string {
  return html.replace(/\s+data-od-id\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

export function extractHtmlSubtreeByOdIdOrElementId(
  rawHtml: string,
  rawTargetId: string
): string | null {
  const target = rawTargetId.trim().replace(/^#/, '');
  if (!target) return null;

  const readAttr = (rawAttrs: string, attrLower: string): string | null => {
    const attrScanRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrScanRe.exec(rawAttrs)) !== null) {
      if (am[1]!.toLowerCase() === attrLower) {
        return (am[2] ?? am[3] ?? am[4] ?? '').trim();
      }
    }
    return null;
  };

  const tokenRe =
    /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style\s*>|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?\s*(\/?)>/gi;

  const ancestorStack: string[] = [];
  let found: {
    tagLower: string;
    openStart: number;
    openEnd: number;
    isVoid: boolean;
  } | null = null;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(rawHtml)) !== null) {
    const tag = m[2];
    if (!tag) continue;
    const isClose = m[1] === '/';
    const tagLower = tag.toLowerCase();
    const selfClose = m[4] === '/' || PRECIPITATE_VOID_TAGS.has(tagLower);

    if (isClose) {
      if (!PRECIPITATE_VOID_TAGS.has(tagLower)) {
        const idx = ancestorStack.lastIndexOf(tagLower);
        if (idx >= 0) ancestorStack.length = idx;
      }
      continue;
    }

    while (
      ancestorStack.length > 0 &&
      shouldHtml5ImplicitlyCloseTopTag(ancestorStack[ancestorStack.length - 1]!, tagLower)
    ) {
      ancestorStack.pop();
    }

    const attrs = m[3] || '';
    const odId = readAttr(attrs, 'data-od-id');
    const htmlId = readAttr(attrs, 'id');
    if (odId === target || htmlId === target) {
      found = {
        tagLower,
        openStart: m.index,
        openEnd: m.index + m[0].length,
        isVoid: selfClose,
      };
      break;
    }

    if (!selfClose) {
      ancestorStack.push(tagLower);
    }
  }

  if (!found) return null;
  if (found.isVoid) {
    return rawHtml.slice(found.openStart, found.openEnd);
  }

  const stack: string[] = [found.tagLower];
  let sm: RegExpExecArray | null;
  while ((sm = tokenRe.exec(rawHtml)) !== null) {
    const tag = sm[2];
    if (!tag) continue;
    const isClose = sm[1] === '/';
    const tagLower = tag.toLowerCase();
    const selfClose = sm[4] === '/' || PRECIPITATE_VOID_TAGS.has(tagLower);

    if (!isClose) {
      while (
        stack.length > 0 &&
        shouldHtml5ImplicitlyCloseTopTag(stack[stack.length - 1]!, tagLower)
      ) {
        stack.pop();
      }
      if (stack.length === 0) {
        return `${rawHtml.slice(found.openStart, sm.index).trimEnd()}</${found.tagLower}>`;
      }
      if (!selfClose) {
        stack.push(tagLower);
      }
      continue;
    }

    if (PRECIPITATE_VOID_TAGS.has(tagLower)) continue;
    const matchIdx = stack.lastIndexOf(tagLower);
    if (matchIdx === 0) {
      if (stack.length === 1) {
        return rawHtml.slice(found.openStart, sm.index + sm[0].length);
      }
      const unclosedTail = stack
        .slice(1)
        .reverse()
        .map((t) => `</${t}>`)
        .join('');
      return `${rawHtml.slice(found.openStart, sm.index)}${unclosedTail}${sm[0]}`;
    }
    if (matchIdx > 0) {
      stack.length = matchIdx;
      continue;
    }
    // Closing tag matches an outer ancestor enclosing the target element -> close remaining open tags cleanly
    if (ancestorStack.includes(tagLower)) {
      const closingTail = stack
        .slice()
        .reverse()
        .map((t) => `</${t}>`)
        .join('');
      return `${rawHtml.slice(found.openStart, sm.index).trimEnd()}${closingTail}`;
    }
  }

  const eofTail = stack
    .slice()
    .reverse()
    .map((t) => `</${t}>`)
    .join('');
  return `${rawHtml.slice(found.openStart).trimEnd()}${eofTail}`;
}

function extractPrimaryBodyMarkupForComponent(rawHtml: string): string {
  const mainMatch = /<main\b[^>]*>[\s\S]*?<\/main\s*>/i.exec(rawHtml);
  if (mainMatch?.[0]) return mainMatch[0];
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(rawHtml);
  if (bodyMatch?.[1]?.trim()) return bodyMatch[1].trim();
  return rawHtml;
}

function parseLiveExcalidrawElements(
  rawSceneJson: string | undefined,
  selectedIds?: readonly string[]
): Array<Record<string, unknown>> {
  if (!rawSceneJson || !rawSceneJson.trim()) return [];
  try {
    const parsed = JSON.parse(rawSceneJson) as {
      elements?: Array<Record<string, unknown>>;
    };
    const live = (Array.isArray(parsed.elements) ? parsed.elements : []).filter(
      (el) => Boolean(el && typeof el === 'object' && !el.isDeleted)
    );
    if (selectedIds && selectedIds.length > 0) {
      const selSet = new Set(selectedIds);
      const selected = live.filter((el) => typeof el.id === 'string' && selSet.has(el.id));
      if (selected.length > 0) return selected;
    }
    return live;
  } catch {
    return [];
  }
}

export type SaveWorkspaceResourceToolResult =
  | {
      ok: true;
      action: 'created' | 'updated';
      uri: string;
      resource: {
        id: string;
        kind: WorkspaceResourceKind;
        name: string;
        slug: string;
        uri: string;
        scope: 'workspace' | 'project';
        version: number;
        sha256: string;
        officialLocked: boolean;
        hasDarkVariant: boolean;
        licenseType: ResourceLicenseType;
        metaJson: WorkspaceResourceRecord['metaJson'];
      };
      boundToProject: boolean;
      boundResourceUris: string[];
      mountedResourceContracts?: string;
      expandedHtml?: string;
      iconUris?: string[];
      autoTokenizedCssVars?: string[];
      warnings?: string[];
    }
  | {
      ok: false;
      code?: string;
      error: string;
    };

export async function executeSaveWorkspaceResourceTool(opts: {
  args: SaveWorkspaceResourceToolArgs;
  project: ProjectRecord;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
  stage?: StageMode;
  activeFilePath?: string;
  selectedSketchElementIds?: readonly string[];
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  actor?: ResourceActorContext | VersionActorInfo;
  locale?: UiLocale;
  resolveActiveDesignSystem?: () => DesignSystemCatalogItem | null | undefined;
  resolveTokensCss?: (designSystemSlug?: string) => Promise<string | undefined> | string | undefined;
  onResourceSaved?: (saved: WorkspaceResourceRecord, isUpdate: boolean) => void;
}): Promise<SaveWorkspaceResourceToolResult> {
  const {
    args,
    project,
    brandKits,
    stage = 'prototype',
    activeFilePath,
    selectedSketchElementIds,
    brandAssets = [],
    actor,
    locale,
    resolveActiveDesignSystem,
    resolveTokensCss,
    onResourceSaved,
  } = opts;

  const rawKind = (args.kind || '').trim();
  if (!isWorkspaceResourceKind(rawKind)) {
    return {
      ok: false,
      code: 'INVALID_RESOURCE_KIND',
      error: `Unsupported resource kind "${rawKind}". Allowed kinds: ${WORKSPACE_RESOURCE_KINDS.join(', ')}.`,
    };
  }
  const kind: WorkspaceResourceKind = rawKind;
  const cleanName = (args.name || '').trim();
  if (!cleanName) {
    return { ok: false, error: 'Resource "name" is required.' };
  }

  const scope: 'workspace' | 'project' = args.scope === 'project' ? 'project' : 'workspace';
  const targetProjectId = scope === 'project' ? project.id : null;
  const workspaceId = (project.workspaceId || 'ws-demo').trim() || 'ws-demo';
  const actorCtx = toResourceActorContext(actor);

  // Enforce RBAC permissions when an authenticated workspace role is present
  if (actorCtx?.role) {
    const requiredPerm = scope === 'project' ? 'project:write' : 'design_system:write';
    if (
      !hasWorkspacePermission(actorCtx.role, requiredPerm, {
        isWorkspaceOwner: actorCtx.isWorkspaceOwner,
      })
    ) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: `Your workspace role (${actorCtx.role}) does not have permission (${requiredPerm}) to save ${scope}-scoped resources.`,
      };
    }
  }

  const canManageLock = canActorManageOfficialLock(actorCtx);
  const warnings: string[] = [];

  // Pool of latest known resources (combine in-memory with DB lookup if needed)
  let poolResources = [...opts.resources];
  if (poolResources.length === 0) {
    poolResources = await listWorkspaceResources({
      workspaceId,
      projectId: project.id,
    }).catch(() => []);
  }
  const accessible = poolResources.filter((r) => !r.projectId || r.projectId === project.id);

  // 1. Resolve payload (explicit content / dataUrl OR precipitation from project / template)
  let textContent = typeof args.content === 'string' && args.content.trim() ? args.content : undefined;
  const dataUrl = typeof args.dataUrl === 'string' && args.dataUrl.trim() ? args.dataUrl.trim() : undefined;

  if (!textContent && !dataUrl) {
    if (kind === 'template') {
      const liveFiles = project.files || {};
      const liveFileEntries = Object.entries(liveFiles).filter(([, html]) => Boolean(html?.trim()));
      const liveSketchElements = parseLiveExcalidrawElements(project.sketchSceneJson);
      const targetTplStage: 'prototype' | 'sketch' =
        args.templateStage ||
        (stage === 'sketch' && liveSketchElements.length > 0 && !args.sourceScreenFilePath
          ? 'sketch'
          : liveFileEntries.length > 0
            ? 'prototype'
            : 'sketch');

      if (targetTplStage === 'sketch') {
        if (liveSketchElements.length === 0) {
          return {
            ok: false,
            error:
              'Cannot precipitate Stage 2 sketch template: the current project has no wireframe elements on the Sketch canvas. Draw a wireframe first or pass template payload in "content".',
          };
        }
        const deviceTarget =
          project.productGraph.wireframeConfig?.device === 'mobile' ? 'mobile' : 'desktop';
        textContent = JSON.stringify(
          {
            stage: 'sketch',
            deviceTarget,
            sketchSceneJson: project.sketchSceneJson,
          },
          null,
          2
        );
      } else {
        if (liveFileEntries.length === 0) {
          return {
            ok: false,
            error:
              'Cannot precipitate Stage 3 prototype template: the current project has no HTML screens yet. Build a prototype screen first or pass HTML/JSON in "content".',
          };
        }
        const requestedFp = args.sourceScreenFilePath?.trim();
        const selectedEntries = requestedFp
          ? liveFileEntries.filter(
              ([fp]) => fp === requestedFp || fp === `${requestedFp.replace(/\.html$/i, '')}.html`
            )
          : liveFileEntries;
        if (selectedEntries.length === 0) {
          return {
            ok: false,
            error: `Screen "${requestedFp}" not found in current project files (${liveFileEntries.map(([fp]) => fp).join(', ')}).`,
          };
        }
        const cleanFiles: Record<string, string> = {};
        const screensSummary: Array<{ filePath: string; title: string; route?: string }> = [];
        for (const [fp, rawHtml] of selectedEntries) {
          const dehydrated = dehydrateBrandAssetDataUrlsForPrompt(
            dehydrateSandboxRuntimeDomHtml(rawHtml),
            brandAssets
          );
          cleanFiles[fp] = dehydrated;
          const meta = project.productGraph.screens.find((s) => s.filePath === fp);
          screensSummary.push({
            filePath: fp,
            title: meta?.title || fp.replace(/\.html$/i, ''),
          });
        }
        const deviceTarget =
          project.productGraph.wireframeConfig?.device === 'mobile' ? 'mobile' : 'desktop';
        textContent = JSON.stringify(
          {
            stage: 'prototype',
            deviceTarget,
            screens: screensSummary,
            files: cleanFiles,
          },
          null,
          2
        );
      }
    } else if (kind === 'stencil') {
      const elements = parseLiveExcalidrawElements(
        project.sketchSceneJson,
        selectedSketchElementIds
      );
      if (elements.length === 0) {
        return {
          ok: false,
          error:
            'Cannot precipitate Stage 2 wireframe stencil: the current project has no live Excalidraw elements. Draw wireframe modules first or pass Excalidraw JSON in "content".',
        };
      }
      textContent = JSON.stringify(
        {
          type: 'excalidrawlib',
          version: 2,
          source: 'https://hidesign.local',
          libraryItems: [
            {
              id: 'stencil-item-1',
              name: cleanName,
              status: 'published',
              elements,
            },
          ],
        },
        null,
        2
      );
    } else if (kind === 'component') {
      let sourceHtml = '';
      if (args.sourceTemplateUri?.trim()) {
        const tplHit = resolveWorkspaceResourceByUri(args.sourceTemplateUri.trim(), accessible);
        if (!tplHit || tplHit.resource.kind !== 'template') {
          return {
            ok: false,
            error: `Source template "${args.sourceTemplateUri}" was not found or is not a template resource.`,
          };
        }
        const blob = await getCasBlobBuffer(tplHit.resource.sha256).catch(() => null);
        const tplText = (blob ? blob.buffer.toString('utf8') : tplHit.resource.inlinePreviewText || '').trim();
        if (tplText.startsWith('{')) {
          try {
            const parsedTpl = JSON.parse(tplText) as {
              files?: Record<string, string>;
              screens?: Array<{ filePath?: string; html?: string }>;
            };
            const targetFp = args.sourceScreenFilePath?.trim();
            if (targetFp && parsedTpl.files?.[targetFp]) {
              sourceHtml = parsedTpl.files[targetFp]!;
            } else if (parsedTpl.files && Object.values(parsedTpl.files).length > 0) {
              sourceHtml = Object.values(parsedTpl.files)[0] || '';
            } else if (Array.isArray(parsedTpl.screens) && parsedTpl.screens[0]?.html) {
              sourceHtml = parsedTpl.screens[0].html;
            }
          } catch {
            sourceHtml = tplText;
          }
        } else {
          sourceHtml = tplText;
        }
      } else {
        const targetFp =
          args.sourceScreenFilePath?.trim() ||
          activeFilePath ||
          resolveEntryScreenFilePath(project);
        sourceHtml = (targetFp && project.files?.[targetFp]) || '';
      }

      if (!sourceHtml.trim()) {
        return {
          ok: false,
          error:
            'Component "content" is empty and no source screen/template HTML was found to precipitate from. Pass component HTML/CSS/JS in "content" or specify a valid sourceScreenFilePath / sourceTemplateUri.',
        };
      }

      if (args.sourceOdId?.trim()) {
        const extracted = extractHtmlSubtreeByOdIdOrElementId(sourceHtml, args.sourceOdId);
        if (!extracted) {
          return {
            ok: false,
            error: `Element "${args.sourceOdId}" was not found in the source HTML. Pass the component HTML snippet directly in "content" or verify the element id / data-od-id.`,
          };
        }
        textContent = dehydrateBrandAssetDataUrlsForPrompt(
          dehydrateSandboxRuntimeDomHtml(extracted),
          brandAssets
        );
      } else {
        const cleanSource = dehydrateBrandAssetDataUrlsForPrompt(
          dehydrateSandboxRuntimeDomHtml(sourceHtml),
          brandAssets
        );
        textContent = extractPrimaryBodyMarkupForComponent(cleanSource);
      }
    } else if (kind === 'font' || kind === 'audio' || kind === 'video-loop' || kind === 'spritesheet') {
      return {
        ok: false,
        error: `Binary resource kind "${kind}" requires a valid Base64 "dataUrl" payload (or upload via the Resource Library).`,
      };
    } else {
      return {
        ok: false,
        error: `Non-empty "content" is required when saving a "${kind}" resource.`,
      };
    }
  }

  // 2. Clean & auto-tokenize component HTML against active Design System tokens.css
  let autoTokenizedCssVars: string[] = [];
  if (kind === 'component' && textContent) {
    textContent = stripStampedOdIdsFromComponent(
      dehydrateBrandAssetDataUrlsForPrompt(dehydrateSandboxRuntimeDomHtml(textContent), brandAssets)
    ).trim();
    if (args.autoTokenizeColors !== false && resolveTokensCss) {
      const targetDsSlug =
        args.designSystemSlug?.trim() || project.productGraph.designSystemSlug;
      const tokensCss = await Promise.resolve(resolveTokensCss(targetDsSlug)).catch(
        () => undefined
      );
      if (tokensCss && tokensCss.trim()) {
        const tokenized = tokenizeHtmlColorsAgainstTokensCss(textContent, tokensCss);
        textContent = tokenized.tokenizedHtml;
        autoTokenizedCssVars = tokenized.consumedTokens;
      }
    }
  } else if (kind === 'template' && textContent && !textContent.trim().startsWith('{')) {
    textContent = dehydrateBrandAssetDataUrlsForPrompt(
      dehydrateSandboxRuntimeDomHtml(textContent),
      brandAssets
    ).trim();
  }

  // 3. Locate existing resource if updating in-place
  let existingMatch: WorkspaceResourceRecord | undefined;
  if (args.updateExistingUriOrId?.trim()) {
    const q = args.updateExistingUriOrId.trim();
    const byId = accessible.find(
      (r) => r.id === q || r.uri.toLowerCase() === q.toLowerCase()
    );
    const byUri = !byId ? resolveWorkspaceResourceByUri(q, accessible)?.resource : undefined;
    existingMatch = byId || byUri;
    if (!existingMatch) {
      return {
        ok: false,
        code: 'RESOURCE_NOT_FOUND',
        error: `Target resource "${q}" not found in workspace or project library.`,
      };
    }
    if (existingMatch.kind !== kind) {
      return {
        ok: false,
        error: `Target resource "${existingMatch.uri}" has kind "${existingMatch.kind}" and cannot be overwritten as kind "${kind}".`,
      };
    }
    if (args.scope === 'project' && !existingMatch.projectId) {
      return {
        ok: false,
        code: 'SCOPE_MISMATCH',
        error: `Target resource "${existingMatch.uri}" is a shared workspace-scoped resource and cannot be overwritten under scope="project". Omit updateExistingUriOrId to save a project-scoped variant, or set scope="workspace" to update the shared resource.`,
      };
    }
  } else if (args.overwriteBySlug && args.slugHint?.trim()) {
    const cleanSlug = normalizeSlugLookup(args.slugHint);
    if (cleanSlug) {
      existingMatch = accessible.find(
        (r) =>
          r.kind === kind &&
          (r.projectId || null) === targetProjectId &&
          r.slug.toLowerCase() === cleanSlug
      );
    }
  }

  // 4. Enforce Official-Lock governance strictly matching /api/resources RBAC
  if (existingMatch && existingMatch.officialLocked && !canManageLock) {
    return {
      ok: false,
      code: 'OFFICIAL_LOCKED',
      error: `Resource "${existingMatch.name}" (${existingMatch.uri}) is Official Locked and can only be modified by a workspace owner or admin. Omit updateExistingUriOrId / overwriteBySlug and pass a distinct slugHint (or scope: "project") to save an unlocked variant instead.`,
    };
  }

  let effectiveOfficialLocked: boolean | undefined = args.officialLocked;
  if (args.officialLocked === true && !canManageLock) {
    effectiveOfficialLocked = existingMatch ? undefined : false;
    warnings.push(
      'Only workspace owners or admins can mark resources as Official Locked (officialLocked=true); saved as an unlocked resource instead.'
    );
  } else if (args.officialLocked === false && existingMatch && !canManageLock) {
    effectiveOfficialLocked = undefined;
  }

  const licenseType: ResourceLicenseType = normalizeResourceLicenseType(
    args.licenseType || existingMatch?.licenseType || 'enterprise-licensed'
  );
  const mimeTypeHint = formatHintToMimeType(args.format, kind);
  const darkVariantBuffer =
    kind === 'vector' && typeof args.darkVariantSvg === 'string' && args.darkVariantSvg.trim()
      ? Buffer.from(args.darkVariantSvg.trim(), 'utf8')
      : undefined;
  const cleanSlugHintArg = args.slugHint?.trim()
    ? stripUriSchemeFromSlugHint(args.slugHint)
    : undefined;

  // 5. Persist into Content-Addressed Storage + DB
  let savedResource: WorkspaceResourceRecord;
  const isUpdate = Boolean(existingMatch);
  const prevExistingUri = existingMatch?.uri;
  try {
    if (existingMatch) {
      savedResource = await updateWorkspaceResource({
        id: existingMatch.id,
        workspaceId,
        name: cleanName,
        ...(effectiveOfficialLocked !== undefined
          ? { officialLocked: effectiveOfficialLocked }
          : {}),
        ...(scope === 'workspace' && existingMatch.projectId
          ? { promoteToWorkspace: true }
          : {}),
        licenseType,
        ...(textContent !== undefined ? { textContent } : {}),
        ...(dataUrl !== undefined ? { dataUrl } : {}),
        ...(mimeTypeHint ? { mimeTypeHint } : {}),
        ...(darkVariantBuffer ? { darkVariantBuffer } : {}),
        actor: actorCtx,
      });
    } else {
      savedResource = await createWorkspaceResource({
        workspaceId,
        projectId: targetProjectId,
        kind,
        name: cleanName,
        ...(cleanSlugHintArg ? { slugHint: cleanSlugHintArg } : {}),
        ...(textContent !== undefined ? { textContent } : {}),
        ...(dataUrl !== undefined ? { dataUrl } : {}),
        ...(mimeTypeHint ? { mimeTypeHint } : {}),
        ...(darkVariantBuffer ? { darkVariantBuffer } : {}),
        officialLocked: Boolean(effectiveOfficialLocked),
        licenseType,
        actor: actorCtx,
      });
    }
  } catch (err) {
    const localizedMsg = await localizeToolThrownError(err, locale);
    if (err instanceof ResourceActionError) {
      return { ok: false, code: err.code, error: localizedMsg };
    }
    return {
      ok: false,
      error: localizedMsg,
    };
  }

  if (prevExistingUri && prevExistingUri !== savedResource.uri) {
    migratePromotedResourceUriInProject(
      project,
      prevExistingUri,
      savedResource.uri,
      savedResource.sha256
    );
  }

  // 6. Synchronously update caller in-memory workspaceResources & optionally bind to active project
  onResourceSaved?.(savedResource, isUpdate);
  const nextResourcesPool = [
    savedResource,
    ...poolResources.filter((r) => r.id !== savedResource.id),
  ];

  const shouldBind = args.bindToProject !== false;
  if (shouldBind) {
    const boundSet = new Set<string>(project.productGraph.boundResourceUris || []);
    boundSet.add(savedResource.uri);
    project.productGraph.boundResourceUris = Array.from(boundSet);
    pinResourcesIntoProjectLock(project, [savedResource]);
    project.resourceLock = {
      ...(project.resourceLock || {}),
      [savedResource.uri]: savedResource.sha256,
    };
  }

  const activeDsItem = resolveActiveDesignSystem?.() || null;
  const refreshedPrompt = buildProgressiveResourceAgentPrompt({
    project,
    stage,
    resources: nextResourcesPool,
    brandKits,
    activeDesignSystem: activeDsItem,
  });
  const mountedResourceContracts = [
    refreshedPrompt.tier1Prompt,
    refreshedPrompt.reviewChecklistPrompt,
  ]
    .filter(Boolean)
    .join('\n\n');

  const hasDarkVariant = Boolean(
    (savedResource.metaJson.kind === 'vector' && savedResource.metaJson.hasDarkVariant) ||
      savedResource.darkVariantSha256
  );

  let expandedHtml: string | undefined;
  if (savedResource.kind === 'component') {
    let compHtml = savedResource.inlinePreviewText || '';
    if (!compHtml) {
      const casBlob = await getCasBlobBuffer(savedResource.sha256).catch(() => null);
      compHtml = casBlob ? casBlob.buffer.toString('utf8') : textContent || '';
    }
    if (compHtml) {
      expandedHtml = expandComponentResourceForCanvas(savedResource, compHtml);
    }
  }

  let iconUris: string[] | undefined;
  if (savedResource.metaJson.kind === 'icon-pack') {
    iconUris = savedResource.metaJson.iconNames.map((n) =>
      buildIconPackSymbolUri(savedResource.slug, n)
    );
  }

  return {
    ok: true,
    action: isUpdate ? 'updated' : 'created',
    uri: savedResource.uri,
    resource: {
      id: savedResource.id,
      kind: savedResource.kind,
      name: savedResource.name,
      slug: savedResource.slug,
      uri: savedResource.uri,
      scope: savedResource.projectId ? 'project' : 'workspace',
      version: savedResource.version,
      sha256: savedResource.sha256,
      officialLocked: Boolean(savedResource.officialLocked),
      hasDarkVariant,
      licenseType: savedResource.licenseType,
      metaJson: savedResource.metaJson,
    },
    boundToProject: shouldBind,
    boundResourceUris: [...(project.productGraph.boundResourceUris || [])],
    ...(mountedResourceContracts ? { mountedResourceContracts } : {}),
    ...(expandedHtml ? { expandedHtml } : {}),
    ...(iconUris ? { iconUris } : {}),
    ...(autoTokenizedCssVars.length > 0 ? { autoTokenizedCssVars } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export type SaveBrandKitToolResult =
  | {
      ok: true;
      action: 'created' | 'updated';
      brandKit: WorkspaceBrandKitRecord;
      boundToProject: boolean;
      boundResourceUris: string[];
      mountedResourceContracts?: string;
      appliedDesignSystemTokensCss?: string;
      warnings?: string[];
    }
  | {
      ok: false;
      code?: string;
      error: string;
    };

export async function executeSaveBrandKitTool(opts: {
  args: SaveBrandKitToolArgs;
  project: ProjectRecord;
  resources: readonly WorkspaceResourceRecord[];
  brandKits: readonly WorkspaceBrandKitRecord[];
  stage?: StageMode;
  actor?: ResourceActorContext | VersionActorInfo;
  locale?: UiLocale;
  availableDesignSystems?: readonly DesignSystemCatalogItem[];
  resolveActiveDesignSystem?: () => DesignSystemCatalogItem | null | undefined;
  onSwitchDesignSystemSlug?: (nextDsSlug: string) => void;
  onBrandKitSaved?: (
    savedKit: WorkspaceBrandKitRecord,
    isUpdate: boolean,
    promotedResources: WorkspaceResourceRecord[]
  ) => void;
}): Promise<SaveBrandKitToolResult> {
  const {
    args,
    project,
    stage = 'prototype',
    actor,
    locale,
    availableDesignSystems,
    resolveActiveDesignSystem,
    onSwitchDesignSystemSlug,
    onBrandKitSaved,
  } = opts;

  const cleanName = (args.name || '').trim();
  if (!cleanName) {
    return { ok: false, error: 'Brand Kit "name" is required.' };
  }

  const workspaceId = (project.workspaceId || 'ws-demo').trim() || 'ws-demo';
  const actorCtx = toResourceActorContext(actor);

  if (actorCtx?.role) {
    if (
      !hasWorkspacePermission(actorCtx.role, 'design_system:write', {
        isWorkspaceOwner: actorCtx.isWorkspaceOwner,
      })
    ) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: `Your workspace role (${actorCtx.role}) does not have permission (design_system:write) to create or modify Workspace Brand Kits.`,
      };
    }
  }

  const canManageLock = canActorManageOfficialLock(actorCtx);
  const warnings: string[] = [];

  let poolResources = [...opts.resources];
  if (poolResources.length === 0) {
    poolResources = await listWorkspaceResources({
      workspaceId,
      projectId: project.id,
    }).catch(() => []);
  }
  let poolBrandKits = [...opts.brandKits];
  if (poolBrandKits.length === 0) {
    poolBrandKits = await listWorkspaceBrandKits(workspaceId).catch(() => []);
  }

  // 1. Locate existing Brand Kit if updating
  let existingKit: WorkspaceBrandKitRecord | undefined;
  if (args.id?.trim()) {
    const q = args.id.trim();
    existingKit = poolBrandKits.find(
      (k) => k.id === q || k.slug.toLowerCase() === q.toLowerCase()
    );
    if (!existingKit) {
      return {
        ok: false,
        code: 'KIT_NOT_FOUND',
        error: `Brand Kit "${q}" not found. Omit "id" to create a new Brand Kit.`,
      };
    }
  } else if (args.overwriteBySlug && args.slugHint?.trim()) {
    const cleanSlug = normalizeSlugLookup(args.slugHint);
    if (cleanSlug) {
      existingKit = poolBrandKits.find((k) => k.slug.toLowerCase() === cleanSlug);
    }
  }

  // 2. Enforce Official-Lock governance strictly matching /api/resources/kits RBAC
  if (existingKit && existingKit.officialLocked && !canManageLock) {
    return {
      ok: false,
      code: 'OFFICIAL_LOCKED',
      error: `Brand Kit "${existingKit.name}" (id=${existingKit.id}) is Official Locked and can only be modified by a workspace owner or admin. Omit id / overwriteBySlug and pass a distinct name or slugHint to create an unlocked Brand Kit variant instead.`,
    };
  }

  let effectiveOfficialLocked: boolean | undefined = args.officialLocked;
  if (args.officialLocked === true && !canManageLock) {
    effectiveOfficialLocked = existingKit ? undefined : false;
    warnings.push(
      'Only workspace owners or admins can mark Brand Kits as Official Locked (officialLocked=true); saved without official lock.'
    );
  } else if (args.officialLocked === false && existingKit && !canManageLock) {
    effectiveOfficialLocked = undefined;
  }

  let effectiveIsDefault: boolean | undefined = args.isDefault;
  if (args.isDefault === true && !canManageLock) {
    const lockedDefault = poolBrandKits.find(
      (k) => k.id !== existingKit?.id && !k.deprecated && k.isDefault && k.officialLocked
    );
    if (lockedDefault) {
      effectiveIsDefault = false;
      warnings.push(
        `Workspace default Brand Kit "${lockedDefault.name}" is Official Locked and can only be replaced by a workspace owner or admin; saved Brand Kit as non-default.`
      );
    }
  }

  // 3. Validate & resolve designSystemSlug
  let resolvedDsSlug: string | undefined;
  if (args.designSystemSlug?.trim()) {
    const rawDs = args.designSystemSlug.trim();
    if (availableDesignSystems && availableDesignSystems.length > 0) {
      const matchedDs = availableDesignSystems.find(
        (d) =>
          d.slug.toLowerCase() === rawDs.toLowerCase() ||
          d.name.trim().toLowerCase() === rawDs.toLowerCase()
      );
      if (!matchedDs) {
        const suggestions = availableDesignSystems
          .slice(0, 12)
          .map((d) => d.slug)
          .join(', ');
        return {
          ok: false,
          error: `Unknown designSystemSlug "${rawDs}". Pick a valid design system slug (${suggestions}) or create one via create_design_system first.`,
        };
      }
      resolvedDsSlug = matchedDs.slug;
    } else {
      resolvedDsSlug = rawDs;
    }
  } else if (!existingKit) {
    resolvedDsSlug = project.productGraph.designSystemSlug;
  }

  // 4. Resolve & canonicalize resourceUris (auto-promoting project-scoped L1 assets to workspace L2)
  const accessible = poolResources.filter((r) => !r.projectId || r.projectId === project.id);
  const activePool = accessible.filter((r) => !r.deprecated);
  const candidateUris: string[] = [...(args.resourceUris || [])];
  const shouldIncludeBound =
    args.includeProjectBoundResources === true ||
    (args.resourceUris === undefined && !existingKit);

  if (shouldIncludeBound) {
    for (const u of project.productGraph.boundResourceUris || []) {
      candidateUris.push(u);
    }
    const activeDs = resolveActiveDesignSystem?.();
    const lr = activeDs?.linkedResources;
    if (lr) {
      if (lr.fontDisplayUri) candidateUris.push(lr.fontDisplayUri);
      if (lr.fontBodyUri) candidateUris.push(lr.fontBodyUri);
      if (lr.fontMonoUri) candidateUris.push(lr.fontMonoUri);
      if (lr.logoUri) candidateUris.push(lr.logoUri);
      for (const packUri of lr.iconPackUris || []) candidateUris.push(packUri);
    }
  }

  const resolvedUris: string[] = [];
  const resolvedRecords: WorkspaceResourceRecord[] = [];
  const promotedResources: WorkspaceResourceRecord[] = [];
  const seenResIds = new Set<string>();

  if (args.resourceUris !== undefined || shouldIncludeBound) {
    for (const rawCandidate of candidateUris) {
      const trimmed = (rawCandidate || '').trim();
      if (!trimmed) continue;
      const byId = accessible.find((r) => r.id === trimmed || r.slug === trimmed);
      const hit = byId ? { resource: byId } : resolveWorkspaceResourceByUri(trimmed, accessible);
      if (!hit) {
        const suggestions = suggestClosestResourceUris(trimmed, activePool);
        warnings.push(
          `Resource "${trimmed}" was not found and skipped.${
            suggestions.length > 0 ? ` Closest available URIs: ${suggestions.join(', ')}.` : ''
          }`
        );
        continue;
      }
      let targetRes = hit.resource;
      if (targetRes.deprecated && !(existingKit?.resourceUris || []).includes(targetRes.uri)) {
        warnings.push(
          `Resource "${targetRes.uri}" ("${targetRes.name}") is deprecated and skipped.`
        );
        continue;
      }
      if (seenResIds.has(targetRes.id)) continue;
      seenResIds.add(targetRes.id);

      // Promote L1 project-temp resources to L2 workspace shared so the Brand Kit works across all workspace projects
      if (targetRes.projectId) {
        const oldUri = targetRes.uri;
        try {
          const promoted = await updateWorkspaceResource({
            id: targetRes.id,
            workspaceId,
            promoteToWorkspace: true,
            actor: actorCtx,
          });
          if (promoted.uri !== oldUri) {
            migratePromotedResourceUriInProject(
              project,
              oldUri,
              promoted.uri,
              promoted.sha256
            );
          }
          targetRes = promoted;
          promotedResources.push(promoted);
        } catch (promErr) {
          const reason = await localizeToolThrownError(promErr, locale);
          warnings.push(
            `Project-scoped resource "${targetRes.uri}" ("${targetRes.name}") could not be promoted to workspace scope (${reason}) and was omitted from the shared Workspace Brand Kit.`
          );
          continue;
        }
      }
      resolvedUris.push(targetRes.uri);
      resolvedRecords.push(targetRes);
    }
  } else if (existingKit) {
    resolvedUris.push(...existingKit.resourceUris);
  }

  // 5. Persist Workspace Brand Kit
  const isUpdate = Boolean(existingKit);
  const cleanKitSlugHint = args.slugHint?.trim()
    ? stripUriSchemeFromSlugHint(args.slugHint)
    : undefined;
  let savedKit: WorkspaceBrandKitRecord;
  try {
    savedKit = await upsertWorkspaceBrandKit({
      ...(existingKit ? { id: existingKit.id } : {}),
      workspaceId,
      name: cleanName,
      ...(cleanKitSlugHint ? { slugHint: cleanKitSlugHint } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(resolvedDsSlug !== undefined ? { designSystemSlug: resolvedDsSlug } : {}),
      resourceUris: resolvedUris,
      ...(args.tags ? { tags: args.tags } : {}),
      ...(effectiveIsDefault !== undefined ? { isDefault: effectiveIsDefault } : {}),
      ...(effectiveOfficialLocked !== undefined
        ? { officialLocked: effectiveOfficialLocked }
        : {}),
      actor: actorCtx,
    });
  } catch (err) {
    const localizedMsg = await localizeToolThrownError(err, locale);
    if (err instanceof ResourceActionError) {
      return { ok: false, code: err.code, error: localizedMsg };
    }
    return {
      ok: false,
      error: localizedMsg,
    };
  }

  // 6. Synchronously update caller in-memory pools & mount onto active project when bindToProject !== false
  onBrandKitSaved?.(savedKit, isUpdate, promotedResources);

  const promotedById = new Map(promotedResources.map((r) => [r.id, r]));
  const nextResourcesPool = poolResources.map((r) => promotedById.get(r.id) || r);
  for (const pr of promotedResources) {
    if (!nextResourcesPool.some((r) => r.id === pr.id)) {
      nextResourcesPool.unshift(pr);
    }
  }
  const nextBrandKitsPool = [
    savedKit,
    ...poolBrandKits
      .filter((k) => k.id !== savedKit.id)
      .map((k) => (savedKit.isDefault ? { ...k, isDefault: false } : k)),
  ];

  const shouldBind = args.bindToProject !== false;
  let mountedResourceContracts: string | undefined;
  if (shouldBind) {
    const bindRes = executeBindProjectResourcesTool({
      args: {
        brandKitId: savedKit.id,
        applyBrandKitDesignSystem: true,
      },
      project,
      resources: nextResourcesPool,
      brandKits: nextBrandKitsPool,
      stage,
      resolveActiveDesignSystem,
      onSwitchDesignSystemSlug,
    });
    if (bindRes.ok) {
      mountedResourceContracts = bindRes.mountedResourceContracts;
      if (bindRes.warnings?.length) {
        warnings.push(...bindRes.warnings);
      }
    }
    // Ensure latest SHA-256 locks for all bundled kit resources
    for (const rec of resolvedRecords) {
      project.resourceLock = {
        ...(project.resourceLock || {}),
        [rec.uri]: rec.sha256,
      };
    }
  }

  return {
    ok: true,
    action: isUpdate ? 'updated' : 'created',
    brandKit: savedKit,
    boundToProject: shouldBind,
    boundResourceUris: [...(project.productGraph.boundResourceUris || [])],
    ...(mountedResourceContracts ? { mountedResourceContracts } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

#!/usr/bin/env node
/**
 * Curated extraction script: copies selected Apache-2.0 design systems,
 * wireframe/prototype templates, and functional design skills from ./open-design
 * into ./assets while stripping multi-language bloat and generating a fast index.json.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const cliSourceIdx = process.argv.indexOf('--source');
const SOURCE_ROOT = path.resolve(
  (cliSourceIdx >= 0 && process.argv[cliSourceIdx + 1]) ||
    process.env.OPEN_DESIGN_SOURCE_DIR ||
    path.join(ROOT, 'open-design')
);
const ASSETS_ROOT = path.join(ROOT, 'assets');

const SELECTED_DESIGN_SYSTEMS = [
  // Top 20: balanced mix of dark themes, crisp light/cool tools, and warm editorial/expressive specs
  // ('claude' stays #1 as the default selected slug for new projects / home hero)
  'claude',
  'vercel',
  'spotify',
  'stripe',
  'raycast',
  'apple',
  'framer',
  'notion',
  'supabase',
  'github',
  'editorial',
  'discord',
  'airbnb',
  'bento',
  'shopify',
  'openai',
  'figma',
  'clickhouse',
  'duolingo',
  'brutalism',
  // Additional 15 built-in specs (21–35)
  'cursor',
  'coinbase',
  'slack',
  'minimal',
  'clean',
  'glassmorphism',
  'arc',
  'airtable',
  'cal',
  'cohere',
  'cloudflare-kumo',
  'ant',
  'atelier-zero',
  'claymorphism',
  'elevenlabs',
];

const UNIFIED_CATEGORY_BY_SLUG = {
  claude: 'AI 与开发',
  openai: 'AI 与开发',
  cohere: 'AI 与开发',
  elevenlabs: 'AI 与开发',
  vercel: 'AI 与开发',
  raycast: 'AI 与开发',
  github: 'AI 与开发',
  cursor: 'AI 与开发',
  'cloudflare-kumo': 'AI 与开发',
  supabase: 'AI 与开发',
  clickhouse: 'AI 与开发',
  notion: '效率与企业',
  slack: '效率与企业',
  discord: '效率与企业',
  cal: '效率与企业',
  arc: '效率与企业',
  airtable: '效率与企业',
  ant: '效率与企业',
  stripe: '金融与商业',
  coinbase: '金融与商业',
  airbnb: '金融与商业',
  shopify: '金融与商业',
  spotify: '消费与内容',
  apple: '消费与内容',
  duolingo: '消费与内容',
  figma: '设计与出版',
  framer: '设计与出版',
  editorial: '设计与出版',
  'atelier-zero': '设计与出版',
  minimal: '极简与结构',
  clean: '极简与结构',
  bento: '极简与结构',
  glassmorphism: '质感与先锋',
  claymorphism: '质感与先锋',
  brutalism: '质感与先锋',
};

const DESIGN_SYSTEM_FILES = [
  'manifest.json',
  'DESIGN.md',
  'tokens.css',
  'components.html',
  'LICENSE',
];

const SELECTED_TEMPLATES = [
  // Stage 2: Wireframe / Sketch templates (pure visual styles)
  'wireframe-sketch',
  'wireframe-greybox',
  'wireframe-annotated',
  // Stage 3: Domain-neutral HTML5 Web Prototype template
  'web-prototype',
];

const SELECTED_SKILLS = [
  'frontend-design',
  'impeccable-design-polish',
];

const SELECTED_CRAFT = [
  'anti-ai-slop.md',
  'typography.md',
  'color.md',
  'state-coverage.md',
  'animation-discipline.md',
  'accessibility-baseline.md',
];

/**
 * Curated HiDesign files intentionally tailored beyond upstream open-design.
 * Preserved by default so re-running `npm run extract:assets` never silently
 * reverts domain-neutral contracts unless `--force-overwrite-curated` is passed.
 */
const CURATED_PRESERVE_REL_PATHS = new Set([
  'templates/wireframe-sketch/SKILL.md',
  'templates/wireframe-greybox/SKILL.md',
  'templates/wireframe-annotated/SKILL.md',
  'templates/web-prototype/SKILL.md',
  'skills/frontend-design/SKILL.md',
  'skills/impeccable-design-polish/SKILL.md',
  'craft/anti-ai-slop.md',
  'craft/typography.md',
  'craft/color.md',
  'craft/animation-discipline.md',
  'craft/accessibility-baseline.md',
]);

const FORCE_OVERWRITE_CURATED = process.argv.includes('--force-overwrite-curated');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyFileRespectingCurated(srcPath, destPath) {
  const rel = path.relative(ASSETS_ROOT, destPath).split(path.sep).join('/');
  if (!FORCE_OVERWRITE_CURATED && CURATED_PRESERVE_REL_PATHS.has(rel) && fs.existsSync(destPath)) {
    return;
  }
  fs.copyFileSync(srcPath, destPath);
}

function copyDirRecursive(src, dest, skipPatterns = []) {
  if (!fs.existsSync(src)) return 0;
  ensureDir(dest);
  let count = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipPatterns.some((re) => re.test(entry.name))) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      count += copyDirRecursive(srcPath, destPath, skipPatterns);
    } else if (entry.isFile()) {
      copyFileRespectingCurated(srcPath, destPath);
      count += 1;
    }
  }
  return count;
}

function extractColorFromCss(cssText) {
  const accentMatch =
    cssText.match(/--(?:accent|primary|brand|color-accent|color-primary)[^:]*:\s*(#[0-9a-fA-F]{3,8})/i) ||
    cssText.match(/#[0-9a-fA-F]{6}/);
  const bgMatch = cssText.match(/--(?:bg|background|surface|color-bg)[^:]*:\s*(#[0-9a-fA-F]{3,8})/i);
  const inkMatch = cssText.match(/--(?:fg|foreground|text|ink|color-text)[^:]*:\s*(#[0-9a-fA-F]{3,8})/i);
  return {
    accent: accentMatch?.[1] || accentMatch?.[0] || '#202020',
    bg: bgMatch?.[1] || '#FFFFFF',
    ink: inkMatch?.[1] || '#18181B',
  };
}

function extractDescriptionFromDesignMd(designMdText) {
  if (!designMdText) return '';
  const cleaned = designMdText.replace(/^---[\s\S]*?---\s*/, '');
  const lines = cleaned.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('>') || line.startsWith('-') || line.startsWith('*') || line.startsWith('|') || line.startsWith('```')) {
      continue;
    }
    const plain = line
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    if (plain.length >= 20) {
      return plain.slice(0, 220);
    }
  }
  return '';
}

function main() {
  if (!fs.existsSync(SOURCE_ROOT)) {
    console.error(`Missing upstream open-design checkout at ${SOURCE_ROOT}`);
    console.error(
      'Hint: clone upstream temporarily or pass --source <dir> / OPEN_DESIGN_SOURCE_DIR:\n' +
        '  git clone --depth 1 --branch v0.27.3 https://github.com/nexu-io/open-design.git open-design'
    );
    process.exit(1);
  }

  // Copy upstream Apache-2.0 LICENSE to root if not present
  const upstreamLicense = path.join(SOURCE_ROOT, 'LICENSE');
  if (fs.existsSync(upstreamLicense)) {
    fs.copyFileSync(upstreamLicense, path.join(ROOT, 'LICENSE'));
  }

  // 1. Design Systems
  const dsOutRoot = path.join(ASSETS_ROOT, 'design-systems');
  ensureDir(dsOutRoot);
  const designSystemsCatalog = [];

  for (const slug of SELECTED_DESIGN_SYSTEMS) {
    const srcDir = path.join(SOURCE_ROOT, 'design-systems', slug);
    if (!fs.existsSync(srcDir)) continue;
    const destDir = path.join(dsOutRoot, slug);
    ensureDir(destDir);

    const copiedFiles = [];
    for (const file of DESIGN_SYSTEM_FILES) {
      const fSrc = path.join(srcDir, file);
      if (fs.existsSync(fSrc)) {
        fs.copyFileSync(fSrc, path.join(destDir, file));
        copiedFiles.push(file);
      }
    }

    let manifest = { id: slug, name: slug, category: 'General', description: '' };
    const manifestPath = path.join(destDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = { ...manifest, ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')) };
      } catch {
        // ignore malformed manifest
      }
    }

    const designMdPath = path.join(destDir, 'DESIGN.md');
    const designMdText = fs.existsSync(designMdPath) ? fs.readFileSync(designMdPath, 'utf8') : '';
    const rawDesc = String(manifest.description || '').trim();
    const effectiveDesc =
      !rawDesc || /^Bundled\s+OpenDesign\s+package\b/i.test(rawDesc)
        ? extractDescriptionFromDesignMd(designMdText) || rawDesc
        : rawDesc;
    if (effectiveDesc && effectiveDesc !== manifest.description && fs.existsSync(manifestPath)) {
      manifest.description = effectiveDesc;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    }

    const tokensPath = path.join(destDir, 'tokens.css');
    const tokensCss = fs.existsSync(tokensPath) ? fs.readFileSync(tokensPath, 'utf8') : '';
    const swatch = extractColorFromCss(tokensCss);

    designSystemsCatalog.push({
      id: manifest.id || slug,
      slug,
      name: manifest.name || slug,
      category: UNIFIED_CATEGORY_BY_SLUG[slug] || manifest.category || '品牌定制',
      description: effectiveDesc,
      swatch,
      files: copiedFiles,
      hasComponentsHtml: copiedFiles.includes('components.html'),
    });
  }

  // 2. Templates (Wireframe + Prototype)
  const tplOutRoot = path.join(ASSETS_ROOT, 'templates');
  ensureDir(tplOutRoot);
  const templatesCatalog = [];

  for (const slug of SELECTED_TEMPLATES) {
    const srcDir = path.join(SOURCE_ROOT, 'design-templates', slug);
    if (!fs.existsSync(srcDir)) continue;
    const destDir = path.join(tplOutRoot, slug);
    const stage = slug.startsWith('wireframe-') ? 'sketch' : 'prototype';
    const skipPatterns =
      stage === 'sketch'
        ? [/\.png$/i, /\.jpg$/i, /\.mp4$/i, /^example\.html$/i]
        : [/\.png$/i, /\.jpg$/i, /\.mp4$/i, /^example\.html$/i, /^assets$/i, /^references$/i];
    const fileCount = copyDirRecursive(srcDir, destDir, skipPatterns);
    templatesCatalog.push({
      id: slug,
      name: slug
        .split('-')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' '),
      stage,
      fileCount,
    });
  }

  // 3. Skills
  const skillsOutRoot = path.join(ASSETS_ROOT, 'skills');
  ensureDir(skillsOutRoot);
  const skillsCatalog = [];

  for (const slug of SELECTED_SKILLS) {
    const srcDir = path.join(SOURCE_ROOT, 'skills', slug);
    if (!fs.existsSync(srcDir)) continue;
    const destDir = path.join(skillsOutRoot, slug);
    const fileCount = copyDirRecursive(srcDir, destDir, [/\.png$/i, /\.jpg$/i, /\.mp4$/i]);

    skillsCatalog.push({
      id: slug,
      stage: 'prototype',
      fileCount,
    });
  }

  // 4. Universal Craft References (anti-ai-slop, typography, color, state-coverage)
  const craftOutRoot = path.join(ASSETS_ROOT, 'craft');
  ensureDir(craftOutRoot);
  let craftCount = 0;
  for (const file of SELECTED_CRAFT) {
    const fSrc = path.join(SOURCE_ROOT, 'craft', file);
    if (fs.existsSync(fSrc)) {
      copyFileRespectingCurated(fSrc, path.join(craftOutRoot, file));
      craftCount += 1;
    }
  }

  const catalog = {
    extractedAt: new Date().toISOString(),
    upstream: 'nexu-io/open-design@0.27.3',
    license: 'Apache-2.0',
    designSystems: designSystemsCatalog,
    templates: templatesCatalog,
    skills: skillsCatalog,
  };

  fs.writeFileSync(
    path.join(ASSETS_ROOT, 'catalog.json'),
    JSON.stringify(catalog, null, 2),
    'utf8'
  );

  console.log(
    `Extracted ${designSystemsCatalog.length} design systems, ${templatesCatalog.length} templates, ${skillsCatalog.length} skills, ${craftCount} craft guides into ./assets`
  );
}

main();

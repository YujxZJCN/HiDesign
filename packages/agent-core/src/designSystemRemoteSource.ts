import type { ImportDesignSystemFileInput } from '@hidesign/shared';
import {
  readResponseTextWithLimit,
  safeFetchExternalUrl,
  type OutboundUrlGuardOptions,
} from './urlGuard';

export const MAX_REMOTE_DESIGN_SYSTEM_ITEMS = 150;
const MAX_FEED_BYTES = 2_000_000;
const MAX_ASSET_FILE_BYTES = 450_000;
const REMOTE_FETCH_CONCURRENCY = 10;

export interface RemoteFetchGuardOptions {
  guard?: OutboundUrlGuardOptions & { baseFetch?: typeof globalThis.fetch };
}

export interface GithubSourceSpec {
  owner: string;
  repo: string;
  /** Explicit branch/tag/commit ref when provided; undefined means repository default branch (`HEAD`). */
  ref?: string;
  /** True when user explicitly pinned a ref (e.g. `/tree/dev/...` or `@v2`). */
  explicitRef: boolean;
  /** Repo-relative path without leading/trailing slashes. */
  subPath: string;
  kind: 'file' | 'dir';
}

export interface ResolvedSubscriptionSource {
  canonicalUrl: string;
  candidates: string[];
  defaultName: string;
  github?: GithubSourceSpec;
  gistId?: string;
}

export type RemoteDesignSystemItemPayload =
  | {
      kind: 'single-text';
      content: string;
      fileName: string;
      sourceUrl: string;
      upstreamSlug?: string;
      nameHint?: string;
    }
  | {
      kind: 'bundle-files';
      files: ImportDesignSystemFileInput[];
      sourceUrl: string;
      upstreamSlug?: string;
      nameHint?: string;
    }
  | {
      kind: 'dtcg-multi';
      files: ImportDesignSystemFileInput[];
      sourceUrl: string;
      upstreamSlug?: string;
      nameHint?: string;
      variantLabel?: string;
      /** When true (e.g. W3C DTCG `.resolver.json`), merge files in exact resolver order without re-sorting. */
      preserveFileOrder?: boolean;
    };

export interface RemoteDesignSystemFetchResult {
  finalUrl: string;
  feedTitle?: string;
  feedDescription?: string;
  items: RemoteDesignSystemItemPayload[];
  warnings: string[];
}

const IGNORED_DIR_SEGMENTS = new Set([
  '.git',
  '.github',
  '.vscode',
  '.idea',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'scripts',
  '__tests__',
  'test',
  'tests',
  'fixtures',
  '.next',
  'out',
]);

const IGNORED_JSON_FILENAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'composer.json',
  'renovate.json',
  'turbo.json',
  'vercel.json',
  'biome.json',
  'oxlint.json',
  'oxfmt.json',
  'removed.json',
  '.eslintrc.json',
  '.prettierrc.json',
  'deno.json',
  'pnpm-workspace.json',
  'lerna.json',
  'nx.json',
  'manifest.webmanifest',
]);

const IGNORED_CSS_FILENAMES = new Set([
  'reset.css',
  'normalize.css',
  'preflight.css',
  'print.css',
  'fonts.css',
  'font.css',
  'animations.css',
  'keyframes.css',
]);

const DESIGN_DOC_BASENAME_RE = /^(?:design|design[-_]?system|style[-_]?guide)\.md$/i;
const FILE_EXT_RE = /\.(?:tokens\.json|resolver\.json|hidesign-ds\.json|json|css|md|markdown|txt)$/i;

function encodeGithubPath(subPath: string): string {
  return subPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/** Encodes a GitHub branch/tag/commit ref segment-by-segment so slash-containing refs (`feature/v2`) stay valid. */
function encodeGithubRef(ref: string): string {
  return ref
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function decodePathSegs(rawPath: string): string[] {
  return rawPath
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
}

function buildGithubRawUrl(owner: string, repo: string, ref: string, repoPath: string): string {
  const cleanPath = encodeGithubPath(repoPath);
  return `https://raw.githubusercontent.com/${owner}/${repo}/${encodeGithubRef(ref)}${cleanPath ? `/${cleanPath}` : ''}`;
}

function buildGithubBlobUrl(owner: string, repo: string, ref: string, repoPath: string): string {
  const cleanPath = encodeGithubPath(repoPath);
  const displayRef = ref === 'HEAD' ? 'main' : ref;
  return `https://github.com/${owner}/${repo}/blob/${encodeGithubRef(displayRef)}/${cleanPath}`;
}

function buildGithubBranchCandidates(
  owner: string,
  repo: string,
  subPath: string,
  explicitRef?: string,
  preferDirProbe = false
): string[] {
  const cleanSub = subPath.replace(/^\/+|\/+$/g, '');
  const encodedSub = encodeGithubPath(cleanSub);
  const suffix = encodedSub ? `/${encodedSub}` : '';

  const refs = explicitRef
    ? explicitRef === 'main'
      ? ['main']
      : [explicitRef]
    : ['main', 'master'];

  if (!preferDirProbe && FILE_EXT_RE.test(cleanSub)) {
    return refs.map((r) => `https://raw.githubusercontent.com/${owner}/${repo}/${encodeGithubRef(r)}${suffix}`);
  }

  const urls: string[] = [];
  for (const r of refs) {
    const base = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeGithubRef(r)}${suffix}`;
    if (FILE_EXT_RE.test(cleanSub)) {
      urls.push(base);
    }
    urls.push(
      `${base}/catalog.json`,
      `${base}/design-systems.json`,
      `${base}/assets/catalog.json`,
      `${base}/tokens.json`,
      `${base}/tokens.css`,
      `${base}/DESIGN.md`
    );
  }
  return urls;
}

function formatGithubDefaultName(owner: string, repo: string, subPath: string): string {
  const base = `${owner}/${repo}`;
  const cleanSub = subPath.replace(/^\/+|\/+$/g, '');
  if (!cleanSub) return base.slice(0, 48);
  const segs = cleanSub.split('/').filter(Boolean);
  const last = segs[segs.length - 1]?.replace(FILE_EXT_RE, '') || '';
  const tail =
    last && !/^(?:design|tokens|catalog|manifest|index)$/i.test(last)
      ? last
      : segs.length >= 2
        ? segs[segs.length - 2]
        : cleanSub;
  if (!tail || tail.toLowerCase() === repo.toLowerCase()) {
    return base.slice(0, 48);
  }
  const combined = `${base} · ${tail}`;
  return combined.length <= 48 ? combined : `${repo} · ${tail}`.slice(0, 48);
}

/**
 * Parses GitHub shorthand (`github:owner/repo[/path]`, `gh:owner/repo[@ref][/path]`) and
 * GitHub web/raw URLs (`/tree/`, `/blob/`, `/raw/`, `raw.githubusercontent.com`) into a
 * structured specification.
 */
export function parseGithubSourceSpec(rawInput: string): GithubSourceSpec | null {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;

  // Shorthand: `github:owner/repo[@ref][/path]` or `gh:owner/repo[@ref][/path]`
  const ghShort = trimmed.match(
    /^(?:github|gh):([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:@([^/\s?#]+))?(?:\/([^?#]*))?(?:[?#].*)?$/i
  );
  if (ghShort) {
    const owner = ghShort[1];
    const repo = ghShort[2].replace(/\.git$/i, '');
    let ref = ghShort[3]?.trim() ? decodePathSegs(ghShort[3].trim()).join('/') : undefined;
    let explicitRef = Boolean(ref);
    let subPath = decodePathSegs((ghShort[4] || '').replace(/^\/+|\/+$/g, '')).join('/');
    let kind: 'file' | 'dir' = FILE_EXT_RE.test(subPath) ? 'file' : 'dir';

    // Support hybrid shorthand like `github:owner/repo/tree/main/design-md` or `github:owner/repo/blob/main/tokens.css`
    if (!ref && subPath) {
      const hybrid = subPath.match(/^(tree|blob|raw)\/(.+)$/i);
      if (hybrid) {
        const mode = hybrid[1].toLowerCase();
        const segs = hybrid[2].split('/').filter(Boolean);
        if (segs.length >= 1) {
          if (segs[0] === 'refs' && (segs[1] === 'heads' || segs[1] === 'tags') && segs.length >= 3) {
            ref = segs[2];
            subPath = segs.slice(3).join('/');
          } else {
            ref = segs[0];
            subPath = segs.slice(1).join('/');
          }
          explicitRef = true;
          kind = mode === 'tree' ? 'dir' : 'file';
        }
      }
    }

    return { owner, repo, ref, explicitRef, subPath, kind };
  }

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed.replace(/^\/+/, '')}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');

  if (host === 'github.com') {
    const segs = decodePathSegs(parsed.pathname);
    if (segs.length < 2) return null;
    const owner = segs[0];
    const repo = segs[1].replace(/\.git$/i, '');
    if (segs.length === 2) {
      return { owner, repo, ref: undefined, explicitRef: false, subPath: '', kind: 'dir' };
    }
    const mode = segs[2].toLowerCase();
    if (mode === 'blob' && segs.length >= 5) {
      if (segs[3] === 'refs' && (segs[4] === 'heads' || segs[4] === 'tags') && segs.length >= 7) {
        return {
          owner,
          repo,
          ref: segs[5],
          explicitRef: true,
          subPath: segs.slice(6).join('/'),
          kind: 'file',
        };
      }
      const ref = segs[3];
      const subPath = segs.slice(4).join('/');
      return { owner, repo, ref, explicitRef: true, subPath, kind: 'file' };
    }
    if (mode === 'raw' && segs.length >= 5) {
      if (segs[3] === 'refs' && (segs[4] === 'heads' || segs[4] === 'tags') && segs.length >= 7) {
        return {
          owner,
          repo,
          ref: segs[5],
          explicitRef: true,
          subPath: segs.slice(6).join('/'),
          kind: 'file',
        };
      }
      return {
        owner,
        repo,
        ref: segs[3],
        explicitRef: true,
        subPath: segs.slice(4).join('/'),
        kind: 'file',
      };
    }
    if (mode === 'tree' && segs.length >= 4) {
      if (segs[3] === 'refs' && (segs[4] === 'heads' || segs[4] === 'tags') && segs.length >= 6) {
        return {
          owner,
          repo,
          ref: segs[5],
          explicitRef: true,
          subPath: segs.slice(6).join('/'),
          kind: 'dir',
        };
      }
      const ref = segs[3];
      const subPath = segs.slice(4).join('/');
      return {
        owner,
        repo,
        ref,
        explicitRef: true,
        subPath,
        kind: 'dir',
      };
    }
    return null;
  }

  if (host === 'raw.githubusercontent.com') {
    const segs = decodePathSegs(parsed.pathname);
    if (segs.length >= 4) {
      const owner = segs[0];
      const repo = segs[1].replace(/\.git$/i, '');
      if (segs[2] === 'refs' && (segs[3] === 'heads' || segs[3] === 'tags') && segs.length >= 6) {
        return {
          owner,
          repo,
          ref: segs[4],
          explicitRef: true,
          subPath: segs.slice(5).join('/'),
          kind: 'file',
        };
      }
      return {
        owner,
        repo,
        ref: segs[2],
        explicitRef: true,
        subPath: segs.slice(3).join('/'),
        kind: 'file',
      };
    }
  }

  return null;
}

/**
 * Normalizes a subscription or remote import URL, expanding GitHub shorthand (`github:owner/repo`,
 * `github:owner/repo/path`, `gh:owner/repo@branch/path`), GitHub blob/tree/raw URLs, GitHub Gists,
 * and GitLab/Gitee/Bitbucket/Codeberg blob URLs into canonical URLs and fetchable candidates.
 */
export function resolveSubscriptionCandidateUrls(rawInput: string): ResolvedSubscriptionSource {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    throw new Error('请输入设计规范订阅地址');
  }

  const ghSpec = parseGithubSourceSpec(trimmed);
  if (ghSpec) {
    const { owner, repo, ref, subPath, kind } = ghSpec;
    const isRawGithubInput =
      /^https?:\/\/raw\.githubusercontent\.com\//i.test(trimmed) ||
      /^raw\.githubusercontent\.com\//i.test(trimmed);

    if (isRawGithubInput && kind === 'file' && ref && subPath) {
      const rawUrl = buildGithubRawUrl(owner, repo, ref, subPath);
      return {
        canonicalUrl: rawUrl,
        candidates: [rawUrl],
        defaultName: formatGithubDefaultName(owner, repo, subPath),
        github: ghSpec,
      };
    }

    if (kind === 'file' && subPath) {
      const effectiveRef = ref || 'main';
      const encodedSub = encodeGithubPath(subPath);
      const canonicalUrl = `https://github.com/${owner}/${repo}/blob/${encodeGithubRef(effectiveRef)}/${encodedSub}`;
      const candidates = ghSpec.explicitRef
        ? [buildGithubRawUrl(owner, repo, effectiveRef, subPath)]
        : buildGithubBranchCandidates(owner, repo, subPath);
      return {
        canonicalUrl,
        candidates,
        defaultName: formatGithubDefaultName(owner, repo, subPath),
        github: ghSpec,
      };
    }

    // Directory or repo root
    const encodedSub = encodeGithubPath(subPath);
    const canonicalUrl =
      subPath || ghSpec.explicitRef
        ? `https://github.com/${owner}/${repo}/tree/${encodeGithubRef(ref || 'main')}${encodedSub ? `/${encodedSub}` : ''}`
        : `https://github.com/${owner}/${repo}`;
    const candidates = buildGithubBranchCandidates(
      owner,
      repo,
      subPath,
      ghSpec.explicitRef ? ref : undefined,
      true
    );
    return {
      canonicalUrl,
      candidates,
      defaultName: formatGithubDefaultName(owner, repo, subPath),
      github: ghSpec,
    };
  }

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed.replace(/^\/+/, '')}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('订阅地址格式不正确，请输入有效的 http(s) 网址或 github:owner/repo');
  }
  parsed.hash = '';

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');

  // GitHub Gist (`https://gist.github.com/<user>/<gistId>` or `https://gist.github.com/<gistId>`)
  if (host === 'gist.github.com') {
    const segs = parsed.pathname.split('/').filter(Boolean);
    const gistId = segs.length >= 2 ? segs[1] : segs[0];
    if (gistId && /^[a-f0-9]{8,40}$/i.test(gistId)) {
      return {
        canonicalUrl: `https://gist.github.com/${segs.slice(0, 2).join('/')}`,
        candidates: [`https://api.github.com/gists/${gistId}`],
        defaultName: `Gist · ${gistId.slice(0, 8)}`,
        gistId,
      };
    }
  }

  // GitLab blob URL -> raw URL
  if (host === 'gitlab.com' || host.endsWith('.gitlab.com')) {
    const rawPath = parsed.pathname.replace(/\/-\/blob\//, '/-/raw/');
    if (rawPath !== parsed.pathname) {
      const rawUrl = `${parsed.origin}${rawPath}`;
      const segs = parsed.pathname.split('/').filter(Boolean);
      const defaultName = segs.length >= 2 ? `${segs[0]}/${segs[1]}` : host;
      return {
        canonicalUrl: parsed.toString(),
        candidates: [rawUrl],
        defaultName: defaultName.slice(0, 48),
      };
    }
  }

  // Gitee blob URL -> raw URL
  if (host === 'gitee.com') {
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length >= 5 && segs[2] === 'blob') {
      const rawUrl = `https://gitee.com/${segs[0]}/${segs[1]}/raw/${segs.slice(3).join('/')}`;
      return {
        canonicalUrl: parsed.toString(),
        candidates: [rawUrl],
        defaultName: `${segs[0]}/${segs[1]}`.slice(0, 48),
      };
    }
  }

  // Codeberg / Forgejo / Gitea `/src/branch/...` -> `/raw/branch/...`
  if (/\/src\/(?:branch|commit|tag)\//.test(parsed.pathname)) {
    const rawUrl = `${parsed.origin}${parsed.pathname.replace(/\/src\/(branch|commit|tag)\//, '/raw/$1/')}`;
    const segs = parsed.pathname.split('/').filter(Boolean);
    const defaultName = segs.length >= 2 ? `${segs[0]}/${segs[1]}` : host;
    return {
      canonicalUrl: parsed.toString(),
      candidates: [rawUrl],
      defaultName: defaultName.slice(0, 48),
    };
  }

  // Bitbucket `/src/{ref}/{path}` -> `/raw/{ref}/{path}`
  if (host === 'bitbucket.org') {
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length >= 5 && segs[2] === 'src') {
      const rawUrl = `https://bitbucket.org/${segs[0]}/${segs[1]}/raw/${segs.slice(3).join('/')}`;
      return {
        canonicalUrl: parsed.toString(),
        candidates: [rawUrl],
        defaultName: `${segs[0]}/${segs[1]}`.slice(0, 48),
      };
    }
  }

  const hostLabel = host;
  const lastSeg = parsed.pathname
    .split('/')
    .filter(Boolean)
    .pop()
    ?.replace(FILE_EXT_RE, '');
  const defaultName =
    lastSeg && lastSeg.length >= 2 && lastSeg.toLowerCase() !== 'catalog'
      ? `${hostLabel} · ${lastSeg}`
      : hostLabel;

  return {
    canonicalUrl: parsed.toString(),
    candidates: [parsed.toString()],
    defaultName: defaultName.slice(0, 48),
  };
}

function getGithubApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = (process.env.GITHUB_TOKEN || '').trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function isLikelyHtmlDocument(text: string, contentType?: string | null): boolean {
  const ct = (contentType || '').toLowerCase();
  const trimmed = text.trimStart();
  if (ct.includes('text/html') && /^<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(trimmed)) {
    return true;
  }
  if (/^<!doctype\s+html\b|^<html\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

async function fetchExternalTextSafe(
  url: string,
  opts: {
    label: string;
    maxBytes: number;
    timeoutMs: number;
    headers?: Record<string, string>;
    guard?: RemoteFetchGuardOptions['guard'];
    retryOnce?: boolean;
  }
): Promise<{ ok: boolean; status: number; text: string; finalUrl: string; contentType: string | null }> {
  const attempts = opts.retryOnce ? 2 : 1;
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const { response, finalUrl } = await safeFetchExternalUrl(url, {
        label: opts.label,
        timeoutMs: opts.timeoutMs,
        headers: opts.headers,
        ...opts.guard,
      });
      const contentType = response.headers?.get('content-type') || null;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, status: response.status, text: '', finalUrl, contentType };
      }
      const read = await readResponseTextWithLimit(response, opts.maxBytes, {
        label: opts.label,
      });
      return { ok: true, status: response.status, text: read.text, finalUrl, contentType };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('SSRF')) {
        throw err;
      }
      lastErr = err;
      if (attempt + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 180));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}

// ============================================================================
// Catalog JSON sibling asset hydration
// ============================================================================

async function hydrateCatalogReferencedAssets(
  rawJson: unknown,
  feedFinalUrl: string,
  opts?: RemoteFetchGuardOptions & { maxItems?: number }
): Promise<{
  hydratedPayload: unknown;
  feedTitle?: string;
  feedDescription?: string;
  warnings: string[];
}> {
  const warnings: string[] = [];
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    return { hydratedPayload: rawJson, warnings };
  }
  const obj = rawJson as Record<string, unknown>;
  const feedTitle =
    (typeof obj.name === 'string' && obj.name.trim()) ||
    (typeof obj.title === 'string' && obj.title.trim()) ||
    undefined;
  const feedDescription =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 240)
      : undefined;

  if (!Array.isArray(obj.designSystems)) {
    return { hydratedPayload: rawJson, feedTitle, feedDescription, warnings };
  }

  const maxItems = opts?.maxItems ?? MAX_REMOTE_DESIGN_SYSTEM_ITEMS;
  const entries = obj.designSystems.slice(0, maxItems);
  if (obj.designSystems.length > maxItems) {
    warnings.push(`订阅源包含 ${obj.designSystems.length} 套规范，已按上限同步前 ${maxItems} 套`);
  }

  const fetchOptionalText = async (relOrAbsUrl: string): Promise<string> => {
    try {
      const resolved = new URL(relOrAbsUrl, feedFinalUrl).toString();
      const res = await fetchExternalTextSafe(resolved, {
        label: '订阅规范资源',
        timeoutMs: 8_000,
        maxBytes: MAX_ASSET_FILE_BYTES,
        headers: { Accept: 'text/css, text/markdown, text/plain, */*;q=0.5' },
        guard: opts?.guard,
        retryOnce: true,
      });
      return res.ok ? res.text : '';
    } catch (err) {
      if (err instanceof Error && err.message.includes('SSRF')) {
        throw err;
      }
      return '';
    }
  };

  const hydratedItems = await mapWithConcurrency(entries, 6, async (entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const rec = { ...(entry as Record<string, unknown>) };
    const hasTokens = typeof rec.tokensCss === 'string' && rec.tokensCss.trim().length > 0;
    const hasMd = typeof rec.designMd === 'string' && rec.designMd.trim().length > 0;
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
    const filesArr = Array.isArray(rec.files) ? rec.files.map(String) : [];

    const rawTokensRef =
      (typeof rec.tokensCssUrl === 'string' && rec.tokensCssUrl.trim()) ||
      (typeof rec.tokensUrl === 'string' && rec.tokensUrl.trim()) ||
      (typeof rec.cssUrl === 'string' && rec.cssUrl.trim()) ||
      '';
    const tokensUrl = rawTokensRef
      ? rawTokensRef
      : !hasTokens && slug && filesArr.includes('tokens.css')
        ? `design-systems/${encodeURIComponent(slug)}/tokens.css`
        : '';
    const rawMdRef =
      (typeof rec.designMdUrl === 'string' && rec.designMdUrl.trim()) ||
      (typeof rec.markdownUrl === 'string' && rec.markdownUrl.trim()) ||
      (typeof rec.mdUrl === 'string' && rec.mdUrl.trim()) ||
      '';
    const mdUrl = rawMdRef
      ? rawMdRef
      : !hasMd && slug && filesArr.includes('DESIGN.md')
        ? `design-systems/${encodeURIComponent(slug)}/DESIGN.md`
        : '';

    const [fetchedCss, fetchedMd] = await Promise.all([
      tokensUrl ? fetchOptionalText(tokensUrl) : Promise.resolve(''),
      mdUrl ? fetchOptionalText(mdUrl) : Promise.resolve(''),
    ]);
    if (fetchedCss) rec.tokensCss = fetchedCss;
    if (fetchedMd) rec.designMd = fetchedMd;
    return rec;
  });

  return {
    hydratedPayload: { ...obj, designSystems: hydratedItems },
    feedTitle,
    feedDescription,
    warnings,
  };
}

// ============================================================================
// W3C DTCG 2025.10 `.resolver.json` & Sibling Base Token Hydration
// ============================================================================

export function isDtcgResolverObject(obj: unknown): obj is Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const rec = obj as Record<string, unknown>;
  const schema = typeof rec.$schema === 'string' ? rec.$schema.toLowerCase() : '';
  const hasSetsOrModifiers =
    (rec.sets && typeof rec.sets === 'object' && !Array.isArray(rec.sets)) ||
    (rec.modifiers && typeof rec.modifiers === 'object' && !Array.isArray(rec.modifiers));
  if (!hasSetsOrModifiers) return false;
  return schema.includes('resolver') || Array.isArray(rec.resolutionOrder);
}

function extractRefPathsFromSourceList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const refs: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      refs.push(item.trim());
    } else if (item && typeof item === 'object' && typeof (item as { $ref?: unknown }).$ref === 'string') {
      const r = (item as { $ref: string }).$ref.trim();
      if (r && !r.startsWith('#')) refs.push(r);
    }
  }
  return refs;
}

function formatVariantLabel(ctxKey: string): string {
  const clean = ctxKey.replace(/[-_]+/g, ' ').trim();
  if (!clean) return '';
  return clean.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function rankDtcgFilePathPriority(filePath: string, isThemeContext = false): number {
  if (isThemeContext) return 0;
  const low = filePath.toLowerCase();
  const isComponent = /(?:^|\/)components?\//i.test(low);
  if (
    !isComponent &&
    /(?:^|\/)(?:theme[-_]?|light|dark|default|inverted|high[-_]?contrast)[a-z0-9._-]*\.tokens\.json$/i.test(
      low
    )
  ) {
    return 0;
  }
  if (
    !isComponent &&
    /(?:color|theme|palette|base|semantic|functional|typography|font|radius|border)/i.test(low)
  ) {
    return 1;
  }
  if (isComponent) return 3;
  return 2;
}

function extractDtcgResolverVariants(resolverObj: Record<string, unknown>, fallbackName: string): {
  baseName: string;
  variants: Array<{
    variantKey?: string;
    variantLabel?: string;
    refPaths: string[];
    themeRefPaths: string[];
  }>;
} {
  const baseName =
    (typeof resolverObj.name === 'string' && resolverObj.name.trim()) ||
    (typeof resolverObj.$name === 'string' && resolverObj.$name.trim()) ||
    fallbackName;

  const setsObj =
    resolverObj.sets && typeof resolverObj.sets === 'object' && !Array.isArray(resolverObj.sets)
      ? (resolverObj.sets as Record<string, unknown>)
      : {};
  const modifiersObj =
    resolverObj.modifiers &&
    typeof resolverObj.modifiers === 'object' &&
    !Array.isArray(resolverObj.modifiers)
      ? (resolverObj.modifiers as Record<string, unknown>)
      : {};

  // Last-write-wins insertion: if a later layer re-references a file, move it to the end so overrides take precedence.
  const pushLastWriteWins = (target: string[], refs: string[]) => {
    for (const r of refs) {
      const existingIdx = target.indexOf(r);
      if (existingIdx >= 0) {
        target.splice(existingIdx, 1);
      }
      target.push(r);
    }
  };

  type OrderedLayer =
    | { kind: 'refs'; refs: string[] }
    | { kind: 'theme'; contexts: Record<string, string[]> };

  const parseModifierNode = (
    modName: string,
    modVal: unknown,
    hasThemeAlready: boolean
  ): OrderedLayer | null => {
    if (!modVal || typeof modVal !== 'object' || Array.isArray(modVal)) return null;
    const modRec = modVal as Record<string, unknown>;
    const contextsRaw =
      modRec.contexts && typeof modRec.contexts === 'object' && !Array.isArray(modRec.contexts)
        ? (modRec.contexts as Record<string, unknown>)
        : null;
    if (!contextsRaw) return null;

    const contextEntries = Object.entries(contextsRaw).map(([k, v]) => [
      k,
      extractRefPathsFromSourceList(v),
    ] as [string, string[]]);
    if (contextEntries.length === 0) return null;

    const looksLikeTheme =
      /theme|mode|color[-_]?scheme|polarity/i.test(modName) ||
      contextEntries.some(([k]) => /^(?:light|dark|default|inverted)$/i.test(k));

    if (looksLikeTheme && !hasThemeAlready) {
      return { kind: 'theme', contexts: Object.fromEntries(contextEntries) };
    }
    const defKey = typeof modRec.default === 'string' ? modRec.default : '';
    const chosen =
      contextEntries.find(([k]) => k === defKey) ||
      contextEntries.find(([k]) => /^(?:desktop|default|md|medium|regular)$/i.test(k)) ||
      contextEntries[0];
    return chosen && chosen[1].length > 0 ? { kind: 'refs', refs: chosen[1] } : null;
  };

  const orderedLayers: OrderedLayer[] = [];
  let foundThemeLayer = false;

  if (Array.isArray(resolverObj.resolutionOrder) && resolverObj.resolutionOrder.length > 0) {
    for (const step of resolverObj.resolutionOrder) {
      if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
      const stepRec = step as Record<string, unknown>;
      if (typeof stepRec.$ref === 'string') {
        const refStr = stepRec.$ref.trim();
        const setMatch = refStr.match(/^#\/sets\/(.+)$/);
        if (setMatch) {
          const setName = decodeURIComponent(setMatch[1]);
          const setVal = setsObj[setName];
          if (setVal && typeof setVal === 'object' && !Array.isArray(setVal)) {
            const refs = extractRefPathsFromSourceList((setVal as Record<string, unknown>).sources);
            if (refs.length > 0) orderedLayers.push({ kind: 'refs', refs });
          }
          continue;
        }
        const modMatch = refStr.match(/^#\/modifiers\/(.+)$/);
        if (modMatch) {
          const modName = decodeURIComponent(modMatch[1]);
          const layer = parseModifierNode(modName, modifiersObj[modName], foundThemeLayer);
          if (layer) {
            if (layer.kind === 'theme') foundThemeLayer = true;
            orderedLayers.push(layer);
          }
          continue;
        }
        if (refStr && !refStr.startsWith('#')) {
          orderedLayers.push({ kind: 'refs', refs: [refStr] });
        }
      } else if (stepRec.type === 'set' || Array.isArray(stepRec.sources)) {
        const refs = extractRefPathsFromSourceList(stepRec.sources);
        if (refs.length > 0) orderedLayers.push({ kind: 'refs', refs });
      } else if (stepRec.type === 'modifier' || stepRec.contexts) {
        const modName = typeof stepRec.name === 'string' ? stepRec.name : 'theme';
        const layer = parseModifierNode(modName, stepRec, foundThemeLayer);
        if (layer) {
          if (layer.kind === 'theme') foundThemeLayer = true;
          orderedLayers.push(layer);
        }
      }
    }
  }

  // Fallback when `resolutionOrder` is omitted or yielded no layers
  if (orderedLayers.length === 0) {
    for (const setVal of Object.values(setsObj)) {
      if (setVal && typeof setVal === 'object' && !Array.isArray(setVal)) {
        const refs = extractRefPathsFromSourceList((setVal as Record<string, unknown>).sources);
        if (refs.length > 0) orderedLayers.push({ kind: 'refs', refs });
      }
    }
    const nonThemeLayers: OrderedLayer[] = [];
    let themeLayer: OrderedLayer | null = null;
    for (const [modName, modVal] of Object.entries(modifiersObj)) {
      const layer = parseModifierNode(modName, modVal, Boolean(themeLayer));
      if (!layer) continue;
      if (layer.kind === 'theme') themeLayer = layer;
      else nonThemeLayers.push(layer);
    }
    orderedLayers.push(...nonThemeLayers);
    if (themeLayer) {
      orderedLayers.push(themeLayer);
      foundThemeLayer = true;
    }
  }

  const themeLayerIdx = orderedLayers.findIndex((l) => l.kind === 'theme');
  if (themeLayerIdx >= 0) {
    const themeLayer = orderedLayers[themeLayerIdx];
    if (themeLayer.kind === 'theme') {
      const themeContexts = themeLayer.contexts;
      // Prioritize core theme contexts first (light, dark, default, inverted), then others, capped at 4 per resolver
      const allKeys = Object.keys(themeContexts);
      const rankedKeys = [...allKeys].sort((a, b) => {
        const score = (k: string) => {
          const low = k.toLowerCase();
          if (low === 'light' || low === 'default') return 0;
          if (low === 'dark' || low === 'inverted') return 1;
          if (/(?:_ax|high[-_]?contrast|colorblind|protanopia|tritanopia)/i.test(low)) return 4;
          return 2;
        };
        return score(a) - score(b);
      });
      const selectedKeys = rankedKeys.slice(0, 4);
      const variants = selectedKeys
        .map((ctxKey) => {
          const refPaths: string[] = [];
          const themeRefs = themeContexts[ctxKey] || [];
          for (let i = 0; i < orderedLayers.length; i += 1) {
            const layer = orderedLayers[i];
            if (i === themeLayerIdx) {
              pushLastWriteWins(refPaths, themeRefs);
            } else if (layer.kind === 'refs') {
              pushLastWriteWins(refPaths, layer.refs);
            }
          }
          return {
            variantKey: ctxKey,
            variantLabel: formatVariantLabel(ctxKey),
            refPaths,
            themeRefPaths: themeRefs,
          };
        })
        .filter((v) => v.refPaths.length > 0);
      if (variants.length > 0) {
        return { baseName, variants };
      }
    }
  }

  const combinedRefs: string[] = [];
  for (const layer of orderedLayers) {
    if (layer.kind === 'refs') {
      pushLastWriteWins(combinedRefs, layer.refs);
    }
  }
  return {
    baseName,
    variants: combinedRefs.length > 0 ? [{ refPaths: combinedRefs, themeRefPaths: [] }] : [],
  };
}

async function hydrateDtcgResolverPayload(opts: {
  resolverObj: Record<string, unknown>;
  resolverUrl: string;
  displaySourceUrl?: string;
  upstreamBaseSlug?: string;
  fallbackName: string;
  guard?: RemoteFetchGuardOptions['guard'];
}): Promise<{ items: RemoteDesignSystemItemPayload[]; warnings: string[] }> {
  const warnings: string[] = [];
  const plan = extractDtcgResolverVariants(opts.resolverObj, opts.fallbackName);
  if (plan.variants.length === 0) {
    return { items: [], warnings };
  }

  // Deduplicate all referenced URLs across variants so shared base palettes are fetched once.
  // Prioritize explicit theme-context & color/base/functional refs ahead of component-level refs so large
  // enterprise systems (e.g. GitHub Primer with 50+ files) never drop dark/light/high-contrast overrides!
  const uniqueRefMap = new Map<string, { absUrl: string; priority: number }>();
  for (const variant of plan.variants) {
    const themeRefSet = new Set(variant.themeRefPaths);
    for (const ref of variant.refPaths) {
      const prio = rankDtcgFilePathPriority(ref, themeRefSet.has(ref));
      const existing = uniqueRefMap.get(ref);
      if (!existing || prio < existing.priority) {
        try {
          uniqueRefMap.set(ref, { absUrl: new URL(ref, opts.resolverUrl).toString(), priority: prio });
        } catch {
          // ignore invalid relative ref
        }
      }
    }
  }

  const refEntries = Array.from(uniqueRefMap.entries())
    .sort((a, b) => a[1].priority - b[1].priority)
    .slice(0, 80)
    .map(([ref, meta]) => [ref, meta.absUrl] as [string, string]);
  const fetchedByRef = new Map<string, ImportDesignSystemFileInput>();

  await mapWithConcurrency(refEntries, REMOTE_FETCH_CONCURRENCY, async ([ref, absUrl]) => {
    try {
      const res = await fetchExternalTextSafe(absUrl, {
        label: 'DTCG Token 引用文件',
        timeoutMs: 10_000,
        maxBytes: MAX_ASSET_FILE_BYTES,
        headers: { Accept: 'application/json, text/plain, */*;q=0.5' },
        guard: opts.guard,
        retryOnce: true,
      });
      if (res.ok && res.text.trim()) {
        const cleanName = ref.replace(/^\.\//, '');
        fetchedByRef.set(ref, { name: cleanName, content: res.text });
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('SSRF')) {
        throw err;
      }
      warnings.push(`跳过无法拉取的引用文件 ${ref}`);
    }
  });

  const items: RemoteDesignSystemItemPayload[] = [];
  for (const variant of plan.variants) {
    const files: ImportDesignSystemFileInput[] = [];
    for (const ref of variant.refPaths) {
      const f = fetchedByRef.get(ref);
      if (f) files.push(f);
    }
    if (files.length === 0) continue;
    const suffix =
      variant.variantLabel && plan.variants.length > 1 ? ` (${variant.variantLabel})` : '';
    const slugBase =
      opts.upstreamBaseSlug ||
      plan.baseName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    const upstreamSlug =
      variant.variantKey && plan.variants.length > 1
        ? `${slugBase}-${variant.variantKey.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
        : slugBase;
    items.push({
      kind: 'dtcg-multi',
      files,
      sourceUrl: opts.displaySourceUrl || opts.resolverUrl,
      upstreamSlug: upstreamSlug || undefined,
      nameHint: `${plan.baseName}${suffix}`.slice(0, 48),
      variantLabel: variant.variantLabel,
      preserveFileOrder: true,
    });
  }

  return { items, warnings };
}

function rawJsonHasPotentialCrossFileAliases(rawText: string): boolean {
  return /"\$(?:value)|"value"\s*:\s*"\{[a-zA-Z0-9_.-]+\}"/.test(rawText) || /:\s*"\{[a-zA-Z0-9_.-]+\}"/.test(rawText);
}

const COMMON_SIBLING_DTCG_BASE_FILES = [
  'base.tokens.json',
  'color.tokens.json',
  'colors.tokens.json',
  'palette.tokens.json',
  'primitives.tokens.json',
  'global.tokens.json',
  'core.tokens.json',
  'tokens.json',
];

async function tryHydrateSiblingDtcgBases(opts: {
  primaryText: string;
  primaryFileName: string;
  primaryUrl: string;
  guard?: RemoteFetchGuardOptions['guard'];
}): Promise<ImportDesignSystemFileInput[] | null> {
  if (!rawJsonHasPotentialCrossFileAliases(opts.primaryText)) {
    return null;
  }
  const primaryLower = opts.primaryFileName.toLowerCase();
  const candidates = COMMON_SIBLING_DTCG_BASE_FILES.filter((f) => f !== primaryLower);
  const fetched: ImportDesignSystemFileInput[] = [];

  await mapWithConcurrency(candidates, 4, async (sibName) => {
    try {
      const sibUrl = new URL(sibName, opts.primaryUrl).toString();
      if (sibUrl === opts.primaryUrl) return;
      const res = await fetchExternalTextSafe(sibUrl, {
        label: 'DTCG 基础 Token 文件',
        timeoutMs: 6_000,
        maxBytes: MAX_ASSET_FILE_BYTES,
        headers: { Accept: 'application/json, text/plain, */*;q=0.5' },
        guard: opts.guard,
      });
      if (res.ok && res.text.trim().startsWith('{')) {
        fetched.push({ name: sibName, content: res.text });
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('SSRF')) {
        throw err;
      }
    }
  });

  if (fetched.length === 0) return null;
  return [...fetched, { name: opts.primaryFileName, content: opts.primaryText }];
}

// ============================================================================
// GitHub Repository / Subdirectory Auto-Discovery
// ============================================================================

interface GithubTreeEntry {
  path: string;
  type: 'blob' | 'tree' | string;
  size?: number;
}

interface GithubContentEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | string;
  download_url?: string | null;
}

function isIgnoredRepoPath(relPath: string): boolean {
  const segs = relPath.split('/').filter(Boolean);
  for (let i = 0; i < segs.length - 1; i += 1) {
    if (IGNORED_DIR_SEGMENTS.has(segs[i].toLowerCase())) {
      return true;
    }
  }
  return false;
}

function makeSlugFromRelPath(relPath: string, fallback: string): string {
  const cleaned = relPath
    .replace(FILE_EXT_RE, '')
    .replace(/\/(?:design|tokens|manifest|index)$/i, '')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return (cleaned || fallback).slice(0, 58);
}

function humanizeSlugSegment(seg: string): string {
  const clean = seg
    .replace(FILE_EXT_RE, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  if (!clean) return '';
  if (/[A-Z]/.test(clean) || /[\u4e00-\u9fa5]/.test(clean)) return clean.slice(0, 48);
  return clean.replace(/\b[a-z]/g, (c) => c.toUpperCase()).slice(0, 48);
}

type DiscoveredGithubPlan =
  | { type: 'catalog'; repoPath: string }
  | { type: 'resolvers'; repoPaths: string[] }
  | { type: 'single-dtcg-dir'; repoPaths: string[]; dirLabel: string }
  | {
      type: 'bundles';
      bundles: Array<{
        dirRel: string;
        repoPaths: string[];
        upstreamSlug: string;
        nameHint: string;
      }>;
    }
  | {
      type: 'css-files';
      files: Array<{
        repoPath: string;
        relPath: string;
        upstreamSlug: string;
        nameHint: string;
      }>;
    }
  | {
      type: 'dtcg-groups';
      groups: Array<{
        groupRel: string;
        repoPaths: string[];
        upstreamSlug: string;
        nameHint: string;
      }>;
    }
  | {
      type: 'json-files';
      files: Array<{
        repoPath: string;
        relPath: string;
        upstreamSlug: string;
        nameHint: string;
      }>;
    };

function classifyGithubScopedBlobs(
  allBlobs: readonly GithubTreeEntry[],
  subPath: string,
  repoName: string
): DiscoveredGithubPlan | null {
  const cleanSub = subPath.replace(/^\/+|\/+$/g, '');
  const prefix = cleanSub ? `${cleanSub}/` : '';

  const scoped: Array<{ repoPath: string; relPath: string; baseName: string; dirRel: string; depth: number }> = [];
  for (const entry of allBlobs) {
    if (entry.type !== 'blob' || !entry.path) continue;
    let relPath = '';
    if (!cleanSub) {
      relPath = entry.path;
    } else if (entry.path === cleanSub) {
      relPath = entry.path.split('/').pop() || entry.path;
    } else if (entry.path.startsWith(prefix)) {
      relPath = entry.path.slice(prefix.length);
    } else {
      continue;
    }
    if (!relPath || isIgnoredRepoPath(relPath)) continue;
    const segs = relPath.split('/').filter(Boolean);
    const baseName = segs[segs.length - 1] || '';
    const dirRel = segs.slice(0, -1).join('/');
    scoped.push({
      repoPath: entry.path,
      relPath,
      baseName,
      dirRel,
      depth: segs.length - 1,
    });
  }

  if (scoped.length === 0) return null;

  // 1. Direct catalog JSON at target directory root (or `assets/catalog.json` at repo root)
  const directCatalog =
    scoped.find((f) => f.depth === 0 && /^(?:catalog|design-systems)\.json$/i.test(f.baseName)) ||
    (!cleanSub
      ? scoped.find((f) => f.relPath.toLowerCase() === 'assets/catalog.json')
      : undefined);
  if (directCatalog) {
    return { type: 'catalog', repoPath: directCatalog.repoPath };
  }

  // 2. Direct W3C DTCG `.resolver.json` file(s) at depth 0
  const directResolvers = scoped
    .filter((f) => f.depth === 0 && /\.resolver\.json$/i.test(f.baseName))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (directResolvers.length > 0) {
    return { type: 'resolvers', repoPaths: directResolvers.map((f) => f.repoPath) };
  }

  // 3. Direct single design system at depth 0 (`DESIGN.md` and/or `tokens.css`, or direct `*.tokens.json`)
  const directDesignMd = scoped.find((f) => f.depth === 0 && DESIGN_DOC_BASENAME_RE.test(f.baseName));
  const directTokensCss = scoped.find(
    (f) => f.depth === 0 && /^(?:tokens|theme|variables)\.css$/i.test(f.baseName)
  );
  const directManifest = scoped.find((f) => f.depth === 0 && /^manifest\.json$/i.test(f.baseName));
  if (directDesignMd || directTokensCss) {
    const repoPaths = [directManifest?.repoPath, directTokensCss?.repoPath, directDesignMd?.repoPath].filter(
      (x): x is string => Boolean(x)
    );
    const dirLabel = cleanSub.split('/').filter(Boolean).pop() || repoName;
    return {
      type: 'bundles',
      bundles: [
        {
          dirRel: '',
          repoPaths,
          upstreamSlug: makeSlugFromRelPath(cleanSub || repoName, repoName),
          nameHint: humanizeSlugSegment(dirLabel) || repoName,
        },
      ],
    };
  }

  const directTokensJson = scoped
    .filter((f) => f.depth === 0 && /(?:\.tokens\.json|^tokens\.json)$/i.test(f.baseName))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (directTokensJson.length > 0) {
    const dirLabel = cleanSub.split('/').filter(Boolean).pop() || repoName;
    return {
      type: 'single-dtcg-dir',
      repoPaths: directTokensJson.map((f) => f.repoPath),
      dirLabel: humanizeSlugSegment(dirLabel) || repoName,
    };
  }

  // 4. Multi-system subdirectory bundles (`<dir>/DESIGN.md`, `<dir>/tokens.css`, optional `manifest.json`)
  const byDir = new Map<string, typeof scoped>();
  for (const f of scoped) {
    if (!f.dirRel) continue;
    const list = byDir.get(f.dirRel) || [];
    list.push(f);
    byDir.set(f.dirRel, list);
  }
  const bundles: Array<{
    dirRel: string;
    repoPaths: string[];
    upstreamSlug: string;
    nameHint: string;
  }> = [];
  for (const [dirRel, files] of Array.from(byDir.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const md = files.find((f) => DESIGN_DOC_BASENAME_RE.test(f.baseName));
    const css = files.find((f) => /^(?:tokens|theme|variables)\.css$/i.test(f.baseName));
    const manifest = files.find((f) => /^manifest\.json$/i.test(f.baseName));
    if (md || css) {
      const repoPaths = [manifest?.repoPath, css?.repoPath, md?.repoPath].filter((x): x is string =>
        Boolean(x)
      );
      const lastDirSeg = dirRel.split('/').filter(Boolean).pop() || dirRel;
      bundles.push({
        dirRel,
        repoPaths,
        upstreamSlug: makeSlugFromRelPath(dirRel, lastDirSeg),
        nameHint: humanizeSlugSegment(lastDirSeg),
      });
    }
  }
  if (bundles.length > 0) {
    return { type: 'bundles', bundles };
  }

  // 5. Nested W3C DTCG `.resolver.json` files (depth <= 2)
  const nestedResolvers = scoped
    .filter((f) => f.depth <= 2 && /\.resolver\.json$/i.test(f.baseName))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (nestedResolvers.length > 0) {
    return { type: 'resolvers', repoPaths: nestedResolvers.map((f) => f.repoPath) };
  }

  // 6. Multi-theme `.css` collection (e.g. `catppuccin/shadcn-ui/themes/*/*.css`)
  const cssFiles = scoped
    .filter(
      (f) =>
        /\.css$/i.test(f.baseName) &&
        !/\.min\.css$/i.test(f.baseName) &&
        !IGNORED_CSS_FILENAMES.has(f.baseName.toLowerCase())
    )
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (cssFiles.length > 0) {
    return {
      type: 'css-files',
      files: cssFiles.map((f) => {
        const stem = f.baseName.replace(/\.css$/i, '');
        const parentSeg = f.dirRel.split('/').filter(Boolean).pop() || '';
        const nameBase =
          parentSeg &&
          !/^(?:themes|styles|css|src|dist|public)$/i.test(parentSeg) &&
          !stem.toLowerCase().includes(parentSeg.toLowerCase())
            ? `${parentSeg} ${stem}`
            : stem;
        return {
          repoPath: f.repoPath,
          relPath: f.relPath,
          upstreamSlug: makeSlugFromRelPath(f.relPath, stem),
          nameHint: humanizeSlugSegment(nameBase),
        };
      }),
    };
  }

  // 7. Nested DTCG `.tokens.json` grouped by system subdir (or merged into one system when subdirs are token categories like `color/`, `font/`, `base/`, `functional/`)
  const dtcgFiles = scoped
    .filter((f) => /(?:\.tokens\.json|^tokens\.json)$/i.test(f.baseName))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (dtcgFiles.length > 0) {
    const TOKEN_CATEGORY_DIRS = new Set([
      'base',
      'color',
      'colors',
      'font',
      'fonts',
      'typography',
      'size',
      'sizes',
      'spacing',
      'space',
      'layout',
      'motion',
      'effects',
      'radius',
      'radii',
      'border',
      'borders',
      'shadow',
      'shadows',
      'functional',
      'component',
      'components',
      'fallback',
      'primitives',
      'primitive',
      'semantic',
      'semantics',
      'global',
      'core',
      'tokens',
      'themes',
      'theme',
    ]);
    const topDirs = Array.from(
      new Set(dtcgFiles.filter((f) => f.depth >= 1).map((f) => f.relPath.split('/')[0]))
    );
    const allTopDirsAreTokenCategories =
      topDirs.length > 0 && topDirs.every((d) => TOKEN_CATEGORY_DIRS.has(d.toLowerCase()));

    if (allTopDirsAreTokenCategories) {
      const dirLabel = cleanSub.split('/').filter(Boolean).pop() || repoName;
      return {
        type: 'single-dtcg-dir',
        repoPaths: dtcgFiles.map((f) => f.repoPath),
        dirLabel: humanizeSlugSegment(dirLabel) || repoName,
      };
    }

    const groupsMap = new Map<string, typeof scoped>();
    for (const f of dtcgFiles) {
      const topDir = f.relPath.split('/')[0] || '';
      const groupKey = f.depth >= 1 ? topDir : '';
      const list = groupsMap.get(groupKey) || [];
      list.push(f);
      groupsMap.set(groupKey, list);
    }
    const groups = Array.from(groupsMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([groupRel, files]) => {
        const labelSeg = groupRel || cleanSub.split('/').filter(Boolean).pop() || repoName;
        return {
          groupRel,
          repoPaths: files.map((f) => f.repoPath),
          upstreamSlug: makeSlugFromRelPath(groupRel || labelSeg, repoName),
          nameHint: humanizeSlugSegment(labelSeg) || repoName,
        };
      });
    return { type: 'dtcg-groups', groups };
  }

  // 8. Standalone `.hidesign-ds.json` or non-config `.json` files
  const jsonFiles = scoped
    .filter(
      (f) =>
        /\.hidesign-ds\.json$/i.test(f.baseName) ||
        (/\.json$/i.test(f.baseName) &&
          !IGNORED_JSON_FILENAMES.has(f.baseName.toLowerCase()) &&
          /(?:design|theme|token|palette|style|catalog)/i.test(f.relPath))
    )
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (jsonFiles.length > 0) {
    return {
      type: 'json-files',
      files: jsonFiles.map((f) => ({
        repoPath: f.repoPath,
        relPath: f.relPath,
        upstreamSlug: makeSlugFromRelPath(f.relPath, f.baseName),
        nameHint: humanizeSlugSegment(f.baseName),
      })),
    };
  }

  return null;
}

async function discoverGithubDirectoryFeed(opts: {
  spec: GithubSourceSpec;
  canonicalUrl: string;
  candidates: string[];
  maxItems: number;
  guard?: RemoteFetchGuardOptions['guard'];
}): Promise<{
  result: RemoteDesignSystemFetchResult | null;
  rateLimited: boolean;
  hadHttpResponse?: boolean;
  networkError?: Error;
}> {
  const { spec, maxItems, guard } = opts;
  const warnings: string[] = [];
  const apiHeaders = getGithubApiHeaders();

  const tryRefPlans: Array<{ ref: string; subPath: string }> = [];
  if (spec.explicitRef && spec.ref) {
    tryRefPlans.push({ ref: spec.ref, subPath: spec.subPath });
    if (spec.ref === 'main') {
      tryRefPlans.push({ ref: 'HEAD', subPath: spec.subPath });
    }
    // Support slash-containing branch names like `/tree/feature/v2/design-md` when first segment returns 404
    const subSegs = spec.subPath.split('/').filter(Boolean);
    for (let take = 1; take <= Math.min(2, subSegs.length); take += 1) {
      tryRefPlans.push({
        ref: `${spec.ref}/${subSegs.slice(0, take).join('/')}`,
        subPath: subSegs.slice(take).join('/'),
      });
    }
  } else {
    tryRefPlans.push(
      { ref: 'HEAD', subPath: spec.subPath },
      { ref: 'main', subPath: spec.subPath },
      { ref: 'master', subPath: spec.subPath }
    );
  }

  let resolvedRef = spec.ref || 'HEAD';
  let effectiveSubPath = spec.subPath;
  let treeEntries: GithubTreeEntry[] | null = null;
  let treeTruncated = false;
  let apiRateLimited = false;
  let hadHttpResponse = false;
  let networkError: Error | undefined;

  for (const planItem of tryRefPlans) {
    const treeUrl = `https://api.github.com/repos/${spec.owner}/${spec.repo}/git/trees/${encodeGithubRef(planItem.ref)}?recursive=1`;
    try {
      const res = await fetchExternalTextSafe(treeUrl, {
        label: 'GitHub 仓库目录',
        timeoutMs: 12_000,
        maxBytes: 4_000_000,
        headers: apiHeaders,
        guard,
        retryOnce: true,
      });
      hadHttpResponse = true;
      if (res.status === 403 || res.status === 429) {
        apiRateLimited = true;
        break;
      }
      if (!res.ok) continue;
      const parsed = JSON.parse(res.text) as { tree?: GithubTreeEntry[]; truncated?: boolean };
      if (Array.isArray(parsed.tree)) {
        treeEntries = parsed.tree;
        treeTruncated = Boolean(parsed.truncated);
        resolvedRef = planItem.ref;
        effectiveSubPath = planItem.subPath;
        break;
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('SSRF')) {
        throw err;
      }
      networkError = err instanceof Error ? err : new Error(String(err));
      // Fall through to direct raw candidates
      break;
    }
  }

  // Fallback to GitHub Contents API for truncated huge monorepos (or when Git Trees API returned 404/422)
  if ((!treeEntries || treeTruncated) && !apiRateLimited && !networkError) {
    const contentsPath = encodeGithubPath(effectiveSubPath);
    const refQuery =
      spec.explicitRef && resolvedRef && resolvedRef !== 'HEAD'
        ? `?ref=${encodeURIComponent(resolvedRef)}`
        : '';
    const contentsUrl = `https://api.github.com/repos/${spec.owner}/${spec.repo}/contents${contentsPath ? `/${contentsPath}` : ''}${refQuery}`;
    try {
      const res = await fetchExternalTextSafe(contentsUrl, {
        label: 'GitHub 目录列表',
        timeoutMs: 12_000,
        maxBytes: MAX_FEED_BYTES,
        headers: apiHeaders,
        guard,
        retryOnce: true,
      });
      hadHttpResponse = true;
      if (res.status === 403 || res.status === 429) {
        apiRateLimited = true;
      } else if (res.ok) {
        const parsed = JSON.parse(res.text) as GithubContentEntry | GithubContentEntry[];
        if (!Array.isArray(parsed) && parsed && parsed.type === 'file' && (parsed.path || effectiveSubPath)) {
          const fileRepoPath = parsed.path || effectiveSubPath;
          const publicRawUrl = buildGithubRawUrl(spec.owner, spec.repo, resolvedRef, fileRepoPath);
          const fileRes = await fetchExternalTextSafe(publicRawUrl, {
            label: 'GitHub 文件',
            timeoutMs: 12_000,
            maxBytes: MAX_FEED_BYTES,
            guard,
            retryOnce: true,
          });
          if (fileRes.ok && fileRes.text.trim()) {
            return {
              rateLimited: false,
              result: {
                finalUrl: fileRes.finalUrl,
                feedTitle: formatGithubDefaultName(spec.owner, spec.repo, effectiveSubPath),
                items: [
                  {
                    kind: 'single-text',
                    content: fileRes.text,
                    fileName: fileRepoPath || parsed.name,
                    sourceUrl: buildGithubBlobUrl(spec.owner, spec.repo, resolvedRef, fileRepoPath),
                  },
                ],
                warnings,
              },
            };
          }
        } else if (Array.isArray(parsed)) {
          const dirEntries = parsed.filter((e) => e.type === 'dir');
          const fileEntries = parsed.filter((e) => e.type === 'file');
          if (fileEntries.length > 0) {
            // Merge Contents API files into treeEntries even when `treeEntries` was partially populated (truncated monorepo!)
            const existingPaths = new Set((treeEntries || []).map((e) => e.path));
            const merged = [...(treeEntries || [])];
            for (const fe of fileEntries) {
              if (fe.path && !existingPaths.has(fe.path)) {
                merged.push({ path: fe.path, type: 'blob' });
                existingPaths.add(fe.path);
              }
            }
            treeEntries = merged;
          }

          // Only probe subdirectories directly when Contents API files themselves didn't yield a direct depth-0 plan
          const directPlan = treeEntries
            ? classifyGithubScopedBlobs(treeEntries, effectiveSubPath, spec.repo)
            : null;
          if (dirEntries.length > 0 && !directPlan) {
            // Probe `<subdir>/DESIGN.md` and `<subdir>/tokens.css` directly on raw.githubusercontent.com for truncated monorepos
            const limitedDirs = dirEntries
              .filter((d) => !IGNORED_DIR_SEGMENTS.has(d.name.toLowerCase()))
              .slice(0, maxItems);
            if (dirEntries.length > maxItems) {
              warnings.push(`目录包含 ${dirEntries.length} 个子目录，已按上限扫描前 ${maxItems} 个`);
            }
            const probed = await mapWithConcurrency(limitedDirs, REMOTE_FETCH_CONCURRENCY, async (d) => {
              for (const candidateName of ['DESIGN.md', 'tokens.css']) {
                const candidatePath = `${d.path}/${candidateName}`;
                const rawUrl = buildGithubRawUrl(spec.owner, spec.repo, resolvedRef, candidatePath);
                try {
                  const f = await fetchExternalTextSafe(rawUrl, {
                    label: '订阅规范文件',
                    timeoutMs: 10_000,
                    maxBytes: MAX_ASSET_FILE_BYTES,
                    headers: { Accept: 'text/markdown, text/css, text/plain, */*;q=0.5' },
                    guard,
                    retryOnce: true,
                  });
                  if (!f.ok || !f.text.trim()) continue;
                  return {
                    kind: 'single-text' as const,
                    content: f.text,
                    fileName: candidatePath,
                    sourceUrl: buildGithubBlobUrl(spec.owner, spec.repo, resolvedRef, candidatePath),
                    upstreamSlug: makeSlugFromRelPath(d.name, d.name),
                    nameHint: humanizeSlugSegment(d.name),
                  };
                } catch (err) {
                  if (err instanceof Error && err.message.includes('SSRF')) throw err;
                }
              }
              return null;
            });
            const foundItems = probed.filter((x): x is NonNullable<typeof x> => x !== null);
            if (foundItems.length > 0) {
              return {
                rateLimited: false,
                result: {
                  finalUrl: opts.canonicalUrl,
                  feedTitle: formatGithubDefaultName(spec.owner, spec.repo, effectiveSubPath),
                  items: foundItems,
                  warnings,
                },
              };
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('SSRF')) {
        throw err;
      }
      if (!networkError) {
        networkError = err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  if (!treeEntries) {
    return { result: null, rateLimited: apiRateLimited, hadHttpResponse, networkError };
  }

  const plan = classifyGithubScopedBlobs(treeEntries, effectiveSubPath, spec.repo);
  if (!plan) {
    return { result: null, rateLimited: apiRateLimited, hadHttpResponse: true };
  }

  const feedTitle = formatGithubDefaultName(spec.owner, spec.repo, effectiveSubPath);
  const fetchRaw = async (repoPath: string): Promise<{ text: string; finalUrl: string } | null> => {
    const rawUrl = buildGithubRawUrl(spec.owner, spec.repo, resolvedRef, repoPath);
    try {
      const res = await fetchExternalTextSafe(rawUrl, {
        label: 'GitHub 规范文件',
        timeoutMs: 12_000,
        maxBytes: MAX_ASSET_FILE_BYTES,
        headers: { Accept: 'application/json, text/css, text/markdown, text/plain, */*;q=0.5' },
        guard,
        retryOnce: true,
      });
      if (!res.ok || !res.text.trim()) return null;
      return { text: res.text, finalUrl: res.finalUrl };
    } catch (err) {
      if (err instanceof Error && err.message.includes('SSRF')) {
        throw err;
      }
      return null;
    }
  };

  if (plan.type === 'catalog') {
    const rawUrl = buildGithubRawUrl(spec.owner, spec.repo, resolvedRef, plan.repoPath);
    const res = await fetchExternalTextSafe(rawUrl, {
      label: '订阅目录文件',
      timeoutMs: 12_000,
      maxBytes: MAX_FEED_BYTES,
      headers: { Accept: 'application/json, text/plain, */*;q=0.5' },
      guard,
      retryOnce: true,
    });
    if (!res.ok || !res.text.trim()) return { result: null, rateLimited: apiRateLimited };
    let contentToParse = res.text;
    let catalogTitle = feedTitle;
    let catalogDesc: string | undefined;
    try {
      const parsedJson = JSON.parse(res.text);
      const hydrated = await hydrateCatalogReferencedAssets(parsedJson, res.finalUrl, {
        guard,
        maxItems,
      });
      if (hydrated.feedTitle) catalogTitle = hydrated.feedTitle;
      catalogDesc = hydrated.feedDescription;
      warnings.push(...hydrated.warnings);
      contentToParse = JSON.stringify(hydrated.hydratedPayload);
    } catch {
      // fall through
    }
    return {
      rateLimited: false,
      result: {
        finalUrl: res.finalUrl,
        feedTitle: catalogTitle,
        feedDescription: catalogDesc,
        items: [
          {
            kind: 'single-text',
            content: contentToParse,
            fileName: plan.repoPath,
            sourceUrl: buildGithubBlobUrl(spec.owner, spec.repo, resolvedRef, plan.repoPath),
          },
        ],
        warnings,
      },
    };
  }

  if (plan.type === 'resolvers') {
    const targetPaths = plan.repoPaths.slice(0, 25);
    const items: RemoteDesignSystemItemPayload[] = [];
    for (const repoPath of targetPaths) {
      if (items.length >= maxItems) break;
      const fetched = await fetchRaw(repoPath);
      if (!fetched) continue;
      try {
        const parsed = JSON.parse(fetched.text);
        if (!isDtcgResolverObject(parsed)) continue;
        const baseName = humanizeSlugSegment(repoPath.split('/').pop()?.replace(/\.resolver\.json$/i, '') || repoPath);
        const hydrated = await hydrateDtcgResolverPayload({
          resolverObj: parsed,
          resolverUrl: fetched.finalUrl,
          displaySourceUrl: buildGithubBlobUrl(spec.owner, spec.repo, resolvedRef, repoPath),
          upstreamBaseSlug: makeSlugFromRelPath(repoPath, baseName),
          fallbackName: baseName,
          guard,
        });
        warnings.push(...hydrated.warnings);
        for (const item of hydrated.items) {
          if (items.length < maxItems) items.push(item);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('SSRF')) throw err;
        warnings.push(`跳过格式异常的 resolver 文件 ${repoPath}`);
      }
    }
    if (items.length === 0) return { result: null, rateLimited: apiRateLimited };
    return {
      rateLimited: false,
      result: {
        finalUrl: opts.canonicalUrl,
        feedTitle,
        items,
        warnings,
      },
    };
  }

  if (plan.type === 'single-dtcg-dir') {
    const targetPaths = [...plan.repoPaths]
      .sort((a, b) => rankDtcgFilePathPriority(a) - rankDtcgFilePathPriority(b) || a.localeCompare(b))
      .slice(0, 40);
    const loaded = await mapWithConcurrency(targetPaths, REMOTE_FETCH_CONCURRENCY, async (rp) => {
      const f = await fetchRaw(rp);
      return f ? { name: rp, content: f.text } : null;
    });
    const files = loaded.filter((x): x is ImportDesignSystemFileInput => x !== null);
    if (files.length === 0) return { result: null, rateLimited: apiRateLimited };
    return {
      rateLimited: false,
      result: {
        finalUrl: opts.canonicalUrl,
        feedTitle,
        items: [
          {
            kind: 'dtcg-multi',
            files,
            sourceUrl: opts.canonicalUrl,
            upstreamSlug: makeSlugFromRelPath(effectiveSubPath || spec.repo, spec.repo),
            nameHint: plan.dirLabel,
          },
        ],
        warnings,
      },
    };
  }

  if (plan.type === 'bundles') {
    const total = plan.bundles.length;
    const selected = plan.bundles.slice(0, maxItems);
    if (total > maxItems) {
      warnings.push(`订阅源共发现 ${total} 套规范，已按上限同步前 ${maxItems} 套`);
    }
    let failedCount = 0;
    const fetchedItems = await mapWithConcurrency(
      selected,
      REMOTE_FETCH_CONCURRENCY,
      async (bundle): Promise<RemoteDesignSystemItemPayload | null> => {
        if (bundle.repoPaths.length === 1) {
          const rp = bundle.repoPaths[0];
          const f = await fetchRaw(rp);
          if (!f) {
            failedCount += 1;
            return null;
          }
          return {
            kind: 'single-text',
            content: f.text,
            fileName: rp,
            sourceUrl: buildGithubBlobUrl(spec.owner, spec.repo, resolvedRef, rp),
            upstreamSlug: bundle.upstreamSlug,
            nameHint: bundle.nameHint,
          };
        }
        const parts = await Promise.all(
          bundle.repoPaths.map(async (rp) => {
            const f = await fetchRaw(rp);
            return f ? { name: rp.split('/').pop() || rp, content: f.text } : null;
          })
        );
        const files = parts.filter((x): x is ImportDesignSystemFileInput => x !== null);
        if (files.length === 0) {
          failedCount += 1;
          return null;
        }
        return {
          kind: 'bundle-files',
          files,
          sourceUrl: buildGithubBlobUrl(spec.owner, spec.repo, resolvedRef, bundle.repoPaths[bundle.repoPaths.length - 1]),
          upstreamSlug: bundle.upstreamSlug,
          nameHint: bundle.nameHint,
        };
      }
    );
    if (failedCount > 0) {
      warnings.push(`有 ${failedCount} 个规范文件拉取失败已跳过`);
    }
    const items = fetchedItems.filter((x): x is RemoteDesignSystemItemPayload => x !== null);
    if (items.length === 0) return { result: null, rateLimited: apiRateLimited };
    return {
      rateLimited: false,
      result: {
        finalUrl: opts.canonicalUrl,
        feedTitle,
        items,
        warnings,
      },
    };
  }

  if (plan.type === 'css-files' || plan.type === 'json-files') {
    const total = plan.files.length;
    const selected = plan.files.slice(0, maxItems);
    if (total > maxItems) {
      warnings.push(`订阅源共发现 ${total} 套规范文件，已按上限同步前 ${maxItems} 套`);
    }
    let failedCount = 0;
    const fetchedItems = await mapWithConcurrency(
      selected,
      REMOTE_FETCH_CONCURRENCY,
      async (entry): Promise<RemoteDesignSystemItemPayload | null> => {
        const f = await fetchRaw(entry.repoPath);
        if (!f) {
          failedCount += 1;
          return null;
        }
        return {
          kind: 'single-text',
          content: f.text,
          fileName: entry.repoPath,
          sourceUrl: buildGithubBlobUrl(spec.owner, spec.repo, resolvedRef, entry.repoPath),
          upstreamSlug: entry.upstreamSlug,
          nameHint: entry.nameHint,
        };
      }
    );
    if (failedCount > 0) {
      warnings.push(`有 ${failedCount} 个规范文件拉取失败已跳过`);
    }
    const items = fetchedItems.filter((x): x is RemoteDesignSystemItemPayload => x !== null);
    if (items.length === 0) return { result: null, rateLimited: apiRateLimited };
    return {
      rateLimited: false,
      result: {
        finalUrl: opts.canonicalUrl,
        feedTitle,
        items,
        warnings,
      },
    };
  }

  if (plan.type === 'dtcg-groups') {
    const selected = plan.groups.slice(0, Math.min(maxItems, 30));
    const items: RemoteDesignSystemItemPayload[] = [];
    for (const grp of selected) {
      const prioritizedPaths = [...grp.repoPaths]
        .sort((a, b) => rankDtcgFilePathPriority(a) - rankDtcgFilePathPriority(b) || a.localeCompare(b))
        .slice(0, 30);
      const loaded = await mapWithConcurrency(
        prioritizedPaths,
        REMOTE_FETCH_CONCURRENCY,
        async (rp) => {
          const f = await fetchRaw(rp);
          return f ? { name: rp, content: f.text } : null;
        }
      );
      const files = loaded.filter((x): x is ImportDesignSystemFileInput => x !== null);
      if (files.length === 0) continue;
      items.push({
        kind: 'dtcg-multi',
        files,
        sourceUrl: opts.canonicalUrl,
        upstreamSlug: grp.upstreamSlug,
        nameHint: grp.nameHint,
      });
    }
    if (items.length === 0) return { result: null, rateLimited: apiRateLimited };
    return {
      rateLimited: false,
      result: {
        finalUrl: opts.canonicalUrl,
        feedTitle,
        items,
        warnings,
      },
    };
  }

  return { result: null, rateLimited: apiRateLimited };
}

// ============================================================================
// GitHub Gist Discovery
// ============================================================================

async function fetchGithubGistSource(opts: {
  gistId: string;
  canonicalUrl: string;
  maxItems: number;
  guard?: RemoteFetchGuardOptions['guard'];
}): Promise<RemoteDesignSystemFetchResult> {
  const apiUrl = `https://api.github.com/gists/${opts.gistId}`;
  const res = await fetchExternalTextSafe(apiUrl, {
    label: 'GitHub Gist',
    timeoutMs: 12_000,
    maxBytes: MAX_FEED_BYTES,
    headers: getGithubApiHeaders(),
    guard: opts.guard,
    retryOnce: true,
  });
  if (res.status === 403 || res.status === 429) {
    throw new Error(
      'GitHub API 请求频率受限（HTTP 403），无法拉取该 GitHub Gist；请稍后重试、配置 GITHUB_TOKEN，或改用 Gist Raw 直链。'
    );
  }
  if (!res.ok) {
    throw new Error(`无法拉取 GitHub Gist（HTTP ${res.status}）`);
  }
  const data = JSON.parse(res.text) as {
    description?: string;
    files?: Record<
      string,
      { filename?: string; content?: string; raw_url?: string; truncated?: boolean }
    >;
  };
  const filesMap = data.files && typeof data.files === 'object' ? Object.values(data.files) : [];
  const validFiles: ImportDesignSystemFileInput[] = [];
  for (const f of filesMap) {
    if (!f?.filename || !FILE_EXT_RE.test(f.filename)) continue;
    if (IGNORED_MD_FILES_SET.has(f.filename.toLowerCase())) continue;
    let content = typeof f.content === 'string' ? f.content : '';
    if ((f.truncated || !content.trim()) && typeof f.raw_url === 'string' && f.raw_url.trim()) {
      const rawRes = await fetchExternalTextSafe(f.raw_url.trim(), {
        label: 'GitHub Gist 文件',
        timeoutMs: 12_000,
        maxBytes: MAX_FEED_BYTES,
        headers: { Accept: 'application/json, text/css, text/markdown, text/plain, */*;q=0.5' },
        guard: opts.guard,
        retryOnce: true,
      });
      if (rawRes.ok && rawRes.text.trim()) {
        content = rawRes.text;
      }
    }
    if (content.trim()) {
      validFiles.push({ name: f.filename, content });
    }
  }
  if (validFiles.length === 0) {
    throw new Error('该 GitHub Gist 中未找到可识别的设计规范文件（.json / .css / DESIGN.md）');
  }
  return {
    finalUrl: opts.canonicalUrl,
    feedTitle: data.description?.trim().slice(0, 48) || `Gist · ${opts.gistId.slice(0, 8)}`,
    feedDescription: data.description?.trim().slice(0, 240),
    items:
      validFiles.length === 1
        ? [
            {
              kind: 'single-text',
              content: validFiles[0].content,
              fileName: validFiles[0].name,
              sourceUrl: opts.canonicalUrl,
            },
          ]
        : [
            {
              kind: 'bundle-files',
              files: validFiles.slice(0, opts.maxItems),
              sourceUrl: opts.canonicalUrl,
            },
          ],
    warnings: [],
  };
}

const IGNORED_MD_FILES_SET = new Set([
  'readme.md',
  'contributing.md',
  'changelog.md',
  'license.md',
  'code_of_conduct.md',
  'security.md',
]);

// ============================================================================
// Unified Remote / GitHub Source Fetcher
// ============================================================================

/**
 * Unified SSRF-guarded remote design system fetcher supporting:
 * - Direct HTTP(S) JSON / HiDesign catalog / W3C DTCG `.tokens.json` / `.resolver.json` / CSS / `DESIGN.md`
 * - GitHub repositories, subdirectories (`/tree/`), files (`/blob/`, `/raw/`), `github:` / `gh:` shorthands
 * - Automatic GitHub directory discovery (multi-brand `DESIGN.md`, multi-theme CSS, DTCG resolvers & split tokens)
 * - GitHub Gists, GitLab, Gitee, Bitbucket, Codeberg blob links
 */
export async function fetchRemoteDesignSystemSource(
  rawUrl: string,
  opts?: RemoteFetchGuardOptions & {
    label?: string;
    maxItems?: number;
  }
): Promise<RemoteDesignSystemFetchResult> {
  const label = opts?.label || '订阅地址';
  const maxItems = opts?.maxItems ?? MAX_REMOTE_DESIGN_SYSTEM_ITEMS;
  const resolved = resolveSubscriptionCandidateUrls(rawUrl);

  // 1. GitHub Gist
  if (resolved.gistId) {
    return fetchGithubGistSource({
      gistId: resolved.gistId,
      canonicalUrl: resolved.canonicalUrl,
      maxItems,
      guard: opts?.guard,
    });
  }

  // 2. GitHub Directory / Repository Auto-Discovery (1 API call -> discovers nested DESIGN.md, CSS themes, DTCG resolvers, catalogs!)
  let githubApiRateLimited = false;
  let hadAnyHttpResponse = false;
  let githubNetworkError: Error | undefined;
  if (resolved.github && resolved.github.kind === 'dir') {
    const discovered = await discoverGithubDirectoryFeed({
      spec: resolved.github,
      canonicalUrl: resolved.canonicalUrl,
      candidates: resolved.candidates,
      maxItems,
      guard: opts?.guard,
    });
    githubApiRateLimited = discovered.rateLimited;
    if (discovered.hadHttpResponse) {
      hadAnyHttpResponse = true;
    }
    if (discovered.networkError) {
      githubNetworkError = discovered.networkError;
    }
    if (discovered.result && discovered.result.items.length > 0) {
      return discovered.result;
    }
  }

  // 3. Direct Candidate Probing (for direct file URLs, non-GitHub URLs, or GitHub API fallback)
  const candidates = [...resolved.candidates];
  // If GitHub file URL has no explicit ref (e.g. `github:owner/repo/tokens.css` on a `develop` default branch)
  // or pinned `main` (e.g. from canonicalizing `github:owner/repo/file.css`), allow `HEAD` & `master` fallback on 404.
  if (resolved.github && resolved.github.kind === 'file' && resolved.github.subPath) {
    if (!resolved.github.explicitRef || resolved.github.ref === 'main') {
      const headFallback = buildGithubRawUrl(
        resolved.github.owner,
        resolved.github.repo,
        'HEAD',
        resolved.github.subPath
      );
      const masterFallback = buildGithubRawUrl(
        resolved.github.owner,
        resolved.github.repo,
        'master',
        resolved.github.subPath
      );
      if (!candidates.includes(headFallback)) candidates.push(headFallback);
      if (!candidates.includes(masterFallback)) candidates.push(masterFallback);
    } else if (resolved.github.explicitRef && resolved.github.ref && resolved.github.subPath.includes('/')) {
      // Support slash-containing branch names like `/blob/feature/v2/tokens.css`
      const subSegs = resolved.github.subPath.split('/').filter(Boolean);
      for (let take = 1; take <= Math.min(2, subSegs.length - 1); take += 1) {
        const splitRef = `${resolved.github.ref}/${subSegs.slice(0, take).join('/')}`;
        const splitSub = subSegs.slice(take).join('/');
        const splitUrl = buildGithubRawUrl(resolved.github.owner, resolved.github.repo, splitRef, splitSub);
        if (!candidates.includes(splitUrl)) candidates.push(splitUrl);
      }
    }
  }

  let fetchedText = '';
  let finalUrl = candidates[0];
  let fetchedContentType: string | null = null;
  let lastError: Error | null = null;
  let lastNetworkError: Error | null = null;
  let consecutiveNetworkErrors = 0;

  for (const candidate of candidates) {
    try {
      const res = await fetchExternalTextSafe(candidate, {
        label,
        timeoutMs: 12_000,
        maxBytes: MAX_FEED_BYTES,
        headers: {
          Accept: 'application/json, text/css, text/markdown, text/plain, */*;q=0.5',
        },
        guard: opts?.guard,
        retryOnce: candidates.length <= 3,
      });
      hadAnyHttpResponse = true;
      consecutiveNetworkErrors = 0;
      if (!res.ok) {
        lastError = new Error(`无法拉取远程设计规范（HTTP ${res.status}）`);
        continue;
      }
      if (!res.text.trim()) {
        lastError = new Error('订阅源返回内容为空');
        continue;
      }
      fetchedText = res.text;
      finalUrl = res.finalUrl;
      fetchedContentType = res.contentType;
      lastError = null;
      break;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (lastError.message.includes('SSRF')) {
        throw lastError;
      }
      lastNetworkError = lastError;
      consecutiveNetworkErrors += 1;
      // Fail fast when network/DNS/proxy is unreachable across repeated GitHub dir probes
      if (
        resolved.github?.kind === 'dir' &&
        !hadAnyHttpResponse &&
        consecutiveNetworkErrors >= 2
      ) {
        break;
      }
    }
  }

  if (!fetchedText) {
    if (!hadAnyHttpResponse && (lastNetworkError || githubNetworkError)) {
      throw lastNetworkError || githubNetworkError;
    }
    if (resolved.github && resolved.github.kind === 'dir') {
      if (githubApiRateLimited) {
        throw new Error(
          'GitHub API 请求频率受限（HTTP 403），无法自动扫描目录结构；请稍后重试、配置 GITHUB_TOKEN，或直接填写具体文件链接（如 DESIGN.md / catalog.json / tokens.css）。'
        );
      }
      throw new Error(
        `未在 GitHub 仓库 ${resolved.github.owner}/${resolved.github.repo}${resolved.github.subPath ? `/${resolved.github.subPath}` : ''} 中发现可识别的设计规范文件（支持 catalog.json、DESIGN.md 目录、CSS 主题或 W3C Design Tokens）`
      );
    }
    throw lastError || new Error('无法拉取订阅源内容，请检查地址是否有效');
  }

  if (isLikelyHtmlDocument(fetchedText, fetchedContentType)) {
    throw new Error(
      '该地址返回的是 HTML 网页而非设计规范文件；若需从网站提炼视觉风格，请使用「从网址提炼设计规范」功能'
    );
  }

  let filePathHint = '';
  try {
    const parsedFinal = new URL(finalUrl);
    filePathHint = resolved.github?.subPath || decodeURIComponent(parsedFinal.pathname.replace(/^\/+/, ''));
  } catch {
    filePathHint = resolved.github?.subPath || '';
  }
  const baseFileName = filePathHint.split('/').pop() || '';

  const warnings: string[] = [];
  let feedTitle: string | undefined;
  let feedDescription: string | undefined;

  if (fetchedText.trim().startsWith('{')) {
    try {
      const parsedJson = JSON.parse(fetchedText);

      // 3a. W3C DTCG 2025.10 `.resolver.json`
      if (isDtcgResolverObject(parsedJson)) {
        const fallbackName =
          humanizeSlugSegment(baseFileName.replace(/\.resolver\.json$/i, '')) || resolved.defaultName;
        const hydrated = await hydrateDtcgResolverPayload({
          resolverObj: parsedJson,
          resolverUrl: finalUrl,
          displaySourceUrl: resolved.canonicalUrl,
          fallbackName,
          guard: opts?.guard,
        });
        if (hydrated.items.length > 0) {
          return {
            finalUrl,
            feedTitle:
              (typeof parsedJson.name === 'string' && parsedJson.name.trim()) || fallbackName,
            items: hydrated.items,
            warnings: hydrated.warnings,
          };
        }
      }

      // 3b. HiDesign / OpenDesign Catalog JSON with referenced sibling tokens/md
      if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
        const rec = parsedJson as Record<string, unknown>;
        if (Array.isArray(rec.designSystems)) {
          const hydrated = await hydrateCatalogReferencedAssets(rec, finalUrl, {
            guard: opts?.guard,
            maxItems,
          });
          feedTitle = hydrated.feedTitle;
          feedDescription = hydrated.feedDescription;
          warnings.push(...hydrated.warnings);
          return {
            finalUrl,
            feedTitle,
            feedDescription,
            items: [
              {
                kind: 'single-text',
                content: JSON.stringify(hydrated.hydratedPayload),
                fileName: filePathHint || baseFileName,
                sourceUrl: finalUrl,
              },
            ],
            warnings,
          };
        }
      }

      // 3c. Single DTCG `.tokens.json` with cross-file `{...}` references -> probe sibling base files!
      if (/\.tokens\.json$/i.test(baseFileName) || rawJsonHasPotentialCrossFileAliases(fetchedText)) {
        const siblingFiles = await tryHydrateSiblingDtcgBases({
          primaryText: fetchedText,
          primaryFileName: baseFileName || 'theme.tokens.json',
          primaryUrl: finalUrl,
          guard: opts?.guard,
        });
        if (siblingFiles && siblingFiles.length >= 2) {
          return {
            finalUrl,
            feedTitle: resolved.defaultName,
            items: [
              {
                kind: 'dtcg-multi',
                files: siblingFiles,
                sourceUrl: resolved.github ? resolved.canonicalUrl : finalUrl,
                nameHint: humanizeSlugSegment(
                  (filePathHint.split('/').filter(Boolean).slice(-2).join(' ') || baseFileName).replace(
                    /\.tokens\.json$/i,
                    ''
                  )
                ),
              },
            ],
            warnings,
          };
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('SSRF')) {
        throw err;
      }
      // Fall through to normal text parsing
    }
  }

  return {
    finalUrl,
    feedTitle,
    feedDescription,
    items: [
      {
        kind: 'single-text',
        content: fetchedText,
        fileName: filePathHint || baseFileName,
        sourceUrl: resolved.github ? resolved.canonicalUrl : finalUrl,
      },
    ],
    warnings,
  };
}

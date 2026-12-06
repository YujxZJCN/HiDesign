#!/usr/bin/env node
/**
 * Ensures @excalidraw/excalidraw's font assets are locally hosted under
 * `apps/web/public/excalidraw-assets/fonts/` so Excalidraw (`window.EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/'`)
 * never fetches `.woff2` font slices from public `https://esm.sh` CDNs or triggers late
 * font-arrival `#document` layout storms during initial canvas interaction.
 *
 * Idempotent & fast (<5ms no-op when version + file manifest already match).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MONOREPO_ROOT = path.resolve(__dirname, '..');

function collectRelativeFiles(rootDir, currentDir = rootDir, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectRelativeFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      const stat = fs.statSync(abs);
      out.push({
        rel: path.relative(rootDir, abs).split(path.sep).join('/'),
        size: stat.size,
      });
    }
  }
  return out;
}

export function syncExcalidrawFontAssets({
  monorepoRoot = MONOREPO_ROOT,
  quiet = false,
} = {}) {
  const pkgJsonPath = path.join(
    monorepoRoot,
    'node_modules/@excalidraw/excalidraw/package.json'
  );
  const srcFontsDir = path.join(
    monorepoRoot,
    'node_modules/@excalidraw/excalidraw/dist/prod/fonts'
  );
  const destRootDir = path.join(monorepoRoot, 'apps/web/public/excalidraw-assets');
  const destFontsDir = path.join(destRootDir, 'fonts');
  const stampPath = path.join(destRootDir, '.manifest.json');

  if (!fs.existsSync(srcFontsDir) || !fs.existsSync(pkgJsonPath)) {
    throw new Error(
      `[sync-excalidraw-assets] Missing @excalidraw/excalidraw font assets at ${srcFontsDir}`
    );
  }

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const version = String(pkg.version || 'unknown');
  const srcFiles = collectRelativeFiles(srcFontsDir).sort((a, b) =>
    a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0
  );

  if (srcFiles.length === 0) {
    throw new Error(
      `[sync-excalidraw-assets] Expected font files in ${srcFontsDir}, found 0.`
    );
  }

  if (fs.existsSync(stampPath) && fs.existsSync(destFontsDir)) {
    try {
      const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      if (
        stamp &&
        stamp.version === version &&
        stamp.fileCount === srcFiles.length &&
        Array.isArray(stamp.files) &&
        stamp.files.length === srcFiles.length
      ) {
        let allPresent = true;
        for (let i = 0; i < srcFiles.length; i += 1) {
          const expected = srcFiles[i];
          const recorded = stamp.files[i];
          if (!recorded || recorded.rel !== expected.rel || recorded.size !== expected.size) {
            allPresent = false;
            break;
          }
          const destFile = path.join(destFontsDir, expected.rel);
          try {
            const st = fs.statSync(destFile);
            if (!st.isFile() || st.size !== expected.size) {
              allPresent = false;
              break;
            }
          } catch {
            allPresent = false;
            break;
          }
        }
        if (allPresent) {
          return { synced: false, version, fileCount: srcFiles.length, destFontsDir };
        }
      }
    } catch {
      // Re-sync cleanly if manifest is corrupt or out-of-date
    }
  }

  fs.rmSync(destFontsDir, { recursive: true, force: true });
  fs.mkdirSync(destFontsDir, { recursive: true });

  for (const item of srcFiles) {
    const from = path.join(srcFontsDir, item.rel);
    const to = path.join(destFontsDir, item.rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }

  fs.writeFileSync(
    stampPath,
    JSON.stringify(
      {
        version,
        fileCount: srcFiles.length,
        files: srcFiles,
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  if (!quiet) {
    console.log(
      `[sync-excalidraw-assets] Synced ${srcFiles.length} @excalidraw/excalidraw@${version} font assets -> apps/web/public/excalidraw-assets/fonts`
    );
  }
  return { synced: true, version, fileCount: srcFiles.length, destFontsDir };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  syncExcalidrawFontAssets({ quiet: process.argv.includes('--quiet') });
}

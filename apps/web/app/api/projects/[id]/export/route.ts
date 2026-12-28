import { deflateRawSync } from 'node:zlib';
import { NextResponse } from 'next/server';
import { loadDesignSystemBundle, renderProductSpecPdfBuffer } from '@hidesign/agent-core';
import {
  getCustomDsRecord,
  getProjectById,
  listWorkspaceBrandAssets,
  resolveRequestUser,
} from '@hidesign/db';
import {
  buildBrandAssetsFontFaceCss,
  buildW3cDtcgTokensJson,
  isPrototypeDesignSystemOverridden,
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  resolveRequestUiLocale,
} from '@hidesign/shared';
import {
  buildInteractiveMultiPageBundleHtml,
  buildReactAppRouter,
  buildReactTailwindComponent,
  buildReactZipStarterFiles,
  buildStandaloneInlinedHtml,
  buildZipArchive,
} from '../../../../../src/lib/exporters';
import {
  buildInteractiveNextJsBundle,
  buildInteractiveNextJsScreen,
  buildInteractiveVue3Bundle,
  buildInteractiveVue3Sfc,
} from '../../../../../src/lib/interactiveCodeExporter';
import {
  buildHiDesignProjectArchiveJson,
  buildMergedProductSpecDocument,
  buildStructuredPrdMarkdown,
} from '../../../../../src/lib/productSpecExporter';
import { formatDesignSystemCompactLabel } from '../../../../../src/lib/designSystemDisplay';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await context.params;
  const rawProject = await getProjectById(id, user.workspaceId);
  if (!rawProject) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }
  const project = normalizeProjectScreens(rawProject);

  const url = new URL(request.url);
  const format = url.searchParams.get('format') || 'zip';
  const targetFile = url.searchParams.get('file') || resolveEntryScreenFilePath(project);

  const [dsBundle, brandAssets] = await Promise.all([
    loadDesignSystemBundle(project.productGraph.designSystemSlug, project.workspaceId),
    listWorkspaceBrandAssets(project.workspaceId).catch(() => []),
  ]);
  const brandFontCss = buildBrandAssetsFontFaceCss(brandAssets);
  const runtimeTokensCss = [dsBundle.tokensCss, brandFontCss].filter(Boolean).join('\n');
  let dsHeaderLabel = formatDesignSystemCompactLabel(project.productGraph.designSystemSlug);
  if (dsBundle.isCustom && dsBundle.manifestJson) {
    try {
      const parsed = JSON.parse(dsBundle.manifestJson) as { name?: string };
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        dsHeaderLabel = parsed.name.trim();
      }
    } catch {
      // ignore malformed manifest JSON
    }
  }
  const safeSlug =
    (project.slug || 'hidesign-project').replace(/[^a-zA-Z0-9._-]/g, '_') || 'hidesign-project';

  if (format === 'single-html') {
    const rawHtml = project.files[targetFile] || Object.values(project.files)[0] || '';
    const standalone = buildStandaloneInlinedHtml(
      rawHtml,
      runtimeTokensCss,
      project.productGraph.tweaks,
      { designSystemOverride: isPrototypeDesignSystemOverridden(project) }
    );
    return new Response(standalone, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeSlug}-${targetFile.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
      },
    });
  }

  if (format === 'react-tailwind') {
    const rawHtml = project.files[targetFile] || Object.values(project.files)[0] || '';
    const screenBase = targetFile.replace(/\.html$/i, '') || 'index';
    const tsx = buildReactTailwindComponent({
      componentName: `${project.slug}-${screenBase}`,
      html: rawHtml,
      tokensCss: runtimeTokensCss,
      tweaks: project.productGraph.tweaks,
      designSystemSlug: project.productGraph.designSystemSlug,
      designSystemLabel: dsHeaderLabel,
      designSystemOverride: isPrototypeDesignSystemOverridden(project),
    });
    const inline = url.searchParams.get('preview') === '1';
    return new Response(tsx, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        ...(inline
          ? {}
          : {
              'Content-Disposition': `attachment; filename="${safeSlug}-${screenBase.replace(/[^a-zA-Z0-9._-]/g, '_')}.tsx"`,
            }),
      },
    });
  }

  if (format === 'nextjs-page') {
    const compiled = buildInteractiveNextJsScreen({
      project,
      filePath: targetFile,
      tokensCss: runtimeTokensCss,
      designSystemLabel: dsHeaderLabel,
    });
    const screenBase = targetFile.replace(/\.html$/i, '') || 'index';
    const inline = url.searchParams.get('preview') === '1';
    return new Response(compiled.pageTsx, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        ...(inline
          ? {}
          : {
              'Content-Disposition': `attachment; filename="${safeSlug}-${screenBase.replace(/[^a-zA-Z0-9._-]/g, '_')}-page.tsx"`,
            }),
      },
    });
  }

  if (format === 'nextjs-zip') {
    const nextEntries = buildInteractiveNextJsBundle({
      project,
      tokensCss: runtimeTokensCss,
      designSystemLabel: dsHeaderLabel,
    });
    const nextZip = buildZipArchive(nextEntries, {
      deflateRaw: (raw) => new Uint8Array(deflateRawSync(raw)),
    });
    return new Response(Buffer.from(nextZip), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${safeSlug}-nextjs-app.zip"`,
      },
    });
  }

  if (format === 'vue3-sfc') {
    const compiled = buildInteractiveVue3Sfc({
      project,
      filePath: targetFile,
      tokensCss: runtimeTokensCss,
      designSystemLabel: dsHeaderLabel,
      standaloneStyles: true,
    });
    const screenBase = targetFile.replace(/\.html$/i, '') || 'index';
    const inline = url.searchParams.get('preview') === '1';
    return new Response(compiled.sfcCode, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        ...(inline
          ? {}
          : {
              'Content-Disposition': `attachment; filename="${safeSlug}-${screenBase.replace(/[^a-zA-Z0-9._-]/g, '_')}.vue"`,
            }),
      },
    });
  }

  if (format === 'vue3-zip') {
    const vueEntries = buildInteractiveVue3Bundle({
      project,
      tokensCss: runtimeTokensCss,
      designSystemLabel: dsHeaderLabel,
    });
    const vueZip = buildZipArchive(vueEntries, {
      deflateRaw: (raw) => new Uint8Array(deflateRawSync(raw)),
    });
    return new Response(Buffer.from(vueZip), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${safeSlug}-vue3-app.zip"`,
      },
    });
  }

  if (format === 'interactive-bundle') {
    const reqLocale = resolveRequestUiLocale(request.headers, url.searchParams.get('locale'));
    const bundleHtml = buildInteractiveMultiPageBundleHtml(project, runtimeTokensCss, reqLocale);
    return new Response(bundleHtml, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeSlug}-interactive-bundle.html"`,
      },
    });
  }

  if (format === 'prd-markdown') {
    const reqLocale = resolveRequestUiLocale(request.headers, url.searchParams.get('locale'));
    const markdown = buildStructuredPrdMarkdown(project, {
      tokensCss: dsBundle.tokensCss,
      designMd: dsBundle.designMd,
      designSystemLabel: dsHeaderLabel,
      locale: reqLocale,
    });
    const inline = url.searchParams.get('preview') === '1';
    return new Response(markdown, {
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        ...(inline
          ? {}
          : {
              'Content-Disposition': `attachment; filename="${safeSlug}-prd.md"`,
            }),
      },
    });
  }

  if (format === 'spec-html' || format === 'spec-pdf') {
    const reqLocale = resolveRequestUiLocale(request.headers, url.searchParams.get('locale'));
    const specDoc = buildMergedProductSpecDocument(project, {
      tokensCss: runtimeTokensCss,
      designMd: dsBundle.designMd,
      designSystemLabel: dsHeaderLabel,
      brandAssets,
      locale: reqLocale,
    });
    if (format === 'spec-html') {
      return new Response(specDoc.html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safeSlug}-product-spec.html"`,
        },
      });
    }
    const rendered = await renderProductSpecPdfBuffer({
      html: specDoc.html,
      documentTitle: specDoc.documentTitle,
      subtitle: specDoc.subtitle,
      sections: specDoc.sections,
    });
    return new Response(new Uint8Array(rendered.pdfBuffer), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safeSlug}-product-spec.pdf"`,
        'X-HiDesign-Pdf-Renderer': rendered.renderer,
      },
    });
  }

  if (format === 'dtcg-tokens') {
    const dtcgJson = buildW3cDtcgTokensJson({
      tokensCss: dsBundle.tokensCss,
      designSystemSlug: project.productGraph.designSystemSlug,
      designSystemName: dsHeaderLabel,
      tweaks: project.productGraph.tweaks,
    });
    return new Response(dtcgJson, {
      headers: {
        'Content-Type': 'application/design-tokens+json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeSlug}.tokens.json"`,
      },
    });
  }

  if (format === 'hidesign-json') {
    let customDesignSystem = undefined;
    if (dsBundle.isCustom) {
      const storedCustom = await getCustomDsRecord(
        project.productGraph.designSystemSlug,
        project.workspaceId
      );
      if (storedCustom) {
        customDesignSystem = {
          slug: storedCustom.slug,
          manifest: storedCustom.manifest,
          designMd: storedCustom.designMd,
          tokensCss: storedCustom.tokensCss,
          componentsHtml: storedCustom.componentsHtml,
        };
      }
    }
    const archiveJson = buildHiDesignProjectArchiveJson(project, {
      customDesignSystem,
    });
    return new Response(archiveJson, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeSlug}.hidesign.json"`,
      },
    });
  }

  const entries: Array<{ name: string; content: string }> = [];
  const orderedFiles =
    project.productGraph.screens.length > 0
      ? project.productGraph.screens
          .map((s) => s.filePath)
          .filter((fp) => fp in project.files)
      : Object.keys(project.files);

  const zipDsOverride = isPrototypeDesignSystemOverridden(project);
  for (const filePath of orderedFiles) {
    const html = project.files[filePath] || '';
    entries.push({
      name: filePath,
      content: buildStandaloneInlinedHtml(html, runtimeTokensCss, project.productGraph.tweaks, {
        designSystemOverride: zipDsOverride,
      }),
    });
    const baseName = filePath.replace(/\.html$/i, '') || 'screen';
    entries.push({
      name: `react/${baseName}.tsx`,
      content: buildReactTailwindComponent({
        componentName: `${project.slug}-${baseName}`,
        html,
        tokensCss: runtimeTokensCss,
        tweaks: project.productGraph.tweaks,
        designSystemSlug: project.productGraph.designSystemSlug,
        designSystemLabel: dsHeaderLabel,
        designSystemOverride: zipDsOverride,
      }),
    });
  }
  if (orderedFiles.length >= 2) {
    entries.push({
      name: 'react/AppRouter.tsx',
      content: buildReactAppRouter(project),
    });
  }
  if (orderedFiles.length >= 1) {
    const entryBaseName =
      resolveEntryScreenFilePath(project).replace(/\.html$/i, '') ||
      orderedFiles[0].replace(/\.html$/i, '') ||
      'index';
    entries.push(
      ...buildReactZipStarterFiles({
        projectName: project.name,
        projectSlug: project.slug,
        entryBaseName,
        hasMultiPageRouter: orderedFiles.length >= 2,
      }),
      ...buildInteractiveNextJsBundle({
        project,
        tokensCss: runtimeTokensCss,
        designSystemLabel: dsHeaderLabel,
      }),
      ...buildInteractiveVue3Bundle({
        project,
        tokensCss: runtimeTokensCss,
        designSystemLabel: dsHeaderLabel,
      })
    );
  }
  if (dsBundle.designMd) entries.push({ name: 'DESIGN.md', content: dsBundle.designMd });
  if (dsBundle.tokensCss) {
    entries.push({ name: 'tokens.css', content: dsBundle.tokensCss });
    entries.push({
      name: 'design.tokens.json',
      content: buildW3cDtcgTokensJson({
        tokensCss: dsBundle.tokensCss,
        designSystemSlug: project.productGraph.designSystemSlug,
        designSystemName: dsHeaderLabel,
        tweaks: project.productGraph.tweaks,
      }),
    });
  }
  if (brandFontCss) {
    entries.push({ name: 'brand-fonts.css', content: brandFontCss });
  }
  entries.push({
    name: 'sketch.excalidraw.json',
    content: project.sketchSceneJson || '{}',
  });
  entries.push({
    name: 'hidesign-handoff.mcp.json',
    content: JSON.stringify(
      {
        protocol: 'hidesign-handoff/v1',
        derivedFrom: 'nexu-io/open-design (Apache-2.0)',
        project: {
          id: project.id,
          name: project.name,
          slug: project.slug,
          brief: project.productGraph.brief,
        },
        designSystem: project.productGraph.designSystemSlug,
        prototypeConfig: project.productGraph.prototypeConfig,
        entryFilePath: resolveEntryScreenFilePath(project),
        tweaks: project.productGraph.tweaks,
        screens: project.productGraph.screens,
        files: Object.keys(project.files),
      },
      null,
      2
    ),
  });

  const zipBytes = buildZipArchive(entries, {
    deflateRaw: (raw) => new Uint8Array(deflateRawSync(raw)),
  });
  const zipBuffer = Buffer.from(zipBytes);
  return new Response(zipBuffer, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${safeSlug}-hidesign-bundle.zip"`,
    },
  });
}

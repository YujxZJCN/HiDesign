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
  buildW3cDtcgTokensJson,
  isPrototypeDesignSystemOverridden,
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  resolveRequestUiLocale,
  type DesignSystemLinkedResources,
} from '@hidesign/shared';
import {
  buildEngineeringAssetExportPlan,
  buildInlineExportResourceBundle,
  loadProjectArchiveResourceBundle,
  loadResolvedProjectResourceClosure,
  prefixEngineeringAssetZipEntries,
} from '../../../../../src/lib/resourceExportCompiler';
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
  let dsHeaderLabel = formatDesignSystemCompactLabel(project.productGraph.designSystemSlug);
  let dsLinkedResources: DesignSystemLinkedResources | undefined;
  if (dsBundle.isCustom && dsBundle.manifestJson) {
    try {
      const parsed = JSON.parse(dsBundle.manifestJson) as {
        name?: string;
        linkedResources?: DesignSystemLinkedResources;
      };
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        dsHeaderLabel = parsed.name.trim();
      }
      dsLinkedResources = parsed.linkedResources;
    } catch {
      // ignore malformed manifest JSON
    }
  }

  const resolvedClosure = await loadResolvedProjectResourceClosure(project, {
    tokensCss: dsBundle.tokensCss,
    designSystemLinkedResources: dsLinkedResources,
  });
  const inlineBundle = buildInlineExportResourceBundle(resolvedClosure);
  const brandFontCss = inlineBundle.closureFontFaceCss;
  const runtimeTokensCss = [dsBundle.tokensCss, brandFontCss].filter(Boolean).join('\n');
  const safeSlug =
    (project.slug || 'hidesign-project').replace(/[^a-zA-Z0-9._-]/g, '_') || 'hidesign-project';

  if (format === 'single-html') {
    const rawHtml = project.files[targetFile] || Object.values(project.files)[0] || '';
    const standalone = buildStandaloneInlinedHtml(
      rawHtml,
      runtimeTokensCss,
      project.productGraph.tweaks,
      {
        designSystemOverride: isPrototypeDesignSystemOverridden(project),
        resourceInlineMap: inlineBundle.resourceInlineMap,
        resourceLock: resolvedClosure.effectiveLock,
      }
    );
    return new Response(standalone, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeSlug}-${targetFile.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
      },
    });
  }

  const engPlan = buildEngineeringAssetExportPlan(project.files, resolvedClosure);
  const engTokensCss = [dsBundle.tokensCss, engPlan.engineeringFontFaceCss]
    .filter(Boolean)
    .join('\n');
  const engProject = {
    ...project,
    files: engPlan.rewrittenFiles,
  };

  if (format === 'react-tailwind') {
    const rawHtml = engProject.files[targetFile] || Object.values(engProject.files)[0] || '';
    const screenBase = targetFile.replace(/\.html$/i, '') || 'index';
    const tsx = buildReactTailwindComponent({
      componentName: `${project.slug}-${screenBase}`,
      html: rawHtml,
      tokensCss: engTokensCss,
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
      project: engProject,
      filePath: targetFile,
      tokensCss: engTokensCss,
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
    const nextEntries: Array<{ name: string; content: string | Uint8Array }> = [
      ...buildInteractiveNextJsBundle({
        project: engProject,
        tokensCss: engTokensCss,
        designSystemLabel: dsHeaderLabel,
      }),
      ...prefixEngineeringAssetZipEntries(engPlan.assetZipEntries, 'nextjs'),
    ];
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
      project: engProject,
      filePath: targetFile,
      tokensCss: engTokensCss,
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
    const vueEntries: Array<{ name: string; content: string | Uint8Array }> = [
      ...buildInteractiveVue3Bundle({
        project: engProject,
        tokensCss: engTokensCss,
        designSystemLabel: dsHeaderLabel,
      }),
      ...prefixEngineeringAssetZipEntries(engPlan.assetZipEntries, 'vue'),
    ];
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
    const bundleHtml = buildInteractiveMultiPageBundleHtml(
      project,
      runtimeTokensCss,
      reqLocale,
      {
        resourceInlineMap: inlineBundle.resourceInlineMap,
        resourceLock: resolvedClosure.effectiveLock,
      }
    );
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
      closureResources: resolvedClosure.closureResources,
      effectiveResourceLock: resolvedClosure.effectiveLock,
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
      closureResources: resolvedClosure.closureResources,
      effectiveResourceLock: resolvedClosure.effectiveLock,
      resourceInlineMap: inlineBundle.resourceInlineMap,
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

  const buildFullProjectArchiveJson = async (): Promise<string> => {
    const [storedCustom, resourceBundle] = await Promise.all([
      dsBundle.isCustom
        ? getCustomDsRecord(project.productGraph.designSystemSlug, project.workspaceId)
        : Promise.resolve(null),
      loadProjectArchiveResourceBundle(project, {
        tokensCss: dsBundle.tokensCss,
        designSystemLinkedResources: dsLinkedResources,
      }),
    ]);
    const customDesignSystem = storedCustom
      ? {
          slug: storedCustom.slug,
          manifest: storedCustom.manifest,
          designMd: storedCustom.designMd,
          tokensCss: storedCustom.tokensCss,
          componentsHtml: storedCustom.componentsHtml,
        }
      : undefined;
    return buildHiDesignProjectArchiveJson(project, {
      customDesignSystem,
      resourceBundle,
    });
  };

  if (format === 'hidesign-json') {
    const archiveJson = await buildFullProjectArchiveJson();
    return new Response(archiveJson, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeSlug}.hidesign.json"`,
      },
    });
  }

  const entries: Array<{ name: string; content: string | Uint8Array }> = [];
  const orderedFiles =
    project.productGraph.screens.length > 0
      ? project.productGraph.screens
          .map((s) => s.filePath)
          .filter((fp) => fp in project.files)
      : Object.keys(project.files);

  const zipDsOverride = isPrototypeDesignSystemOverridden(project);
  for (const filePath of orderedFiles) {
    const html = project.files[filePath] || '';
    const engHtml = engProject.files[filePath] || html;
    entries.push({
      name: filePath,
      content: buildStandaloneInlinedHtml(html, runtimeTokensCss, project.productGraph.tweaks, {
        designSystemOverride: zipDsOverride,
        resourceInlineMap: inlineBundle.resourceInlineMap,
        resourceLock: resolvedClosure.effectiveLock,
      }),
    });
    const baseName = filePath.replace(/\.html$/i, '') || 'screen';
    entries.push({
      name: `react/${baseName}.tsx`,
      content: buildReactTailwindComponent({
        componentName: `${project.slug}-${baseName}`,
        html: engHtml,
        tokensCss: engTokensCss,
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
      content: buildReactAppRouter(engProject),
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
        project: engProject,
        tokensCss: engTokensCss,
        designSystemLabel: dsHeaderLabel,
      }),
      ...buildInteractiveVue3Bundle({
        project: engProject,
        tokensCss: engTokensCss,
        designSystemLabel: dsHeaderLabel,
      }),
      ...prefixEngineeringAssetZipEntries(engPlan.assetZipEntries, 'nextjs'),
      ...prefixEngineeringAssetZipEntries(engPlan.assetZipEntries, 'vue'),
      ...prefixEngineeringAssetZipEntries(engPlan.assetZipEntries, 'react'),
      ...engPlan.assetZipEntries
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
    name: 'project.hidesign.json',
    content: await buildFullProjectArchiveJson(),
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

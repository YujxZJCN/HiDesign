import { OpenDesignApp } from '../../../src/components/od/OpenDesignApp';
import { parseProjectRouteQuery, safeDecodeUriSegment } from '../../../src/lib/studioRouting';
import { loadProjectPageBootstrap } from '../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export default async function ProjectDeepLinkPage(context: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ id }, rawSearchParams] = await Promise.all([
    context.params,
    context.searchParams ?? Promise.resolve(undefined),
  ]);
  const projectId = safeDecodeUriSegment(id);
  const initialProjectQuery = parseProjectRouteQuery(rawSearchParams);
  const initialBootstrap = await loadProjectPageBootstrap(projectId);
  return (
    <OpenDesignApp
      initialProjectId={projectId}
      initialProjectQuery={initialProjectQuery}
      initialBootstrap={initialBootstrap}
    />
  );
}

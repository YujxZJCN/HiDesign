import { OpenDesignApp } from '@/components/od/OpenDesignApp';
import { parseHomeRouteQuery } from '@/lib/studioRouting';
import { loadHomePageBootstrap } from '@/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export default async function AllProjectsPage(context: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const rawSearchParams = context?.searchParams ? await context.searchParams : undefined;
  const homeQuery = parseHomeRouteQuery(rawSearchParams);
  const initialBootstrap = await loadHomePageBootstrap();
  return (
    <OpenDesignApp
      initialHomeSection="projects"
      initialHomeQuery={homeQuery}
      initialBootstrap={initialBootstrap}
    />
  );
}

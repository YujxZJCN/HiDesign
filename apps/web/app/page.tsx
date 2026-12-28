import { OpenDesignApp } from '@/components/od/OpenDesignApp';
import { parseHomeRouteQuery } from '@/lib/studioRouting';
import { loadHomePageBootstrap } from '@/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export default async function HomePage(context: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const rawSearchParams = context?.searchParams ? await context.searchParams : undefined;
  const homeQuery = parseHomeRouteQuery(rawSearchParams);
  const section = homeQuery.section ?? 'home';
  const initialBootstrap = await loadHomePageBootstrap({
    includeTrashedProjects: section === 'trash',
  });
  return (
    <OpenDesignApp
      initialHomeSection={section}
      initialHomeQuery={homeQuery}
      initialBootstrap={initialBootstrap}
    />
  );
}

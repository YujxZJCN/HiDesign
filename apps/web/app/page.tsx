import { OpenDesignApp } from '@/components/od/OpenDesignApp';
import { loadHomePageBootstrap } from '@/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const initialBootstrap = await loadHomePageBootstrap();
  return <OpenDesignApp initialBootstrap={initialBootstrap} />;
}

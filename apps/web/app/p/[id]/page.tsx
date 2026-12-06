import { OpenDesignApp } from '../../../src/components/od/OpenDesignApp';
import { loadProjectPageBootstrap } from '../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

function safeDecodeProjectId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export default async function ProjectDeepLinkPage(context: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await context.params;
  const projectId = safeDecodeProjectId(id);
  const initialBootstrap = await loadProjectPageBootstrap(projectId);
  return <OpenDesignApp initialProjectId={projectId} initialBootstrap={initialBootstrap} />;
}

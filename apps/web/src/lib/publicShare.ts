import { loadDesignSystemBundle } from '@hidesign/agent-core';
import {
  normalizeProjectScreens,
  type ProjectRecord,
  type PublicProjectRecord,
} from '@hidesign/shared';

/**
 * Strips private workspace data (internal workspaceId, stageSync metadata, activeVersionByKey,
 * AI chat messages, attachments, internal critiques, internal user IDs/creator attribution, and
 * historical version source/labels/branches/paths/notes) before serving a project over a public share link.
 */
export function sanitizePublicProject(project: ProjectRecord): PublicProjectRecord {
  const normalized = normalizeProjectScreens(project);
  const {
    workspaceId: _stripWorkspaceId,
    stageSync: _stripStageSync,
    activeVersionByKey: _stripActiveVersionByKey,
    ...publicBase
  } = normalized;
  return {
    ...publicBase,
    sketchSceneJson: '{}',
    messages: [],
    critiques: [],
    comments: normalized.comments.map((c) => {
      const { authorUserId: _stripAuthorUserId, mentions, ...publicComment } = c;
      return {
        ...publicComment,
        ...(Array.isArray(mentions) && mentions.length > 0
          ? {
              mentions: mentions.map((m) => ({
                userId: '',
                name: m.name,
              })),
            }
          : {}),
      };
    }),
    // Preserve versions.length for comment anchor resolution without exposing any private
    // version history metadata (labels, deleted file names, branch names, creator identities, notes, or contents).
    versions: normalized.versions.map((v, idx) => ({
      id: `pub-v-${idx + 1}`,
      projectId: normalized.id,
      parentVersionId: null,
      branchName: '',
      stage: v.stage,
      kind: v.kind,
      filePath: '',
      label: '',
      content: '',
      createdAt: v.createdAt,
    })),
  };
}

export interface PublicShareResponseData {
  project: PublicProjectRecord;
  tokensCss: string;
  designSystemLabel?: string;
}

/**
 * Resolves the sanitized public share payload, active design system `tokensCss`,
 * and human-readable `designSystemLabel` for workspace custom design systems so the
 * public share header never exposes raw `custom-*` slugs or internal workspace IDs.
 */
export async function buildPublicShareResponseData(
  project: ProjectRecord
): Promise<PublicShareResponseData> {
  let tokensCss = '';
  let designSystemLabel = '';
  try {
    const ds = await loadDesignSystemBundle(
      project.productGraph.designSystemSlug,
      project.workspaceId
    );
    tokensCss = ds.tokensCss;
    if (ds.isCustom && ds.manifestJson) {
      try {
        const parsed = JSON.parse(ds.manifestJson) as { name?: string };
        if (typeof parsed.name === 'string' && parsed.name.trim()) {
          designSystemLabel = parsed.name.trim();
        }
      } catch {
        // Ignore malformed custom manifest JSON
      }
    }
  } catch {
    tokensCss = '';
  }
  return {
    project: sanitizePublicProject(project),
    tokensCss,
    designSystemLabel: designSystemLabel || undefined,
  };
}

import crypto from 'node:crypto';
import {
  buildShowcaseProjectRecord,
  SHOWCASE_BLUEPRINT_CATALOG,
  type ProjectRecord,
  type ShowcaseBlueprintSummary,
  type UiLocale,
} from '@hidesign/shared';
import { generateHighEntropyShareSlug, saveProject } from './repository';

export function listShowcaseBlueprints(): readonly ShowcaseBlueprintSummary[] {
  return SHOWCASE_BLUEPRINT_CATALOG;
}

/**
 * Instantiates a built-in keyless 3-stage interactive showcase project inside `workspaceId`
 * ONLY when explicitly requested by the user (never auto-seeding or polluting `.hidesign-data/`).
 */
export async function instantiateShowcaseProject(options?: {
  workspaceId?: string;
  slug?: string;
  locale?: UiLocale;
}): Promise<ProjectRecord> {
  const workspaceId = (options?.workspaceId || 'ws-demo').trim() || 'ws-demo';
  const id = `proj-show-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const record = buildShowcaseProjectRecord({
    id,
    workspaceId,
    shareSlug: generateHighEntropyShareSlug(),
    slug: options?.slug,
    locale: options?.locale,
  });
  return saveProject(record);
}

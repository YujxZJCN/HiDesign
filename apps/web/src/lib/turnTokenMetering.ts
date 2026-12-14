import type { AgentRunRequest, AgentRunResponse, ProjectRecord } from '@hidesign/shared';

function computeStringIncrementalChars(before: string, after: string): number {
  if (!after || before === after) return 0;
  if (!before) return after.length;

  // Estimate newly written / replaced lines rather than re-billing unchanged 50KB HTML
  const beforeLines = new Set(
    before
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
  );
  let addedLineChars = 0;
  for (const rawLine of after.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!beforeLines.has(trimmed)) {
      addedLineChars += rawLine.length + 1;
    }
  }
  const lengthDelta = Math.max(0, after.length - before.length);
  return Math.min(after.length, Math.max(addedLineChars, lengthDelta));
}

/**
 * Fallback token estimator when an upstream model/CLI omits explicit token usage.
 * Strictly bills ONLY the incremental diff produced in the current turn (prompt + reply +
 * thinking + newly added/modified HTML, sketch, or productGraph content), never re-billing
 * pre-existing unchanged project HTML files on short conversational turns.
 */
export function estimateIncrementalTurnTokens(
  projectBeforeRun: ProjectRecord | null | undefined,
  result: Pick<AgentRunResponse, 'project' | 'reply' | 'thinking'>,
  request: Pick<AgentRunRequest, 'prompt' | 'quotedContext'>
): number {
  const beforeFiles = projectBeforeRun?.files || {};
  const afterFiles = result.project?.files || {};

  let htmlDeltaChars = 0;
  for (const [filePath, afterHtml] of Object.entries(afterFiles)) {
    const beforeHtml = beforeFiles[filePath] || '';
    htmlDeltaChars += computeStringIncrementalChars(beforeHtml, afterHtml || '');
  }

  const beforeSketch = projectBeforeRun?.sketchSceneJson || '';
  const afterSketch = result.project?.sketchSceneJson || '';
  const sketchDeltaChars = computeStringIncrementalChars(beforeSketch, afterSketch);

  let graphDeltaChars = 0;
  if (result.project?.productGraph) {
    const beforeGraph = projectBeforeRun?.productGraph
      ? JSON.stringify({
          brief: projectBeforeRun.productGraph.brief,
          tensionCards: projectBeforeRun.productGraph.tensionCards,
          genuiSurfaces: projectBeforeRun.productGraph.genuiSurfaces,
        })
      : '';
    const afterGraph = JSON.stringify({
      brief: result.project.productGraph.brief,
      tensionCards: result.project.productGraph.tensionCards,
      genuiSurfaces: result.project.productGraph.genuiSurfaces,
    });
    graphDeltaChars = computeStringIncrementalChars(beforeGraph, afterGraph);
  }

  const artifactDeltaChars = Math.min(
    htmlDeltaChars + sketchDeltaChars + graphDeltaChars,
    60_000
  );

  const rawChars =
    (request.prompt?.length || 0) +
    (request.quotedContext?.length || 0) +
    (result.reply?.length || 0) +
    (result.thinking?.length || 0) +
    artifactDeltaChars;

  return Math.max(1, Math.ceil(rawChars / 3.5));
}

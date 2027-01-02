import { generateText } from 'ai';
import {
  translateUiText,
  type ByokProviderConfig,
  type UiLocale,
} from '@hidesign/shared';
import { generateLocalCliText } from './localCliRunner';
import { formatModelErrorForUser, resolveModelRuntime } from './modelRouter';

export type TranspileTargetFramework = 'react-nextjs' | 'vue3';

export interface AiComponentizePrototypeInput {
  framework: TranspileTargetFramework;
  projectName: string;
  filePath: string;
  rawHtml: string;
  tokensCss: string;
  deterministicBaselineCode: string;
  byok?: ByokProviderConfig;
  locale?: UiLocale;
  signal?: AbortSignal;
}

export interface AiComponentizePrototypeOutput {
  code: string;
  childComponents: Array<{ fileName: string; code: string }>;
  usedAi: boolean;
  estimatedTokens: number;
}

function parseAiComponentizeJson(rawText: string): {
  code: string;
  childComponents: Array<{ fileName: string; code: string }>;
} | null {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return null;
  const fenceStripped = trimmed
    .replace(/^```(?:json|tsx?|vue)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = fenceStripped.indexOf('{');
  const lastBrace = fenceStripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(fenceStripped.slice(firstBrace, lastBrace + 1)) as {
        code?: unknown;
        childComponents?: unknown;
      };
      if (typeof parsed.code === 'string' && parsed.code.trim().length > 40) {
        const children = Array.isArray(parsed.childComponents)
          ? parsed.childComponents
              .filter(
                (c): c is { fileName: string; code: string } =>
                  Boolean(
                    c &&
                      typeof c === 'object' &&
                      typeof (c as any).fileName === 'string' &&
                      typeof (c as any).code === 'string' &&
                      (c as any).code.trim().length > 10
                  )
              )
              .slice(0, 8)
          : [];
        return { code: parsed.code.trim(), childComponents: children };
      }
    } catch {
      // fall through to code-block fallback
    }
  }
  // If model returned direct source code instead of JSON wrapper
  if (
    fenceStripped.includes('export ') ||
    fenceStripped.includes('<script setup') ||
    fenceStripped.includes('<template>')
  ) {
    return { code: fenceStripped, childComponents: [] };
  }
  return null;
}

export async function aiComponentizePrototypeScreen(
  input: AiComponentizePrototypeInput
): Promise<AiComponentizePrototypeOutput> {
  const resolved = resolveModelRuntime(input.byok);
  if (!resolved) {
    return {
      code: input.deterministicBaselineCode,
      childComponents: [],
      usedAi: false,
      estimatedTokens: 0,
    };
  }

  const systemPrompt =
    input.framework === 'vue3'
      ? 'You are a principal Vue 3 + TypeScript frontend architect. Convert the provided HiDesign HTML5 prototype and baseline SFC into idiomatic, interactive Vue 3 `<script setup lang="ts">` code using real `ref`/`reactive` state, typed Props/Emits child components, `v-model`, `v-if`, and Tailwind CSS / CSS variables. Never use `v-html` shells for interactive UI. Replace any HiDesign sandbox `window.HiDesignAssets` calls (`getDataset`, `loadJson`, `playAudio`, `mountSprite`, `mountMotion`) or `data-hd-dataset`/`data-hd-field` bindings with native Vue 3 typed state (`ref<Row[]>([...sampleRows])` + `onMounted(() => fetch("/assets/data/...").then(...))`, `new Audio("/assets/media/...").play()`, and native `<canvas>`/media bindings) so exported code has zero dependency on `window.HiDesignAssets`. Return strictly a JSON object: {"code": "<main .vue SFC>", "childComponents": [{"fileName": "ExampleCard.vue", "code": "<child .vue SFC>"}]}.'
      : 'You are a principal React 19 / Next.js 15 App Router + TypeScript frontend architect. Convert the provided HiDesign HTML5 prototype and baseline TSX into idiomatic, interactive Next.js Client Component TSX (`"use client"`) using real `useState` hooks for tabs/modals/drawers/forms/viewStates, typed Props child components, Next.js `<Link>` / `useRouter`, and Tailwind CSS / CSS variables. Never emit static `dangerouslySetInnerHTML` shells. Replace any HiDesign sandbox `window.HiDesignAssets` calls (`getDataset`, `loadJson`, `playAudio`, `mountSprite`, `mountMotion`) or `data-hd-dataset`/`data-hd-field` bindings with native React typed state (`useState<Row[]>([...sampleRows])` + `useEffect(() => { fetch("/assets/data/...").then(...); }, [])`, `new Audio("/assets/media/...").play()`, and native `<canvas>`/media bindings) so exported code has zero dependency on `window.HiDesignAssets`. Return strictly a JSON object: {"code": "<main page.tsx>", "childComponents": [{"fileName": "ExampleCard.tsx", "code": "<child .tsx>"}]}.';

  const prompt = [
    `Project: ${input.projectName} (${input.filePath})`,
    `Target Framework: ${input.framework}`,
    '',
    'Design System CSS Variables & Compiled Asset Context (excerpt):',
    input.tokensCss.slice(0, 6000),
    '',
    'Prototype HTML + Inline Script Source:',
    input.rawHtml.slice(0, 22_000),
    '',
    'Deterministic Compiler Baseline:',
    input.deterministicBaselineCode.slice(0, 14_000),
  ].join('\n');

  const controller = new AbortController();
  const timeoutMs = resolved.kind === 'local-cli' ? 90_000 : 55_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    let rawOutput = '';
    let usedTokens = 1800;
    if (resolved.kind === 'local-cli') {
      const cliRes = await generateLocalCliText({
        provider: resolved.provider,
        model: resolved.explicitModel,
        systemPrompt,
        prompt,
        signal: controller.signal,
        timeoutMs,
      });
      rawOutput = cliRes.text;
    } else {
      const genRes = await generateText({
        model: resolved.model,
        system: systemPrompt,
        prompt,
        temperature: 0.2,
        maxTokens: 8192,
        abortSignal: controller.signal,
      });
      rawOutput = genRes.text;
      usedTokens = genRes.usage?.totalTokens || usedTokens;
    }

    const parsed = parseAiComponentizeJson(rawOutput);
    if (!parsed) {
      return {
        code: input.deterministicBaselineCode,
        childComponents: [],
        usedAi: false,
        estimatedTokens: usedTokens,
      };
    }

    return {
      code: parsed.code,
      childComponents: parsed.childComponents,
      usedAi: true,
      estimatedTokens: usedTokens,
    };
  } catch (err) {
    const formatted = formatModelErrorForUser(err, resolved.provider, resolved.modelId);
    const errText =
      input.locale === 'en' ? translateUiText(formatted.error, 'en') : formatted.error;
    throw new Error(errText);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}

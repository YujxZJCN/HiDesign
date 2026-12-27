import { NextResponse } from 'next/server';
import { checkRateLimit, importDesignSystems } from '@hidesign/agent-core';
import { resolveRequestUser } from '@hidesign/db';
import type { ImportDesignSystemRequest } from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_IMPORT_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

function getImportRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_ASSETS_IMPORT_RATE_LIMIT_PER_MIN || 20);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20;
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const rl = await checkRateLimit(
      `assets:import:${user.workspaceId}`,
      getImportRateLimitPerMin(),
      60
    );
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '导入设计规范过于频繁，请稍后再试') },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(rl.limit),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<ImportDesignSystemRequest>(request, {
      maxBytes: API_BODY_LIMIT_IMPORT_BYTES,
      invalidBodyError: 'Invalid JSON request body',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    const hasInput =
      Boolean(body.content?.trim()) ||
      Boolean(body.url?.trim()) ||
      (Array.isArray(body.files) && body.files.length > 0);
    if (!hasInput) {
      return NextResponse.json(
        { error: localizeRequestError(request, '请提供要导入的文件、粘贴内容或远程文件地址') },
        { status: 400 }
      );
    }

    const result = await importDesignSystems(body, user.workspaceId);
    return NextResponse.json(result, { status: body.previewOnly ? 200 : 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isClientErr =
      msg.includes('SSRF') ||
      msg.includes('解析失败') ||
      msg.includes('未能识别') ||
      msg.includes('无法识别') ||
      msg.includes('为空') ||
      msg.includes('请至少选择') ||
      msg.includes('格式不正确') ||
      msg.includes('仅支持') ||
      msg.includes('HTML 网页') ||
      msg.includes('未在 GitHub 仓库') ||
      msg.includes('未发现可识别') ||
      msg.includes('未找到可识别') ||
      msg.startsWith('Invalid');
    const isUpstreamErr =
      msg.includes('超时') ||
      msg.includes('HTTP ') ||
      msg.includes('无法拉取') ||
      msg.includes('无法连接') ||
      msg.includes('网络请求失败') ||
      msg.includes('频率受限') ||
      msg.includes('fetch failed');
    const status = isClientErr ? 400 : isUpstreamErr ? 502 : 500;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}

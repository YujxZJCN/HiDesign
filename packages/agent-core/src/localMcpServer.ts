import crypto from 'node:crypto';
import http from 'node:http';
import type { Socket } from 'node:net';
import { zodSchema } from 'ai';
import type { z } from 'zod';

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: z.ZodTypeAny;
  readOnly?: boolean;
  destructive?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute: (args: any) => Promise<unknown>;
}

export interface RunningLocalMcpServer {
  url: string;
  port: number;
  token: string;
  sessionId: string;
  toolNames: string[];
  close: () => Promise<void>;
}

const MAX_MCP_BODY_BYTES = 10 * 1024 * 1024; // 10 MB cap for large HTML prototypes

function stripSchemaMeta(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(stripSchemaMeta);
  }
  if (!node || typeof node !== 'object') {
    return node;
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === '$schema') continue;
    out[k] = stripSchemaMeta(v);
  }
  return out;
}

/**
 * Exports a clean Draft-07 JSON Schema object suitable for MCP `tools/list` (`inputSchema`)
 * compatible with both Codex (`rmcp` / OpenAI) and Claude Code CLI.
 */
export function zodToMcpInputSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const raw = zodSchema(schema).jsonSchema as Record<string, unknown>;
  const cleaned = stripSchemaMeta(raw) as Record<string, unknown>;
  if (cleaned.type !== 'object') {
    cleaned.type = 'object';
  }
  if (!cleaned.properties || typeof cleaned.properties !== 'object') {
    cleaned.properties = {};
  }
  return cleaned;
}

function timingSafeBearerMatch(headerVal: string | undefined, expectedToken: string): boolean {
  if (!headerVal || !headerVal.startsWith('Bearer ')) {
    return false;
  }
  const actual = Buffer.from(headerVal.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Starts an ephemeral per-run Streamable HTTP MCP server bound strictly to `127.0.0.1:0`
 * with a per-run 256-bit Bearer token and a single-run execution mutex that serializes
 * tool calls against the in-memory `ProjectRecord`.
 */
export async function startLocalMcpServer(
  tools: AgentToolDefinition[],
  opts?: { onToolBoundary?: () => void; onActivity?: () => void; signal?: AbortSignal }
): Promise<RunningLocalMcpServer> {
  const token = crypto.randomBytes(32).toString('hex');
  const sessionId = `hidesign-${crypto.randomBytes(8).toString('hex')}`;
  let closed = false;

  const toolMap = new Map<string, AgentToolDefinition>();
  const mcpToolDescriptors = tools.map((t) => {
    toolMap.set(t.name, t);
    return {
      name: t.name,
      description: t.description,
      inputSchema: zodToMcpInputSchema(t.parameters),
      annotations: {
        readOnlyHint: Boolean(t.readOnly),
        destructiveHint: Boolean(t.destructive),
        idempotentHint: Boolean(t.readOnly),
        openWorldHint: false,
      },
    };
  });

  // Single-run execution mutex: guarantees strictly sequential ProjectRecord mutations
  let execChain: Promise<unknown> = Promise.resolve();
  const withRunMutex = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = execChain.then(fn, fn);
    execChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const sendJson = (
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>
  ) => {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(body);
  };

  const sockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }

    if (!timingSafeBearerMatch(req.headers.authorization, token)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    opts?.onActivity?.();

    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let abortedTooLarge = false;

    req.on('error', () => {
      abortedTooLarge = true;
    });

    req.on('data', (chunk: Buffer) => {
      if (abortedTooLarge) return;
      if (chunk.length > 0) {
        opts?.onActivity?.();
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_MCP_BODY_BYTES) {
        abortedTooLarge = true;
        sendJson(res, 413, { error: 'Payload Too Large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (abortedTooLarge || res.writableEnded) return;
      let parsedBody: unknown;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        parsedBody = JSON.parse(raw);
      } catch {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }

      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      const msg = parsedBody as JsonRpcRequest;

      const method = typeof msg.method === 'string' ? msg.method : '';
      const hasId = msg.id !== undefined;

      // JSON-RPC notifications (no `id`) receive 202 Accepted
      if (!hasId) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (method === 'initialize') {
        const clientProto =
          typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion.trim()
            ? msg.params.protocolVersion.trim()
            : '2025-03-26';
        sendJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: clientProto,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: {
                name: 'hidesign-local-mcp',
                version: '0.2.1',
              },
            },
          },
          { 'Mcp-Session-Id': sessionId }
        );
        return;
      }

      if (method === 'ping' || method === 'server/discover') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        });
        return;
      }

      if (method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: mcpToolDescriptors,
          },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName =
          typeof msg.params?.name === 'string' ? msg.params.name.trim() : '';
        const rawArgs =
          msg.params?.arguments && typeof msg.params.arguments === 'object'
            ? msg.params.arguments
            : {};

        const toolDef = toolMap.get(toolName);
        if (!toolDef) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: `Tool "${toolName}" is not available in the current stage. Allowed tools: ${Array.from(toolMap.keys()).join(', ')}`,
                  }),
                },
              ],
              isError: true,
            },
          });
          return;
        }

        void withRunMutex(async () => {
          if (closed || opts?.signal?.aborted) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ ok: false, error: 'Run was aborted' }),
                  },
                ],
                isError: true,
              },
            });
            return;
          }
          opts?.onToolBoundary?.();
          const parsed = toolDef.parameters.safeParse(rawArgs);
          if (!parsed.success) {
            const issues = parsed.error.issues
              .slice(0, 6)
              .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
              .join('; ');
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      error: `Invalid arguments for ${toolName}: ${issues}`,
                    }),
                  },
                ],
                isError: true,
              },
            });
            return;
          }

          try {
            opts?.onActivity?.();
            const output = await toolDef.execute(parsed.data);
            opts?.onActivity?.();
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text:
                      typeof output === 'string'
                        ? output
                        : JSON.stringify(output ?? { ok: true }),
                  },
                ],
                isError: false,
              },
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ ok: false, error: errMsg }),
                  },
                ],
                isError: true,
              },
            });
          }
        });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32601,
          message: `Method not found: ${method}`,
        },
      });
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind local MCP server to ephemeral loopback port');
  }

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const s of sockets) {
        s.destroy();
      }
      sockets.clear();
    });
  };

  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    port: addr.port,
    token,
    sessionId,
    toolNames: tools.map((t) => t.name),
    close,
  };
}

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { parseEnvBooleanFlag } from '@hidesign/shared';
import { resolveDataRoot } from './storage';

export type EmailDeliveryMode = 'smtp' | 'resend' | 'local-outbox';

export interface MailerCapabilities {
  configured: boolean;
  mode: EmailDeliveryMode;
  from: string;
}

export interface SendMailInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
  kind?: 'password_reset' | 'password_changed' | 'comment_mention' | 'general';
  meta?: Record<string, string>;
}

export interface EmailOutboxRecord {
  id: string;
  to: string;
  from: string;
  subject: string;
  text: string;
  html?: string;
  kind: string;
  meta?: Record<string, string>;
  transport: EmailDeliveryMode;
  createdAt: string;
}

export interface SendMailResult {
  ok: boolean;
  id: string;
  transport: EmailDeliveryMode;
  error?: string;
}

const OUTBOX_FILE = () => path.join(resolveDataRoot(), 'mail-outbox.json');
const MAX_OUTBOX_RECORDS = 100;

let outboxChain: Promise<unknown> = Promise.resolve();
function withOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = outboxChain.then(fn, fn);
  outboxChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function resolveFromAddress(env: NodeJS.ProcessEnv = process.env): string {
  return (
    (env.SMTP_FROM || '').trim() ||
    (env.HIDESIGN_EMAIL_FROM || '').trim() ||
    'HiDesign <no-reply@hidesign.local>'
  );
}

function extractBareEmail(addr: string): string {
  const m = addr.match(/<([^>]+)>/);
  return (m ? m[1] : addr).trim();
}

export function getMailerCapabilities(
  env: NodeJS.ProcessEnv = process.env
): MailerCapabilities {
  const smtpHost = (env.SMTP_HOST || '').trim();
  const resendKey = (env.RESEND_API_KEY || '').trim();
  const from = resolveFromAddress(env);
  if (smtpHost) {
    return { configured: true, mode: 'smtp', from };
  }
  if (resendKey) {
    return { configured: true, mode: 'resend', from };
  }
  return { configured: false, mode: 'local-outbox', from };
}

function encodeMimeHeaderUtf8(value: string): string {
  // Strip CR/LF to prevent SMTP header injection
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function encodeFromHeader(from: string): string {
  const clean = from.replace(/[\r\n]+/g, ' ').trim();
  const match = /^(.*?)<([^<>]+)>$/.exec(clean);
  if (!match) return clean;
  const displayName = match[1].trim();
  const addr = match[2].trim();
  if (!displayName) return `<${addr}>`;
  return `${encodeMimeHeaderUtf8(displayName)} <${addr}>`;
}

function wrapBase64Lines(raw: string): string {
  const b64 = Buffer.from(raw, 'utf8').toString('base64');
  // RFC 2045 §6.8 / RFC 5321 §4.5.3.1.6: wrap base64 body lines at 76 chars (well below 998-byte SMTP line limit)
  return b64.replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
}

function dotStuffSmtpBody(raw: string): string {
  return raw
    .replace(/\r?\n/g, '\r\n')
    .replace(/(^|\r\n)\./g, '$1..');
}

function buildMimeMessage(input: {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  messageId: string;
}): string {
  const dateHeader = new Date().toUTCString();
  const safeTo = input.to.replace(/[\r\n]+/g, '').trim();
  const safeFrom = encodeFromHeader(input.from);
  const baseHeaders = [
    `From: ${safeFrom}`,
    `To: ${safeTo}`,
    `Subject: ${encodeMimeHeaderUtf8(input.subject)}`,
    `Date: ${dateHeader}`,
    `Message-ID: <${input.messageId}@hidesign.local>`,
    'MIME-Version: 1.0',
  ];

  if (!input.html) {
    return [
      ...baseHeaders,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64Lines(input.text),
    ].join('\r\n');
  }

  const boundary = `----hidesign_${crypto.randomBytes(12).toString('hex')}`;
  return [
    ...baseHeaders,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64Lines(input.text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64Lines(input.html),
    `--${boundary}--`,
  ].join('\r\n');
}

/**
 * Pure Node.js RFC 5321/3207 SMTP client supporting plain SMTP, STARTTLS (587),
 * implicit TLS (465), AUTH PLAIN, and AUTH LOGIN with zero external dependencies.
 */
async function sendViaSmtp(
  input: SendMailInput,
  from: string,
  messageId: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const host = (env.SMTP_HOST || '').trim();
  const portRaw = Number(env.SMTP_PORT || '');
  const secureFlag = parseEnvBooleanFlag(env.SMTP_SECURE);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? Math.floor(portRaw) : secureFlag ? 465 : 587;
  const implicitTls = secureFlag === true || port === 465;
  const rejectUnauthorized = parseEnvBooleanFlag(env.SMTP_TLS_REJECT_UNAUTHORIZED) !== false;
  const user = (env.SMTP_USER || '').trim();
  const pass = env.SMTP_PASS || '';
  const ehloHost = (env.SMTP_HELO_HOST || 'hidesign.local').replace(/[^a-zA-Z0-9.-]/g, '') || 'hidesign.local';

  const tlsServerName = net.isIP(host) === 0 ? host : undefined;

  let socket: net.Socket | tls.TLSSocket = implicitTls
    ? tls.connect({
        host,
        port,
        ...(tlsServerName ? { servername: tlsServerName } : {}),
        rejectUnauthorized,
      })
    : net.connect({ host, port });

  const timeoutMs = 15_000;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`SMTP 连接超时 (${host}:${port})`));
    }, timeoutMs);
    const onConnect = () => {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('secureConnect', onConnect);
      reject(err);
    };
    socket.once(implicitTls ? 'secureConnect' : 'connect', onConnect);
    socket.once('error', onError);
  });

  let readBuf = '';
  let waiter: {
    resolve: (res: { code: number; lines: string[] }) => void;
    reject: (err: Error) => void;
  } | null = null;
  const pendingResponses: Array<{ code: number; lines: string[] }> = [];
  let fatalError: Error | null = null;
  let accumulatedLines: string[] = [];

  const attachSocketListeners = (sock: net.Socket | tls.TLSSocket) => {
    // Keep underlying socket in raw Buffer mode so STARTTLS `tls.connect({ socket })` receives pristine binary records
    sock.on('data', (chunk: Buffer | string) => {
      readBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      let idx = readBuf.indexOf('\n');
      while (idx >= 0) {
        const line = readBuf.slice(0, idx).replace(/\r$/, '');
        readBuf = readBuf.slice(idx + 1);
        idx = readBuf.indexOf('\n');
        if (!line) continue;
        accumulatedLines.push(line);
        const match = /^(\d{3})([ -])/.exec(line);
        if (match && match[2] === ' ') {
          const response = { code: Number(match[1]), lines: accumulatedLines };
          accumulatedLines = [];
          if (waiter) {
            const w = waiter;
            waiter = null;
            w.resolve(response);
          } else {
            pendingResponses.push(response);
          }
        }
      }
    });
    sock.on('error', (err) => {
      fatalError = err;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.reject(err);
      }
    });
    sock.on('close', () => {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.reject(fatalError || new Error('SMTP 连接提前关闭'));
      }
    });
  };

  attachSocketListeners(socket);

  const readResponse = (): Promise<{ code: number; lines: string[] }> => {
    if (pendingResponses.length > 0) {
      return Promise.resolve(pendingResponses.shift()!);
    }
    if (fatalError) return Promise.reject(fatalError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter = null;
        reject(new Error('SMTP 响应超时'));
      }, timeoutMs);
      waiter = {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  };

  const sendCommand = async (cmd: string, expectedCodes: number[]): Promise<{ code: number; lines: string[] }> => {
    socket.write(`${cmd}\r\n`);
    const res = await readResponse();
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP 错误 (${res.code}): ${res.lines.join(' | ')}`);
    }
    return res;
  };

  try {
    const greeting = await readResponse();
    if (greeting.code !== 220) {
      throw new Error(`SMTP 握手失败 (${greeting.code}): ${greeting.lines.join(' | ')}`);
    }

    let ehlo = await sendCommand(`EHLO ${ehloHost}`, [250]);
    const supportsStartTls = ehlo.lines.some((l) => /STARTTLS/i.test(l));

    if (!implicitTls && supportsStartTls && secureFlag !== false) {
      await sendCommand('STARTTLS', [220]);
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('close');
      readBuf = '';
      accumulatedLines = [];
      const tlsSocket = tls.connect({
        socket,
        ...(tlsServerName ? { servername: tlsServerName } : {}),
        rejectUnauthorized,
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          tlsSocket.destroy();
          reject(new Error(`SMTP STARTTLS 握手超时 (${host}:${port})`));
        }, timeoutMs);
        const onSecure = () => {
          clearTimeout(timer);
          tlsSocket.off('error', onErr);
          resolve();
        };
        const onErr = (err: Error) => {
          clearTimeout(timer);
          tlsSocket.off('secureConnect', onSecure);
          reject(err);
        };
        tlsSocket.once('secureConnect', onSecure);
        tlsSocket.once('error', onErr);
      });
      socket = tlsSocket;
      attachSocketListeners(socket);
      ehlo = await sendCommand(`EHLO ${ehloHost}`, [250]);
    }

    if (user) {
      const supportsPlain = ehlo.lines.some((l) => /AUTH[ =].*\bPLAIN\b/i.test(l));
      if (supportsPlain) {
        const plainToken = Buffer.from(`\u0000${user}\u0000${pass}`, 'utf8').toString('base64');
        await sendCommand(`AUTH PLAIN ${plainToken}`, [235]);
      } else {
        await sendCommand('AUTH LOGIN', [334]);
        await sendCommand(Buffer.from(user, 'utf8').toString('base64'), [334]);
        await sendCommand(Buffer.from(pass, 'utf8').toString('base64'), [235]);
      }
    }

    const envelopeFrom = extractBareEmail(from).replace(/[\r\n<>]+/g, '');
    const envelopeTo = extractBareEmail(input.to).replace(/[\r\n<>]+/g, '');
    await sendCommand(`MAIL FROM:<${envelopeFrom}>`, [250]);
    await sendCommand(`RCPT TO:<${envelopeTo}>`, [250, 251]);
    await sendCommand('DATA', [354]);

    const mime = buildMimeMessage({
      from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
      messageId,
    });
    socket.write(`${dotStuffSmtpBody(mime)}\r\n.\r\n`);
    const dataRes = await readResponse();
    if (dataRes.code !== 250) {
      throw new Error(`SMTP 投递失败 (${dataRes.code}): ${dataRes.lines.join(' | ')}`);
    }
    await sendCommand('QUIT', [221]).catch(() => undefined);
  } finally {
    socket.destroy();
  }
}

async function sendViaResend(
  input: SendMailInput,
  from: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const apiKey = (env.RESEND_API_KEY || '').trim();
  const baseUrl = (env.RESEND_API_BASE_URL || 'https://api.resend.com').replace(/\/+$/, '');
  const res = await fetch(`${baseUrl}/emails`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [input.to],
      subject: input.subject,
      text: input.text,
      ...(input.html ? { html: input.html } : {}),
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Resend 邮件发送失败 (${res.status}): ${errText.slice(0, 200)}`);
  }
}

export async function readLocalMailOutbox(): Promise<EmailOutboxRecord[]> {
  try {
    const raw = await fs.readFile(OUTBOX_FILE(), 'utf8');
    const parsed = JSON.parse(raw) as { messages?: EmailOutboxRecord[] };
    return Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    return [];
  }
}

async function appendLocalMailOutbox(record: EmailOutboxRecord): Promise<void> {
  await withOutboxLock(async () => {
    const existing = await readLocalMailOutbox();
    const next = [record, ...existing].slice(0, MAX_OUTBOX_RECORDS);
    const filePath = OUTBOX_FILE();
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify({ messages: next }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmpPath, filePath);
  });
}

export async function sendMail(
  input: SendMailInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<SendMailResult> {
  const caps = getMailerCapabilities(env);
  const id = `mail-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const createdAt = new Date().toISOString();

  if (caps.mode === 'smtp') {
    try {
      await sendViaSmtp(input, caps.from, id, env);
      return { ok: true, id, transport: 'smtp' };
    } catch (err) {
      return {
        ok: false,
        id,
        transport: 'smtp',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (caps.mode === 'resend') {
    try {
      await sendViaResend(input, caps.from, env);
      return { ok: true, id, transport: 'resend' };
    } catch (err) {
      return {
        ok: false,
        id,
        transport: 'resend',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Zero-config local outbox fallback: persists structured mail in `.hidesign-data/mail-outbox.json`
  await appendLocalMailOutbox({
    id,
    to: input.to,
    from: caps.from,
    subject: input.subject,
    text: input.text,
    html: input.html,
    kind: input.kind || 'general',
    meta: input.meta,
    transport: 'local-outbox',
    createdAt,
  });
  return { ok: true, id, transport: 'local-outbox' };
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function sendPasswordResetEmail(
  input: {
    to: string;
    userName: string;
    resetUrl: string;
    expiresInMinutes: number;
    locale?: 'zh' | 'en';
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<SendMailResult> {
  const isEn = input.locale === 'en';
  const safeName = escapeHtml(input.userName);
  const safeUrl = escapeHtml(input.resetUrl);
  const subject = isEn
    ? '[HiDesign] Reset your sign-in password'
    : '【HiDesign】重置你的登录密码';
  const text = isEn
    ? [
        `Hi ${input.userName},`,
        '',
        'We received a request to reset your HiDesign account password. Open the link below to set a new password:',
        input.resetUrl,
        '',
        `This one-time link expires in ${input.expiresInMinutes} minutes.`,
        'If you did not request a password reset, you can safely ignore this email — your password will remain unchanged.',
      ].join('\n')
    : [
        `你好，${input.userName}：`,
        '',
        '我们收到了重置你 HiDesign 账号密码的请求。请点击以下链接设置新密码：',
        input.resetUrl,
        '',
        `该链接将在 ${input.expiresInMinutes} 分钟后失效，且仅可使用一次。`,
        '如果这不是你的操作，请忽略此邮件，你的密码不会被更改。',
      ].join('\n');

  const html = isEn
    ? `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f4f3ef;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#181715;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid rgba(24,23,21,0.1);border-radius:10px;padding:28px;">
    <div style="font-size:16px;font-weight:600;margin-bottom:12px;">Reset your HiDesign password</div>
    <p style="font-size:14px;line-height:1.7;color:#57554e;margin:0 0 18px;">
      Hi ${safeName}, we received a request to reset your sign-in password. Click the button below to choose a new password:
    </p>
    <p style="margin:0 0 20px;">
      <a href="${safeUrl}" style="display:inline-block;background:#181715;color:#ffffff;text-decoration:none;font-size:13px;font-weight:500;padding:10px 20px;border-radius:7px;">
        Reset Password
      </a>
    </p>
    <p style="font-size:12px;line-height:1.6;color:#8a8880;word-break:break-all;margin:0 0 12px;">
      If the button does not work, copy and paste this URL into your browser:<br/>
      <a href="${safeUrl}" style="color:#181715;">${safeUrl}</a>
    </p>
    <p style="font-size:12px;line-height:1.6;color:#8a8880;margin:0;">
      This link is valid for ${input.expiresInMinutes} minutes and can only be used once. If you didn&rsquo;t request this, you can safely ignore this email.
    </p>
  </div>
</body>
</html>`
    : `<!doctype html>
<html lang="zh-CN">
<body style="margin:0;padding:24px;background:#f4f3ef;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans SC',sans-serif;color:#181715;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid rgba(24,23,21,0.1);border-radius:10px;padding:28px;">
    <div style="font-size:16px;font-weight:600;margin-bottom:12px;">重置你的 HiDesign 密码</div>
    <p style="font-size:14px;line-height:1.7;color:#57554e;margin:0 0 18px;">
      你好，${safeName}。我们收到了重置你的账号登录密码的请求，请点击下方按钮设置新密码：
    </p>
    <p style="margin:0 0 20px;">
      <a href="${safeUrl}" style="display:inline-block;background:#181715;color:#ffffff;text-decoration:none;font-size:13px;font-weight:500;padding:10px 20px;border-radius:7px;">
        立即重置密码
      </a>
    </p>
    <p style="font-size:12px;line-height:1.6;color:#8a8880;word-break:break-all;margin:0 0 12px;">
      如果按钮无法点击，请复制以下链接到浏览器打开：<br/>
      <a href="${safeUrl}" style="color:#181715;">${safeUrl}</a>
    </p>
    <p style="font-size:12px;line-height:1.6;color:#8a8880;margin:0;">
      此链接在 ${input.expiresInMinutes} 分钟内有效且仅限使用一次。若非本人操作，请直接忽略此邮件。
    </p>
  </div>
</body>
</html>`;

  return sendMail(
    {
      to: input.to,
      subject,
      text,
      html,
      kind: 'password_reset',
      meta: {
        resetUrl: input.resetUrl,
        expiresInMinutes: String(input.expiresInMinutes),
        locale: isEn ? 'en' : 'zh',
      },
    },
    env
  );
}

export async function sendPasswordChangedEmail(
  input: { to: string; userName: string; locale?: 'zh' | 'en' },
  env: NodeJS.ProcessEnv = process.env
): Promise<SendMailResult> {
  const isEn = input.locale === 'en';
  const safeName = escapeHtml(input.userName);
  const subject = isEn
    ? '[HiDesign] Your password has been changed'
    : '【HiDesign】你的账号密码已成功重置';
  const text = isEn
    ? [
        `Hi ${input.userName},`,
        '',
        'Your HiDesign account password was just updated, and all previous device sessions have been signed out.',
        'If you did not make this change, contact your workspace administrator immediately and reset your password.',
      ].join('\n')
    : [
        `你好，${input.userName}：`,
        '',
        '你的 HiDesign 账号密码刚刚已成功重置，所有旧设备的登录会话已自动注销。',
        '如果这不是你的操作，请立即联系工作空间管理员并重新找回密码。',
      ].join('\n');
  const html = isEn
    ? `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f4f3ef;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#181715;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid rgba(24,23,21,0.1);border-radius:10px;padding:28px;">
    <div style="font-size:16px;font-weight:600;margin-bottom:12px;">Password updated</div>
    <p style="font-size:14px;line-height:1.7;color:#57554e;margin:0;">
      Hi ${safeName}, your HiDesign account password was just updated and previous device sessions were signed out. If you didn&rsquo;t make this change, reset your password immediately and contact your workspace admin.
    </p>
  </div>
</body>
</html>`
    : `<!doctype html>
<html lang="zh-CN">
<body style="margin:0;padding:24px;background:#f4f3ef;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans SC',sans-serif;color:#181715;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid rgba(24,23,21,0.1);border-radius:10px;padding:28px;">
    <div style="font-size:16px;font-weight:600;margin-bottom:12px;">密码已成功重置</div>
    <p style="font-size:14px;line-height:1.7;color:#57554e;margin:0;">
      你好，${safeName}。你的 HiDesign 账号密码刚刚已成功更新，所有旧设备会话已自动下线。如非本人操作，请立即重新重置密码并联系管理员。
    </p>
  </div>
</body>
</html>`;

  return sendMail(
    {
      to: input.to,
      subject,
      text,
      html,
      kind: 'password_changed',
      meta: { locale: isEn ? 'en' : 'zh' },
    },
    env
  );
}

export async function sendMentionNotificationEmail(
  input: {
    to: string;
    recipientName: string;
    actorName: string;
    projectName: string;
    screenFilePath?: string;
    commentBody: string;
    projectUrl?: string;
    locale?: 'zh' | 'en';
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<SendMailResult | null> {
  // Dispatch mention emails automatically when SMTP/Resend is configured (unless disabled),
  // or into local outbox when HIDESIGN_EMAIL_NOTIFICATIONS=true is explicitly opted in.
  const caps = getMailerCapabilities(env);
  const explicitFlag = parseEnvBooleanFlag(env.HIDESIGN_EMAIL_NOTIFICATIONS);
  if (explicitFlag === false) return null;
  if (!caps.configured && explicitFlag !== true) return null;

  const isEn = input.locale === 'en';
  const safeRecipient = escapeHtml(input.recipientName);
  const safeActor = escapeHtml(input.actorName);
  const safeProject = escapeHtml(input.projectName);
  const safeBody = escapeHtml(input.commentBody.slice(0, 600));
  const safeUrl = input.projectUrl ? escapeHtml(input.projectUrl) : '';

  const subject = isEn
    ? `[HiDesign] ${input.actorName} mentioned you in "${input.projectName}"`
    : `【HiDesign】${input.actorName} 在「${input.projectName}」中 @提到了你`;
  const text = isEn
    ? [
        `Hi ${input.recipientName},`,
        '',
        `${input.actorName} mentioned you in a review comment on "${input.projectName}"${input.screenFilePath ? ` (${input.screenFilePath})` : ''}:`,
        `"${input.commentBody.slice(0, 600)}"`,
        ...(input.projectUrl ? ['', `Open project: ${input.projectUrl}`] : []),
      ].join('\n')
    : [
        `你好，${input.recipientName}：`,
        '',
        `${input.actorName} 在项目「${input.projectName}」${input.screenFilePath ? `（${input.screenFilePath}）` : ''}的评审批注中 @提到了你：`,
        `“${input.commentBody.slice(0, 600)}”`,
        ...(input.projectUrl ? ['', `查看项目：${input.projectUrl}`] : []),
      ].join('\n');

  const html = isEn
    ? `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f4f3ef;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#181715;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid rgba(24,23,21,0.1);border-radius:10px;padding:28px;">
    <div style="font-size:15px;font-weight:600;margin-bottom:10px;">${safeActor} mentioned you in &ldquo;${safeProject}&rdquo;</div>
    <p style="font-size:13px;line-height:1.7;color:#57554e;margin:0 0 14px;">Hi ${safeRecipient},</p>
    <blockquote style="margin:0 0 18px;padding:12px 14px;background:#faf9f6;border-left:3px solid #181715;border-radius:6px;font-size:13px;line-height:1.65;color:#181715;">
      ${safeBody}
    </blockquote>
    ${
      safeUrl
        ? `<p style="margin:0;"><a href="${safeUrl}" style="display:inline-block;background:#181715;color:#ffffff;text-decoration:none;font-size:12.5px;font-weight:500;padding:9px 18px;border-radius:7px;">Open Project &amp; View Comment</a></p>`
        : ''
    }
  </div>
</body>
</html>`
    : `<!doctype html>
<html lang="zh-CN">
<body style="margin:0;padding:24px;background:#f4f3ef;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans SC',sans-serif;color:#181715;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid rgba(24,23,21,0.1);border-radius:10px;padding:28px;">
    <div style="font-size:15px;font-weight:600;margin-bottom:10px;">${safeActor} 在「${safeProject}」中 @提到了你</div>
    <p style="font-size:13px;line-height:1.7;color:#57554e;margin:0 0 14px;">你好，${safeRecipient}：</p>
    <blockquote style="margin:0 0 18px;padding:12px 14px;background:#faf9f6;border-left:3px solid #181715;border-radius:6px;font-size:13px;line-height:1.65;color:#181715;">
      ${safeBody}
    </blockquote>
    ${
      safeUrl
        ? `<p style="margin:0;"><a href="${safeUrl}" style="display:inline-block;background:#181715;color:#ffffff;text-decoration:none;font-size:12.5px;font-weight:500;padding:9px 18px;border-radius:7px;">打开项目查看批注</a></p>`
        : ''
    }
  </div>
</body>
</html>`;

  return sendMail(
    {
      to: input.to,
      subject,
      text,
      html,
      kind: 'comment_mention',
      meta: {
        projectName: input.projectName,
        ...(input.projectUrl ? { projectUrl: input.projectUrl } : {}),
        locale: isEn ? 'en' : 'zh',
      },
    },
    env
  );
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ImapFlow, type ListResponse } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { config } from './config.ts';
import {
  db,
  indexMessageFts,
  safeJsonParse,
  type AccountRow,
  type AttachmentRow,
  type MessageRow,
} from './db.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { buildIcsRsvpReply, parseIcsContent, type ParsedCalendarInvite } from './icsParser.ts';
import { refreshOAuthAccessToken, type OAuthProvider } from './oauthService.ts';
import {
  archiveOutlookCloudMessage,
  getOutlookCloudUserId,
  listOutlookCloudMessages,
  markOutlookCloudMessage,
  sendOutlookCloudMessage,
  trashOutlookCloudMessage,
} from './outlookCloudService.ts';

interface StoredSecret {
  password?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  cloudUserId?: string;
}

export interface ConnectionTestInput {
  email: string;
  username?: string;
  password: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
}

function formatFriendlyError(err: unknown, stage: 'IMAP' | 'SMTP' | 'API'): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (
    lower.includes('invalid credentials') ||
    lower.includes('authentication failed') ||
    lower.includes('535') ||
    lower.includes('login')
  ) {
    return `${stage} authentication failed. For Gmail, iCloud, Yahoo, or QQ, please use an App Password (not your regular login password).`;
  }
  if (lower.includes('enotfound') || lower.includes('getaddrinfo')) {
    return `${stage} server host could not be found. Double-check the hostname.`;
  }
  if (lower.includes('etimedout') || lower.includes('econnrefused') || lower.includes('timeout')) {
    return `Could not reach the ${stage} server on that port. Check host, port, and TLS setting.`;
  }
  return `${stage} error: ${raw}`;
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name || 'attachment').replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');
  return base.slice(0, 120) || 'attachment';
}

export function saveAttachmentBuffer(params: {
  accountId: string;
  messageId?: string | null;
  threadId?: string | null;
  filename: string;
  contentType: string;
  content: Buffer;
  contentId?: string | null;
  isInline?: boolean;
}): AttachmentRow {
  const id = `att-${crypto.randomUUID().slice(0, 14)}`;
  const safeName = sanitizeFilename(params.filename);
  const dir = path.join(config.attachmentsDir, sanitizeFilename(params.accountId));
  fs.mkdirSync(dir, { recursive: true });
  const storagePath = path.join(dir, `${id}_${safeName}`);
  fs.writeFileSync(storagePath, params.content);

  const now = new Date().toISOString();
  const cleanCid = params.contentId ? params.contentId.replace(/^<|>$/g, '').trim() : null;

  db.prepare(`
    INSERT INTO attachments (
      id, message_id, thread_id, account_id, filename, content_type, size,
      content_id, is_inline, storage_path, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.messageId || null,
    params.threadId || null,
    params.accountId,
    params.filename || safeName,
    params.contentType || 'application/octet-stream',
    params.content.length,
    cleanCid,
    params.isInline ? 1 : 0,
    storagePath,
    now
  );

  return db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as unknown as AttachmentRow;
}

export function rewriteInlineCidUrls(
  html: string | null,
  cidMap: Map<string, string>
): string | null {
  if (!html || cidMap.size === 0) return html;
  return html.replace(/cid:([^"'\s)>]+)/gi, (match, cid) => {
    const clean = String(cid).replace(/^<|>$/g, '').trim();
    const attId = cidMap.get(clean) || cidMap.get(clean.toLowerCase());
    return attId ? `/api/attachments/${attId}/content` : match;
  });
}

// Extract large inline data:image/...;base64 URIs into local attachment files so rich HTML
// emails with many screenshots never bloat SQLite or hit HTML truncation limits.
export function extractInlineDataImages(
  html: string | null,
  ctx: { accountId: string; messageId: string; threadId: string }
): string | null {
  if (!html || !html.includes('data:image/')) return html;
  let idx = 0;
  return html.replace(
    /data:(image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml));base64,([A-Za-z0-9+/=\s]{256,})/gi,
    (match, rawMime: string, rawB64: string) => {
      try {
        const mime = rawMime.toLowerCase() === 'image/jpg' ? 'image/jpeg' : rawMime.toLowerCase();
        const cleaned = rawB64.replace(/\s+/g, '');
        const buf = Buffer.from(cleaned, 'base64');
        if (buf.length === 0 || buf.length > 15 * 1024 * 1024) return match;
        const ext =
          mime === 'image/png'
            ? 'png'
            : mime === 'image/jpeg'
              ? 'jpg'
              : mime === 'image/gif'
                ? 'gif'
                : mime === 'image/webp'
                  ? 'webp'
                  : mime === 'image/svg+xml'
                    ? 'svg'
                    : 'bin';
        idx += 1;
        const saved = saveAttachmentBuffer({
          accountId: ctx.accountId,
          messageId: ctx.messageId,
          threadId: ctx.threadId,
          filename: `inline-image-${idx}.${ext}`,
          contentType: mime,
          content: buf,
          isInline: true,
        });
        return `/api/attachments/${saved.id}/content`;
      } catch {
        return match;
      }
    }
  );
}

function parseListUnsubscribeHeader(raw: unknown): string | null {
  if (!raw) return null;
  const str = Array.isArray(raw) ? raw.join(', ') : String(raw);
  const urls = Array.from(str.matchAll(/<([^>]+)>/g)).map((m) => m[1].trim());
  const httpUrl = urls.find((u) => /^https?:\/\//i.test(u));
  if (httpUrl) return httpUrl;
  const mailto = urls.find((u) => /^mailto:/i.test(u));
  if (mailto) return mailto;
  if (/^https?:\/\//i.test(str.trim())) return str.trim();
  return null;
}

async function resolveAccountAuth(account: AccountRow): Promise<{
  user: string;
  pass?: string;
  accessToken?: string;
  cloudUserId?: string;
}> {
  if (account.provider === 'demo') {
    return { user: account.username || account.email, pass: '' };
  }
  const secret = decryptSecret<StoredSecret>(account.encrypted_secret);
  const user = account.username || account.email;

  if (account.auth_type === 'tiiny_cloud') {
    return { user, cloudUserId: getOutlookCloudUserId(secret?.cloudUserId) };
  }

  if (!secret) {
    throw new Error('Stored credentials could not be decrypted. Please reconnect this account.');
  }

  if (account.auth_type === 'oauth2') {
    let accessToken = secret.accessToken;
    if (
      secret.refreshToken &&
      (!accessToken || !secret.expiresAt || secret.expiresAt < Date.now() + 60_000) &&
      (account.provider === 'gmail' || account.provider === 'outlook')
    ) {
      const refreshed = await refreshOAuthAccessToken(account.provider as OAuthProvider, secret.refreshToken);
      accessToken = refreshed.accessToken;
      const updated = encryptSecret({
        ...secret,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || secret.refreshToken,
        expiresAt: refreshed.expiresAt,
      });
      db.prepare('UPDATE accounts SET encrypted_secret = ? WHERE id = ?').run(updated, account.id);
    }
    if (!accessToken) {
      throw new Error('OAuth session expired. Please reconnect this account.');
    }
    return { user, accessToken };
  }

  return { user, pass: secret.password || '' };
}

function createImapClient(
  host: string,
  port: number,
  secure: boolean,
  auth: { user: string; pass?: string; accessToken?: string }
) {
  const client = new ImapFlow({
    host,
    port,
    secure,
    auth: auth.accessToken
      ? { user: auth.user, accessToken: auth.accessToken }
      : { user: auth.user, pass: auth.pass },
    clientInfo: {
      name: 'Daily Mail',
      version: '1.0.0',
      vendor: 'Daily Mail',
    },
    logger: false,
    connectionTimeout: 20000,
    greetingTimeout: 15000,
    socketTimeout: 45000,
  });
  // Always attach an error listener so TLS/socket timeouts (ETIMEOUT/ECONNRESET) never crash Node
  client.on('error', (err: Error) => {
    console.warn(`[ImapFlow] transient error (${host}):`, err?.message || err);
  });
  return client;
}

function createSmtpTransport(
  host: string,
  port: number,
  secure: boolean,
  auth: { user: string; pass?: string; accessToken?: string }
) {
  const isLocalHost = host === '127.0.0.1' || host === 'localhost';
  return nodemailer.createTransport({
    host,
    port,
    secure,
    ...(isLocalHost && !secure ? { ignoreTLS: true } : {}),
    ...(auth.accessToken
      ? { auth: { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken } }
      : auth.pass
        ? { auth: { user: auth.user, pass: auth.pass } }
        : {}),
    connectionTimeout: 15000,
    greetingTimeout: 10000,
  });
}

export async function testImapSmtpConnection(input: ConnectionTestInput): Promise<{
  ok: boolean;
  imapOk: boolean;
  smtpOk: boolean;
  message: string;
}> {
  const user = input.username?.trim() || input.email.trim();
  const auth = { user, pass: input.password };

  const imap = createImapClient(input.imapHost.trim(), input.imapPort, input.imapSecure, auth);
  try {
    await imap.connect();
    await imap.logout();
  } catch (err) {
    return {
      ok: false,
      imapOk: false,
      smtpOk: false,
      message: formatFriendlyError(err, 'IMAP'),
    };
  }

  const smtp = createSmtpTransport(input.smtpHost.trim(), input.smtpPort, input.smtpSecure, auth);
  try {
    await smtp.verify();
  } catch (err) {
    return {
      ok: false,
      imapOk: true,
      smtpOk: false,
      message: formatFriendlyError(err, 'SMTP'),
    };
  }

  return {
    ok: true,
    imapOk: true,
    smtpOk: true,
    message: 'IMAP and SMTP verified successfully.',
  };
}

function normalizeSubjectForThread(subject: string): string {
  return subject
    .replace(/^(re|fwd|fw)\s*:\s*/gi, '')
    .replace(/^(re|fwd|fw)\s*:\s*/gi, '')
    .trim()
    .toLowerCase();
}

function parseAddressString(raw: string): { name: string; email: string } {
  const match = raw.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/);
  if (match) {
    const email = match[2].trim().toLowerCase();
    const name = (match[1] || '').trim() || email.split('@')[0];
    return { name, email };
  }
  const email = raw.trim().toLowerCase();
  return { name: email.split('@')[0] || 'Unknown', email };
}

function parseAddressList(raw: string | undefined): Array<{ name: string; email: string }> {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseAddressString);
}

function decodeBase64UrlBuffer(data: string | undefined): Buffer {
  if (!data) return Buffer.alloc(0);
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b64, 'base64');
}

function decodeBase64Url(data: string | undefined): string {
  return decodeBase64UrlBuffer(data).toString('utf8');
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface GmailPartSpec {
  mimeType: string;
  filename: string;
  attachmentId?: string;
  data?: string;
  size: number;
  contentId?: string;
  isInline: boolean;
}

function extractGmailParts(payload: Record<string, unknown> | undefined): {
  text: string;
  html: string | null;
  icsRaw: string | null;
  attachmentParts: GmailPartSpec[];
} {
  let text = '';
  let html: string | null = null;
  let icsRaw: string | null = null;
  const attachmentParts: GmailPartSpec[] = [];

  const walk = (part: Record<string, unknown> | undefined) => {
    if (!part) return;
    const mimeType = String(part.mimeType || '').toLowerCase();
    const filename = String(part.filename || '');
    const body = (part.body || {}) as { data?: string; attachmentId?: string; size?: number };
    const headers = (part.headers || []) as Array<{ name: string; value: string }>;
    const getH = (n: string) => headers.find((h) => h.name.toLowerCase() === n)?.value || '';
    const contentId = getH('content-id').replace(/^<|>$/g, '').trim() || undefined;
    const disposition = getH('content-disposition').toLowerCase();
    const isInline = Boolean(contentId || disposition.startsWith('inline'));

    if (mimeType === 'text/calendar' && body.data && !icsRaw) {
      icsRaw = decodeBase64Url(body.data);
    }

    if (filename || (isInline && mimeType.startsWith('image/'))) {
      attachmentParts.push({
        mimeType: mimeType || 'application/octet-stream',
        filename: filename || `inline_${contentId || 'image'}.${mimeType.split('/')[1] || 'png'}`,
        attachmentId: body.attachmentId,
        data: body.data,
        size: Number(body.size || 0),
        contentId,
        isInline: isInline && !filename.toLowerCase().endsWith('.ics'),
      });
    } else if (mimeType === 'text/plain' && body.data && !text) {
      text = decodeBase64Url(body.data);
    } else if (mimeType === 'text/html' && body.data && !html) {
      html = decodeBase64Url(body.data);
    }

    const parts = part.parts as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(parts)) {
      for (const child of parts) walk(child);
    }
  };

  walk(payload);
  if (!text && html) text = stripHtml(html);
  return { text: text.trim(), html, icsRaw, attachmentParts };
}

const gmailThreadHistoryCache = new Map<string, string>();

async function syncGmailOAuthAccount(
  account: AccountRow,
  accessToken: string
): Promise<{ syncedCount: number; newThreads: string[] }> {
  const days = account.sync_days || 30;
  const maxResults = Math.max(10, Math.min(account.sync_limit || 50, 100));
  const query = `newer_than:${days}d`;

  const listRes = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/threads?q=${encodeURIComponent(query)}&maxResults=${maxResults}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!listRes.ok) {
    throw new Error(`Gmail API error (${listRes.status}): ${await listRes.text()}`);
  }
  const listData = (await listRes.json()) as {
    threads?: Array<{ id: string; historyId?: string; snippet?: string }>;
  };
  const threadRefs = listData.threads || [];

  const newThreadIds: string[] = [];
  let syncedCount = 0;

  for (const ref of threadRefs) {
    // Abort cleanly if the user deleted this account while sync was in flight
    const accountAlive = db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id);
    if (!accountAlive) break;

    const localThreadId = `gmail-${account.id}-${ref.id}`;
    const existingThreadRow = db
      .prepare('SELECT id, snippet, message_count FROM threads WHERE id = ?')
      .get(localThreadId) as { id: string; snippet: string; message_count: number } | undefined;

    // Skip unchanged threads on incremental syncs to stay 50x under Gmail API per-minute quota
    if (existingThreadRow && existingThreadRow.message_count > 0) {
      const cachedHistory = gmailThreadHistoryCache.get(localThreadId);
      if (ref.historyId && cachedHistory === ref.historyId) {
        continue;
      }
      const normRefSnippet = (ref.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      const normExisting = (existingThreadRow.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (!cachedHistory && normRefSnippet && normExisting && normExisting.startsWith(normRefSnippet.slice(0, 40))) {
        if (ref.historyId) gmailThreadHistoryCache.set(localThreadId, ref.historyId);
        continue;
      }
    }

    const tRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(ref.id)}?format=full`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (tRes.status === 429 || tRes.status === 403) {
      // Stop immediately on Gmail rate-limit rather than hammering remaining threads
      break;
    }
    if (!tRes.ok) continue;
    const tData = (await tRes.json()) as {
      id: string;
      historyId?: string;
      messages?: Array<{
        id: string;
        labelIds?: string[];
        snippet?: string;
        internalDate?: string;
        payload?: Record<string, unknown> & { headers?: Array<{ name: string; value: string }> };
      }>;
    };

    const apiMsgs = tData.messages || [];
    if (apiMsgs.length === 0) continue;
    if (ref.historyId || tData.historyId) {
      gmailThreadHistoryCache.set(localThreadId, tData.historyId || ref.historyId!);
    }

    let addedAnyInThread = false;
    const participantsMap = new Map<string, { name: string; email: string }>();
    let subject = '(No subject)';
    let latestDate = new Date(0).toISOString();
    let latestSnippet = '';
    let isUnread = false;
    let isStarred = false;
    let inInbox = false;
    let allFromMe = true;

    for (const m of apiMsgs) {
      const headers = m.payload?.headers || [];
      const getH = (name: string) =>
        headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

      const msgSubject = getH('Subject').trim() || '(No subject)';
      if (subject === '(No subject)') subject = msgSubject;

      const from = parseAddressString(getH('From'));
      const toList = parseAddressList(getH('To'));
      const ccList = parseAddressList(getH('Cc'));
      const listUnsubscribe = parseListUnsubscribeHeader(getH('List-Unsubscribe'));
      const sentAt = m.internalDate
        ? new Date(Number(m.internalDate)).toISOString()
        : new Date().toISOString();
      const isFromMe = from.email === account.email.toLowerCase();
      if (!isFromMe) allFromMe = false;

      const labels = m.labelIds || [];
      if (labels.includes('UNREAD')) isUnread = true;
      if (labels.includes('STARRED')) isStarred = true;
      if (labels.includes('INBOX')) inInbox = true;

      participantsMap.set(from.email, from);
      for (const r of toList) participantsMap.set(r.email, r);

      const { text, html: rawHtml, icsRaw, attachmentParts } = extractGmailParts(m.payload);
      const bodyText = text || m.snippet || '';
      if (sentAt >= latestDate) {
        latestDate = sentAt;
        latestSnippet = (m.snippet || bodyText).replace(/\s+/g, ' ').trim().slice(0, 140);
      }

      const localMsgId = `gmail-msg-${m.id}`;
      const existingMsg = db.prepare('SELECT id FROM messages WHERE id = ?').get(localMsgId);
      if (!existingMsg) {
        if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id)) {
          return { syncedCount, newThreads: newThreadIds };
        }
        const existingThread = db.prepare('SELECT id FROM threads WHERE id = ?').get(localThreadId);
        if (!existingThread) {
          db.prepare(`
            INSERT INTO threads (
              id, account_id, subject, participants_json, snippet, last_message_at,
              message_count, is_unread, is_starred, is_archived, is_sent_only,
              ai_triaged, ai_category, ai_urgency, ai_needs_reply
            ) VALUES (?, ?, ?, '[]', ?, ?, 0, ?, ?, ?, ?, 0, 'priority', 'normal', 0)
          `).run(
            localThreadId,
            account.id,
            subject,
            latestSnippet,
            latestDate,
            isUnread ? 1 : 0,
            isStarred ? 1 : 0,
            inInbox ? 0 : 1,
            allFromMe ? 1 : 0
          );
        }

        // Download & persist attachments (up to 10MB each)
        const cidMap = new Map<string, string>();
        let parsedInvite: ParsedCalendarInvite | null = icsRaw ? parseIcsContent(icsRaw) : null;
        const attMeta: Array<{ filename: string; contentType: string; size: number }> = [];

        for (const ap of attachmentParts.slice(0, 50)) {
          if (ap.size > 10 * 1024 * 1024) continue;
          let buf: Buffer | null = null;
          if (ap.data) {
            buf = decodeBase64UrlBuffer(ap.data);
          } else if (ap.attachmentId) {
            try {
              const aRes = await fetch(
                `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(ap.attachmentId)}`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
              );
              if (aRes.ok) {
                const aData = (await aRes.json()) as { data?: string };
                if (aData.data) buf = decodeBase64UrlBuffer(aData.data);
              }
            } catch {
              // skip failed attachment download
            }
          }
          if (buf && buf.length > 0) {
            if (!parsedInvite && (ap.mimeType.includes('calendar') || ap.filename.toLowerCase().endsWith('.ics'))) {
              parsedInvite = parseIcsContent(buf.toString('utf8'));
            }
            const saved = saveAttachmentBuffer({
              accountId: account.id,
              messageId: localMsgId,
              threadId: localThreadId,
              filename: ap.filename,
              contentType: ap.mimeType,
              content: buf,
              contentId: ap.contentId,
              isInline: ap.isInline,
            });
            if (ap.contentId) {
              cidMap.set(ap.contentId, saved.id);
              cidMap.set(ap.contentId.toLowerCase(), saved.id);
            }
            if (!ap.isInline) {
              attMeta.push({ filename: ap.filename, contentType: ap.mimeType, size: buf.length });
            }
          }
        }

        const html = extractInlineDataImages(rewriteInlineCidUrls(rawHtml, cidMap), {
          accountId: account.id,
          messageId: localMsgId,
          threadId: localThreadId,
        });

        db.prepare(`
          INSERT INTO messages (
            id, thread_id, account_id, message_id_header, in_reply_to,
            from_name, from_email, to_json, cc_json, subject, body_text, body_html,
            list_unsubscribe, calendar_invite_json, sent_at, is_from_me, attachments_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          localMsgId,
          localThreadId,
          account.id,
          getH('Message-ID') || m.id,
          getH('In-Reply-To') || null,
          from.name,
          from.email,
          JSON.stringify(toList),
          JSON.stringify(ccList),
          msgSubject,
          bodyText.slice(0, 40000),
          html ? html.slice(0, 2_000_000) : null,
          listUnsubscribe,
          parsedInvite ? JSON.stringify(parsedInvite) : null,
          sentAt,
          isFromMe ? 1 : 0,
          JSON.stringify(attMeta)
        );

        indexMessageFts({
          id: localMsgId,
          thread_id: localThreadId,
          account_id: account.id,
          subject: msgSubject,
          from_name: from.name,
          from_email: from.email,
          body_text: bodyText.slice(0, 15000),
        });

        addedAnyInThread = true;
        syncedCount++;
      }
    }

    // Re-check account existence right before writing in case it was removed during async fetch
    if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id)) break;

    if (addedAnyInThread) {
      db.prepare(`
        UPDATE threads
        SET subject = ?,
            participants_json = ?,
            snippet = ?,
            last_message_at = ?,
            message_count = ?,
            is_unread = ?,
            is_starred = ?,
            is_archived = ?,
            is_trashed = CASE WHEN ? = 1 THEN 0 ELSE is_trashed END,
            snoozed_until = CASE WHEN ? = 1 THEN NULL ELSE snoozed_until END,
            is_sent_only = ?,
            ai_triaged = 0
        WHERE id = ?
      `).run(
        subject,
        JSON.stringify(Array.from(participantsMap.values())),
        latestSnippet,
        latestDate,
        apiMsgs.length,
        isUnread ? 1 : 0,
        isStarred ? 1 : 0,
        inInbox ? 0 : 1,
        inInbox ? 1 : 0,
        inInbox ? 1 : 0,
        allFromMe ? 1 : 0,
        localThreadId
      );
      newThreadIds.push(localThreadId);
    }
  }

  return { syncedCount, newThreads: newThreadIds };
}

const outlookFolders = ['archive', 'deleteditems', 'junkemail', 'sentitems'] as const;
type OutlookFolder = typeof outlookFolders[number];
type OutlookExcludedFolder = Exclude<OutlookFolder, 'sentitems'>;

async function syncOutlookOAuthAccount(
  account: AccountRow,
  accessToken: string
): Promise<{ syncedCount: number; newThreads: string[] }> {
  const days = account.sync_days || 30;
  const limit = Math.max(10, Math.min(account.sync_limit || 50, 100));
  const sinceIso = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

  // Overlap the previous scan so changes during pagination are seen on the next sync.
  const syncStartedAt = new Date(Date.now() - 60_000).toISOString();
  const messagesUrl = 'https://graph.microsoft.com/v1.0/me/messages';
  const foldersById = new Map(await Promise.all(
    outlookFolders.map(async (folder) => {
      const url = new URL(`https://graph.microsoft.com/v1.0/me/mailFolders/${folder}?$select=id`);
      const response = await fetchOutlookSyncPage(url, accessToken);
      if (response.status === 404 && folder === 'archive') return [undefined, folder] as const;
      const data = await readOutlookSyncResponse<{ id: string }>(response);
      if (!data.id) throw new Error(`Microsoft Graph did not return the ${folder} folder ID.`);
      return [data.id, folder] as const;
    }),
  ));
  const folderForMessage = (message: OutlookMessageLocation) => {
    if (!message.parentFolderId) throw new Error('Microsoft Graph did not return the message folder ID.');
    return foldersById.get(message.parentFolderId);
  };

  const filter = [`receivedDateTime ge ${sinceIso}`, 'isDraft eq false'];
  for (const [id, folder] of foldersById) {
    if (id && folder !== 'sentitems') filter.push(`parentFolderId ne '${id}'`);
  }
  const url =
    `${messagesUrl}?` +
    `$top=${limit}&$orderby=receivedDateTime desc&` +
    `$filter=${encodeURIComponent(filter.join(' and '))}&` +
    `$select=id,conversationId,parentFolderId,internetMessageId,subject,bodyPreview,body,from,toRecipients,ccRecipients,receivedDateTime,isRead,flag,isDraft,hasAttachments`;

  type OutlookMessage = OutlookMessageLocation & {
    subject?: string;
    bodyPreview?: string;
    body?: { content?: string; contentType?: string };
    from?: { emailAddress?: { name?: string; address?: string } };
    toRecipients?: Array<{ emailAddress?: { name?: string; address?: string } }>;
    ccRecipients?: Array<{ emailAddress?: { name?: string; address?: string } }>;
    receivedDateTime?: string;
    hasAttachments?: boolean;
  };
  const items: OutlookMessage[] = [];
  for await (const page of outlookMessagePages<OutlookMessage>(url, accessToken)) {
    for (const message of page) {
      const folder = folderForMessage(message);
      if (message.isDraft || (folder && folder !== 'sentitems')) continue;
      items.push(message);
      if (items.length === limit) break;
    }
    if (items.length === limit) break;
  }
  items.reverse();
  const newThreadIds = new Set<string>();
  let syncedCount = 0;

  const existingMessage = db.prepare(
    'SELECT 1 FROM messages WHERE thread_id = ? AND (id = ? OR outlook_immutable_id = ?)'
  );
  const pending = items.filter(m => !existingMessage.get(outlookThreadId(account.id, m), `ms-msg-${m.id}`, m.id));
  const changes = await readOutlookThreadChanges(account, accessToken, pending, folderForMessage);

  for (const m of pending) {
    const localMsgId = `ms-msg-${m.id}`;
    const localThreadId = outlookThreadId(account.id, m);
    // The metadata pass may have matched an older cache entry to this immutable ID.
    if (existingMessage.get(localThreadId, localMsgId, m.id)) continue;

    const subject = (m.subject || '(No subject)').trim();
    const fromEmail = (m.from?.emailAddress?.address || 'unknown@unknown').toLowerCase();
    const fromName = m.from?.emailAddress?.name || fromEmail.split('@')[0];
    const toList = (m.toRecipients || []).map((r) => ({
      name: r.emailAddress?.name || (r.emailAddress?.address || '').split('@')[0],
      email: (r.emailAddress?.address || '').toLowerCase(),
    }));
    const ccList = (m.ccRecipients || []).map((r) => ({
      name: r.emailAddress?.name || (r.emailAddress?.address || '').split('@')[0],
      email: (r.emailAddress?.address || '').toLowerCase(),
    }));

    const isHtml = m.body?.contentType?.toLowerCase() === 'html';
    let bodyHtml = isHtml ? m.body?.content || null : null;
    const bodyText = isHtml ? stripHtml(bodyHtml || '') : (m.body?.content || m.bodyPreview || '').trim();
    const sentAt = m.receivedDateTime || new Date().toISOString();
    const isSent = folderForMessage(m) === 'sentitems';
    const isFromMe = isSent || fromEmail === account.email.toLowerCase();
    const isUnread = m.isRead === false;
    const isStarred = m.flag?.flagStatus === 'flagged';
    const snippet = (m.bodyPreview || bodyText).replace(/\s+/g, ' ').trim().slice(0, 140);

    const existingThread = db.prepare('SELECT id FROM threads WHERE id = ?').get(localThreadId);
    if (!existingThread) {
      const participants = [{ name: fromName, email: fromEmail }, ...toList].filter(
        (p, idx, arr) => arr.findIndex((x) => x.email === p.email) === idx
      );
      db.prepare(`
        INSERT INTO threads (
          id, account_id, subject, participants_json, snippet, last_message_at,
          message_count, is_unread, is_starred, is_archived, is_sent_only,
          ai_triaged, ai_category, ai_urgency, ai_needs_reply
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, 0, 'priority', 'normal', 0)
      `).run(
        localThreadId,
        account.id,
        subject,
        JSON.stringify(participants),
        snippet,
        sentAt,
        isUnread ? 1 : 0,
        isStarred ? 1 : 0,
        isSent ? 1 : 0
      );
    } else {
      db.prepare(`
        UPDATE threads
        SET message_count = message_count + 1,
            snippet = CASE WHEN ? > last_message_at THEN ? ELSE snippet END,
            is_archived = CASE WHEN ? = 0 AND ? > last_message_at THEN 0 ELSE is_archived END,
            is_trashed = CASE WHEN ? = 0 AND ? > last_message_at THEN 0 ELSE is_trashed END,
            snoozed_until = CASE WHEN ? = 0 AND ? > last_message_at THEN NULL ELSE snoozed_until END,
            last_message_at = CASE WHEN ? > last_message_at THEN ? ELSE last_message_at END,
            is_unread = CASE WHEN ? = 1 THEN 1 ELSE is_unread END,
            is_starred = CASE WHEN ? = 1 THEN 1 ELSE is_starred END,
            is_sent_only = CASE WHEN ? = 0 THEN 0 ELSE is_sent_only END,
            ai_triaged = 0
        WHERE id = ?
      `).run(
        sentAt,
        snippet,
        isSent ? 1 : 0,
        sentAt,
        isSent ? 1 : 0,
        sentAt,
        isSent ? 1 : 0,
        sentAt,
        sentAt,
        sentAt,
        isUnread ? 1 : 0,
        isStarred ? 1 : 0,
        isSent ? 1 : 0,
        localThreadId
      );
    }

    const cidMap = new Map<string, string>();
    let parsedInvite: ParsedCalendarInvite | null = null;
    const attMeta: Array<{ filename: string; contentType: string; size: number }> = [];

    if (m.hasAttachments) {
      try {
        const aRes = await fetch(`https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(m.id)}/attachments`, {
          headers: { Authorization: `Bearer ${accessToken}`, Prefer: 'IdType="ImmutableId"' },
        });
        if (aRes.ok) {
          const aData = (await aRes.json()) as {
            value?: Array<{
              name?: string;
              contentType?: string;
              contentBytes?: string;
              contentId?: string;
              isInline?: boolean;
              size?: number;
            }>;
          };
          for (const att of (aData.value || []).slice(0, 50)) {
            if (!att.contentBytes || (att.size || 0) > 10 * 1024 * 1024) continue;
            const buf = Buffer.from(att.contentBytes, 'base64');
            const fname = att.name || 'attachment';
            const ctype = att.contentType || 'application/octet-stream';
            if (!parsedInvite && (ctype.includes('calendar') || fname.toLowerCase().endsWith('.ics'))) {
              parsedInvite = parseIcsContent(buf.toString('utf8'));
            }
            const saved = saveAttachmentBuffer({
              accountId: account.id,
              messageId: localMsgId,
              threadId: localThreadId,
              filename: fname,
              contentType: ctype,
              content: buf,
              contentId: att.contentId,
              isInline: Boolean(att.isInline),
            });
            if (att.contentId) {
              cidMap.set(att.contentId, saved.id);
              cidMap.set(att.contentId.toLowerCase(), saved.id);
            }
            if (!att.isInline) {
              attMeta.push({ filename: fname, contentType: ctype, size: buf.length });
            }
          }
        }
      } catch {
        // non-blocking
      }
    }

    bodyHtml = extractInlineDataImages(rewriteInlineCidUrls(bodyHtml, cidMap), {
      accountId: account.id,
      messageId: localMsgId,
      threadId: localThreadId,
    });

    db.prepare(`
      INSERT INTO messages (
        id, thread_id, account_id, outlook_immutable_id, message_id_header,
        from_name, from_email, to_json, cc_json, subject, body_text, body_html,
        calendar_invite_json, sent_at, is_from_me, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      localMsgId,
      localThreadId,
      account.id,
      m.id,
      m.internetMessageId || m.id,
      fromName,
      fromEmail,
      JSON.stringify(toList),
      JSON.stringify(ccList),
      subject,
      bodyText.slice(0, 40000),
      bodyHtml ? bodyHtml.slice(0, 2_000_000) : null,
      parsedInvite ? JSON.stringify(parsedInvite) : null,
      sentAt,
      isFromMe ? 1 : 0,
      JSON.stringify(attMeta)
    );

    indexMessageFts({
      id: localMsgId,
      thread_id: localThreadId,
      account_id: account.id,
      subject,
      from_name: fromName,
      from_email: fromEmail,
      body_text: bodyText.slice(0, 15000),
    });

    newThreadIds.add(localThreadId);
    syncedCount++;
  }

  reconcileOutlookThreads(account.id, changes);
  db.prepare('UPDATE accounts SET outlook_folder_sync_at = ? WHERE id = ?').run(syncStartedAt, account.id);
  return { syncedCount, newThreads: Array.from(newThreadIds) };
}

function outlookThreadId(accountId: string, message: OutlookMessageLocation): string {
  const key = message.conversationId || message.id;
  return `ms-${accountId}-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
}

type OutlookThreadState = {
  folder: OutlookExcludedFolder | null;
  unread?: boolean;
  starred?: boolean;
  sentOnly?: boolean;
};

async function readOutlookThreadChanges(
  account: AccountRow,
  accessToken: string,
  items: OutlookMessageLocation[],
  folderForMessage: (m: OutlookMessageLocation) => OutlookFolder | undefined,
): Promise<Map<string, OutlookThreadState>> {
  const changes = new Map<string, OutlookThreadState>();
  const conversations = new Set<string>();
  const legacyIds = new Map<string, Map<string, string | null>>();
  const metadata = (query: string) => outlookMessagePages<OutlookMessageLocation>(
    `https://graph.microsoft.com/v1.0/me/messages?$select=id,conversationId,parentFolderId,internetMessageId,isDraft,isRead,flag&$top=500&$filter=${encodeURIComponent(query)}`,
    accessToken,
  );

  // A changed message alone cannot tell us whether a sibling remains unread or flagged.
  function collect(m: OutlookMessageLocation) {
    if (m.isDraft) return;
    const id = outlookThreadId(account.id, m);
    const folder = folderForMessage(m);
    if (m.internetMessageId) {
      const headers = legacyIds.get(id) ?? new Map<string, string | null>();
      const previous = headers.get(m.internetMessageId);
      headers.set(m.internetMessageId, previous === undefined || previous === m.id ? m.id : null);
      legacyIds.set(id, headers);
    }
    const state = changes.get(id) ?? { folder: null };
    changes.set(id, state);
    if (folder && folder !== 'sentitems') {
      if (state.sentOnly !== undefined) return;
      if (!state.folder || folder === 'archive' || (folder === 'junkemail' && state.folder === 'deleteditems')) {
        state.folder = folder;
      }
      return;
    }
    state.sentOnly = (state.sentOnly ?? true) && folder === 'sentitems';
    state.folder = null;
    state.unread ||= m.isRead === false;
    state.starred ||= m.flag?.flagStatus === 'flagged';
  }

  const cached = db.prepare('SELECT 1 FROM threads WHERE id = ? AND account_id = ?');
  for (const m of items) {
    if (m.conversationId) conversations.add(m.conversationId);
    else collect(m);
  }
  let query: string | undefined;
  if (account.outlook_folder_sync_at) {
    query = `lastModifiedDateTime ge ${account.outlook_folder_sync_at}`;
  } else {
    const first = db.prepare(`
      SELECT MIN(sent_at) AS oldest FROM messages WHERE account_id = ? AND id LIKE 'ms-msg-%'
    `).get(account.id);
    if (first?.oldest) query = `receivedDateTime ge ${first.oldest}`;
  }
  if (query) {
    for await (const page of metadata(query)) {
      for (const m of page) {
        if (!cached.get(outlookThreadId(account.id, m), account.id)) continue;
        if (m.conversationId) conversations.add(m.conversationId);
        else collect(m);
      }
    }
  }
  const ids = [...conversations];
  const batchSize = 20;
  for (let i = 0; i < ids.length; i += batchSize) {
    const filter = ids.slice(i, i + batchSize).map(id => `conversationId eq '${id.replaceAll("'", "''")}'`).join(' or ');
    for await (const page of metadata(filter)) {
      for (const m of page) collect(m);
    }
  }
  upgradeOutlookMessageIds(legacyIds);
  return changes;
}

// Only migrate unambiguous matches after every page succeeds. Keep local IDs for attachments and search.
function upgradeOutlookMessageIds(legacyIds: Map<string, Map<string, string | null>>): void {
  if (!legacyIds.size) return;
  const upgrade = db.prepare(`
    UPDATE messages SET outlook_immutable_id = ?
    WHERE thread_id = ? AND message_id_header = ? AND outlook_immutable_id IS NULL AND id LIKE 'ms-msg-%'
    AND (SELECT COUNT(*) FROM messages WHERE thread_id = ? AND message_id_header = ? AND id LIKE 'ms-msg-%') = 1
  `);
  for (const [threadId, headers] of legacyIds) {
    for (const [header, graphId] of headers) {
      if (graphId) upgrade.run(graphId, threadId, header, threadId, header);
    }
  }
}

function reconcileOutlookThreads(accountId: string, changes: Map<string, OutlookThreadState>): void {
  if (!changes.size) return;
  const read = db.prepare(`
    SELECT is_archived, is_trashed, is_spam, outlook_sync_applied_flag, is_unread, is_starred, is_sent_only
    FROM threads WHERE id = ? AND account_id = ?
  `);
  const update = db.prepare(`
    UPDATE threads SET is_archived = ?, is_trashed = ?, is_spam = ?, outlook_sync_applied_flag = ?,
      is_unread = ?, is_starred = ?, is_sent_only = ? WHERE id = ?
  `);
  db.exec('BEGIN');
  try {
    let changed = false;
    for (const [threadId, state] of changes) {
      const { folder } = state;
      const current = read.get(threadId, accountId) as {
        is_unread: number;
        is_starred: number;
        is_sent_only: number;
        is_archived: number;
        is_trashed: number;
        is_spam: number;
        outlook_sync_applied_flag: OutlookExcludedFolder | null;
      } | undefined;
      if (!current) continue;

      const archivedLocally = current.is_archived === 1 && current.outlook_sync_applied_flag !== 'archive';
      const trashedLocally = current.is_trashed === 1 && current.outlook_sync_applied_flag !== 'deleteditems';
      const spamLocally = current.is_spam === 1 && current.outlook_sync_applied_flag !== 'junkemail';
      const isSpam = spamLocally || folder === 'junkemail' ? 1 : 0;
      const isArchived = archivedLocally || folder === 'archive' ? 1 : 0;
      const isTrashed = trashedLocally || folder === 'deleteditems' ? 1 : 0;
      const folderAlreadyAppliedLocally = (folder === 'archive' && archivedLocally) ||
        (folder === 'deleteditems' && trashedLocally) || (folder === 'junkemail' && spamLocally);
      const syncAppliedFlag = folderAlreadyAppliedLocally ? null : folder;
      const unread = Number(state.unread ?? current.is_unread);
      const starred = Number(state.starred ?? current.is_starred);
      const sentOnly = Number(state.sentOnly ?? current.is_sent_only);
      if (current.is_unread === unread && current.is_starred === starred && current.is_sent_only === sentOnly &&
        current.is_archived === isArchived && current.is_trashed === isTrashed && current.is_spam === isSpam &&
        current.outlook_sync_applied_flag === syncAppliedFlag) continue;

      update.run(isArchived, isTrashed, isSpam, syncAppliedFlag, unread, starred, sentOnly, threadId);
      changed = true;
    }
    if (changed) db.prepare("DELETE FROM briefings WHERE account_id IN (?, 'all')").run(accountId);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

type OutlookMessageLocation = {
  id: string;
  internetMessageId?: string;
  conversationId?: string;
  parentFolderId: string;
  isDraft?: boolean;
  isRead?: boolean;
  flag?: { flagStatus?: string };
};

async function fetchOutlookSyncPage(url: URL, accessToken: string): Promise<Response> {
  return fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}`, Prefer: 'IdType="ImmutableId"' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
}

async function readOutlookSyncResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new Error(`Microsoft Graph error (${response.status}): ${await response.text()}`);
  }
  return response.json() as Promise<T>;
}

async function* outlookMessagePages<T>(firstPage: string, accessToken: string): AsyncGenerator<T[]> {
  const graphOrigin = new URL(firstPage).origin;
  const visitedPages = new Set<string>();
  let nextPage = firstPage;
  while (nextPage) {
    const pageUrl = new URL(nextPage);
    if (pageUrl.origin !== graphOrigin || visitedPages.has(pageUrl.href)) {
      throw new Error('Microsoft Graph returned an invalid message pagination link.');
    }
    visitedPages.add(pageUrl.href);
    const response = await fetchOutlookSyncPage(pageUrl, accessToken);
    const page = await readOutlookSyncResponse<{ value: T[]; '@odata.nextLink'?: string }>(response);
    yield page.value;
    nextPage = page['@odata.nextLink'] || '';
  }
}

function parseCloudAddress(raw: string): { name: string; email: string } {
  const cleaned = (raw || '').trim();
  const angle = cleaned.match(/^(.*?)\s*<([^>]+)>$/);
  if (angle) {
    const email = angle[2].trim().toLowerCase();
    const name = angle[1].trim().replace(/^["']|["']$/g, '') || email.split('@')[0] || 'Unknown';
    return { name, email };
  }
  const email = cleaned.toLowerCase() || 'unknown@unknown';
  return { name: email.split('@')[0] || 'Unknown', email };
}

function parseCloudAddressList(raw?: string | string[] | null): Array<{ name: string; email: string }> {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  return items
    .map((item) => item.trim())
    .filter(Boolean)
    .map(parseCloudAddress);
}

async function syncOutlookCloudAccount(
  account: AccountRow,
  cloudUserId?: string
): Promise<{ syncedCount: number; newThreads: string[] }> {
  const days = account.sync_days || 30;
  const limit = Math.max(10, Math.min(account.sync_limit || 50, 100));

  const rawItems = await listOutlookCloudMessages({
    limit,
    sinceDays: days,
    userId: cloudUserId,
  });

  const items = [...rawItems].reverse();
  const newThreadIds = new Set<string>();
  let syncedCount = 0;

  for (const m of items) {
    if (!m.id) continue;
    const localMsgId = `mscloud-msg-${m.id}`;
    const existingMsg = db.prepare('SELECT id FROM messages WHERE id = ?').get(localMsgId);
    if (existingMsg) continue;

    const convKey = m.thread_id || m.id;
    const localThreadId = `mscloud-${account.id}-${crypto.createHash('sha1').update(convKey).digest('hex').slice(0, 16)}`;

    const subject = (m.subject || '(No subject)').trim();
    const sender = parseCloudAddress(m.from || 'unknown@unknown');
    const toList = parseCloudAddressList(m.to);
    if (toList.length === 0) {
      toList.push({ name: account.name || account.email.split('@')[0], email: account.email.toLowerCase() });
    }
    const ccList = parseCloudAddressList(m.cc);

    let bodyHtml: string | null = m.body_html || null;
    let bodyText = (m.body_text || '').trim();
    if (!bodyHtml && !bodyText && m.body) {
      if (typeof m.body === 'string') {
        if (/<[a-z][\s\S]*>/i.test(m.body)) {
          bodyHtml = m.body;
          bodyText = stripHtml(m.body);
        } else {
          bodyText = m.body.trim();
        }
      } else if (typeof m.body === 'object' && m.body.content) {
        if (m.body.contentType?.toLowerCase() === 'html') {
          bodyHtml = m.body.content;
          bodyText = stripHtml(m.body.content);
        } else {
          bodyText = m.body.content.trim();
        }
      }
    }
    if (!bodyText && bodyHtml) {
      bodyText = stripHtml(bodyHtml);
    }
    if (!bodyText) {
      bodyText = (m.snippet || '').trim();
    }

    const parsedDate = m.received_at ? new Date(m.received_at) : new Date();
    const sentAt = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
    const isFromMe = sender.email === account.email.toLowerCase();
    const explicitRead = typeof m.is_read === 'boolean' ? m.is_read : typeof m.isRead === 'boolean' ? m.isRead : undefined;
    const isUnread = explicitRead !== undefined ? !explicitRead : !isFromMe;
    const isStarred = m.flagged === true;
    const snippet = (m.snippet || bodyText).replace(/\s+/g, ' ').trim().slice(0, 140);

    const existingThread = db.prepare('SELECT id FROM threads WHERE id = ?').get(localThreadId);
    if (!existingThread) {
      const participants = [sender, ...toList].filter(
        (p, idx, arr) => arr.findIndex((x) => x.email === p.email) === idx
      );
      db.prepare(`
        INSERT INTO threads (
          id, account_id, subject, participants_json, snippet, last_message_at,
          message_count, is_unread, is_starred, is_archived, is_sent_only,
          ai_triaged, ai_category, ai_urgency, ai_needs_reply
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, 0, 'priority', 'normal', 0)
      `).run(
        localThreadId,
        account.id,
        subject,
        JSON.stringify(participants),
        snippet,
        sentAt,
        isUnread ? 1 : 0,
        isStarred ? 1 : 0,
        isFromMe ? 1 : 0
      );
    } else {
      db.prepare(`
        UPDATE threads
        SET message_count = message_count + 1,
            snippet = CASE WHEN ? > last_message_at THEN ? ELSE snippet END,
            is_archived = CASE WHEN ? > last_message_at THEN 0 ELSE is_archived END,
            is_trashed = CASE WHEN ? > last_message_at THEN 0 ELSE is_trashed END,
            snoozed_until = CASE WHEN ? > last_message_at THEN NULL ELSE snoozed_until END,
            last_message_at = CASE WHEN ? > last_message_at THEN ? ELSE last_message_at END,
            is_unread = CASE WHEN ? = 1 THEN 1 ELSE is_unread END,
            is_starred = CASE WHEN ? = 1 THEN 1 ELSE is_starred END,
            is_sent_only = CASE WHEN ? = 0 THEN 0 ELSE is_sent_only END,
            ai_triaged = 0
        WHERE id = ?
      `).run(
        sentAt,
        snippet,
        sentAt,
        sentAt,
        sentAt,
        sentAt,
        sentAt,
        isUnread ? 1 : 0,
        isStarred ? 1 : 0,
        isFromMe ? 1 : 0,
        localThreadId
      );
    }

    bodyHtml = extractInlineDataImages(bodyHtml, {
      accountId: account.id,
      messageId: localMsgId,
      threadId: localThreadId,
    });

    db.prepare(`
      INSERT INTO messages (
        id, thread_id, account_id, message_id_header,
        from_name, from_email, to_json, cc_json, subject, body_text, body_html,
        calendar_invite_json, sent_at, is_from_me, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, '[]')
    `).run(
      localMsgId,
      localThreadId,
      account.id,
      m.id,
      sender.name,
      sender.email,
      JSON.stringify(toList),
      JSON.stringify(ccList),
      subject,
      bodyText.slice(0, 40000),
      bodyHtml ? bodyHtml.slice(0, 2_000_000) : null,
      sentAt,
      isFromMe ? 1 : 0
    );

    indexMessageFts({
      id: localMsgId,
      thread_id: localThreadId,
      account_id: account.id,
      subject,
      from_name: sender.name,
      from_email: sender.email,
      body_text: bodyText.slice(0, 15000),
    });

    newThreadIds.add(localThreadId);
    syncedCount++;
  }

  return { syncedCount, newThreads: Array.from(newThreadIds) };
}

const inFlightSyncs = new Map<string, Promise<{ syncedCount: number; newThreads: string[] }>>();

export async function syncMailAccount(accountId: string): Promise<{ syncedCount: number; newThreads: string[] }> {
  const existing = inFlightSyncs.get(accountId);
  if (existing) {
    return existing;
  }

  const job = (async () => {
    const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as unknown as AccountRow | undefined;
    if (!account) throw new Error('Account not found');

    db.prepare('UPDATE accounts SET sync_status = ?, sync_error = NULL WHERE id = ?').run('syncing', accountId);

    try {
      const auth = await resolveAccountAuth(account);
      let result: { syncedCount: number; newThreads: string[] };

      if (account.provider === 'demo') {
        result = { syncedCount: 0, newThreads: [] };
      } else if (account.auth_type === 'tiiny_cloud' && account.provider === 'outlook') {
        result = await syncOutlookCloudAccount(account, auth.cloudUserId);
      } else if (account.auth_type === 'oauth2' && account.provider === 'gmail' && auth.accessToken) {
        result = await syncGmailOAuthAccount(account, auth.accessToken);
      } else if (account.auth_type === 'oauth2' && account.provider === 'outlook' && auth.accessToken) {
        result = await syncOutlookOAuthAccount(account, auth.accessToken);
      } else {
        if (!account.imap_host) {
          throw new Error('Account is missing IMAP host configuration.');
        }
        result = await syncImapMessages(account, auth);
      }

      db.prepare('UPDATE accounts SET sync_status = ?, last_synced_at = ?, sync_error = NULL WHERE id = ?').run(
        'idle',
        new Date().toISOString(),
        accountId
      );
      return result;
    } catch (err) {
      const stage = account.auth_type === 'oauth2' || account.auth_type === 'tiiny_cloud' ? 'API' : 'IMAP';
      const message = formatFriendlyError(err, stage);
      db.prepare('UPDATE accounts SET sync_status = ?, sync_error = ? WHERE id = ?').run('error', message, accountId);
      throw new Error(message);
    } finally {
      inFlightSyncs.delete(accountId);
    }
  })();

  inFlightSyncs.set(accountId, job);
  return job;
}

async function safeCloseImap(client: ImapFlow | null): Promise<void> {
  if (!client) return;
  await Promise.race([
    client.logout().catch(() => {}),
    new Promise<void>((resolve) =>
      setTimeout(() => {
        try {
          client.close();
        } catch {
          // ignore
        }
        resolve();
      }, 2500)
    ),
  ]);
}

function findTextBodyPart(node: Record<string, unknown> | undefined): { textPart?: string; htmlPart?: string } {
  const found: { textPart?: string; htmlPart?: string } = {};
  const walk = (n: Record<string, unknown> | undefined) => {
    if (!n) return;
    const type = String(n.type || '').toLowerCase();
    const part = typeof n.part === 'string' ? n.part : undefined;
    if (part && type === 'text/plain' && !found.textPart) found.textPart = part;
    if (part && type === 'text/html' && !found.htmlPart) found.htmlPart = part;
    const children = n.childNodes as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(children)) {
      for (const c of children) walk(c);
    }
  };
  walk(node);
  return found;
}

async function readStreamToBuffer(stream: AsyncIterable<Buffer | Uint8Array | string>, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) break;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function normalizeMessageIdHeader(raw?: string | null): string {
  return (raw || '').trim().replace(/^<+|>+$/g, '').trim().toLowerCase();
}

function findImapSentMailboxPath(mailboxes: ListResponse[]): string | null {
  const bySpecialUse = mailboxes.find(
    (m) => m.specialUse === '\\Sent' || m.flags.has('\\Sent') || m.flags.has('\\sent')
  );
  if (bySpecialUse?.path) return bySpecialUse.path;

  const exactCandidates = [
    '[Gmail]/Sent Mail',
    '[Google Mail]/Sent Mail',
    'Sent',
    'Sent Items',
    'Sent Messages',
    'INBOX.Sent',
    '已发送',
  ];
  for (const candidate of exactCandidates) {
    const hit = mailboxes.find((m) => m.path.toLowerCase() === candidate.toLowerCase());
    if (hit?.path) return hit.path;
  }
  const leafHit = mailboxes.find((m) => {
    const leaf = (m.name || '').trim().toLowerCase();
    return leaf === 'sent' || leaf === 'sent mail' || leaf === 'sent items' || leaf === 'sent messages' || leaf === '已发送';
  });
  return leafHit?.path || null;
}

const excludedImapMailboxFlags = new Set([
  '\\noselect', '\\nonexistent', '\\all', '\\archive', '\\drafts', '\\flagged',
  '\\important', '\\inbox', '\\junk', '\\sent', '\\trash',
]);

function getImapUidValidity(imap: ImapFlow): string | null {
  return imap.mailbox ? imap.mailbox.uidValidity?.toString() ?? null : null;
}

async function syncImapMessages(
  account: AccountRow,
  auth: { user: string; pass?: string; accessToken?: string }
): Promise<{ syncedCount: number; newThreads: string[] }> {
  const startedAt = Date.now();
  const MAX_TOTAL_MS = 180_000;
  const INACTIVITY_MS = 22_000;
  const HUGE_MESSAGE_BYTES = 15 * 1024 * 1024;
  const MEDIUM_MESSAGE_BYTES = 1.5 * 1024 * 1024;
  const SMALL_BATCH_SIZE = 5;

  const newThreadIds = new Set<string>();
  let syncedCount = 0;
  let client: ImapFlow | null = null;
  let stalled = false;
  let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

  // Track normalized Message-ID headers already in this account so Sent folder sync
  // never duplicates emails sent from Daily Mail itself or self-sent copies already in INBOX.
  const knownMessageIds = new Set<string>();
  const existingHeaderRows = db
    .prepare('SELECT message_id_header FROM messages WHERE account_id = ? AND message_id_header IS NOT NULL')
    .all(account.id) as unknown as Array<{ message_id_header: string }>;
  for (const r of existingHeaderRows) {
    const norm = normalizeMessageIdHeader(r.message_id_header);
    if (norm) knownMessageIds.add(norm);
  }

  const clearInactivity = () => {
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
  };

  const resetInactivity = () => {
    clearInactivity();
    inactivityTimer = setTimeout(() => {
      stalled = true;
      try {
        client?.close();
      } catch {
        // ignore
      }
    }, INACTIVITY_MS);
  };

  const persistParsedImapMessage = async (params: {
    uid: number;
    folder: 'inbox' | 'sent';
    mailbox: string | null;
    uidValidity: string | null;
    flags?: Set<string>;
    source?: Buffer;
    fallbackEnvelope?: {
      subject?: string;
      date?: Date;
      messageId?: string;
      inReplyTo?: string;
      from?: Array<{ name?: string; address?: string }>;
      to?: Array<{ name?: string; address?: string }>;
      cc?: Array<{ name?: string; address?: string }>;
    };
    fallbackText?: string;
    fallbackHtml?: string | null;
    oversizedNote?: string;
  }) => {
    if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id)) return;
    const isSentFolder = params.folder === 'sent';
    const sentLocalMsgId = `imap-sent-${account.id}-${params.uid}`;

    if (isSentFolder) {
      const alreadyExists = db.prepare('SELECT id FROM messages WHERE id = ? LIMIT 1').get(sentLocalMsgId);
      if (alreadyExists) return;
    } else {
      const alreadyExists = db
        .prepare(`SELECT id FROM messages WHERE account_id = ? AND COALESCE(imap_mailbox_uid, external_uid) = ?
          AND imap_mailbox IS ? AND imap_uid_validity IS ? LIMIT 1`)
        .get(account.id, params.uid, params.mailbox, params.uidValidity);
      if (alreadyExists) return;
    }

    let subject = '(No subject)';
    let fromEmail = isSentFolder ? account.email.toLowerCase() : 'unknown@unknown';
    let fromName = isSentFolder ? account.name || account.email.split('@')[0] : 'Unknown';
    let toList: Array<{ name: string; email: string }> = [];
    let ccList: Array<{ name: string; email: string }> = [];
    let listUnsubscribe: string | null = null;
    let bodyText = '';
    let bodyHtml: string | null = null;
    let sentAt = new Date().toISOString();
    let messageIdHeader: string | null = null;
    let inReplyTo: string | null = null;
    let referenceIds: string[] = [];
    let parsedAttachments: Array<{
      filename?: string;
      contentType?: string;
      content?: Buffer | Uint8Array | string;
      contentDisposition?: string;
      cid?: string;
      contentId?: string;
      related?: boolean;
    }> = [];

    if (params.source) {
      const parsed = await simpleParser(params.source, { keepCidLinks: true });
      subject = (parsed.subject || '(No subject)').trim();
      const fromAddr = parsed.from?.value?.[0];
      fromEmail = (fromAddr?.address || (isSentFolder ? account.email : 'unknown@unknown')).toLowerCase();
      fromName = fromAddr?.name || fromEmail.split('@')[0];

      toList = (parsed.to
        ? Array.isArray(parsed.to)
          ? parsed.to.flatMap((t) => t.value)
          : parsed.to.value
        : []
      ).map((v) => ({ name: v.name || (v.address || '').split('@')[0], email: (v.address || '').toLowerCase() }));

      ccList = (parsed.cc
        ? Array.isArray(parsed.cc)
          ? parsed.cc.flatMap((t) => t.value)
          : parsed.cc.value
        : []
      ).map((v) => ({ name: v.name || (v.address || '').split('@')[0], email: (v.address || '').toLowerCase() }));

      listUnsubscribe = parseListUnsubscribeHeader(parsed.headers?.get('list-unsubscribe'));

      bodyText = (
        parsed.text ||
        (typeof parsed.html === 'string' ? stripHtml(parsed.html) : '') ||
        ''
      ).trim();
      bodyHtml = typeof parsed.html === 'string' ? parsed.html : null;
      sentAt = (parsed.date || new Date()).toISOString();
      messageIdHeader = parsed.messageId || null;
      inReplyTo = parsed.inReplyTo || null;
      if (parsed.references) {
        referenceIds = Array.isArray(parsed.references)
          ? parsed.references.filter(Boolean)
          : String(parsed.references).split(/\s+/).filter(Boolean);
      }
      parsedAttachments = parsed.attachments || [];
    } else if (params.fallbackEnvelope) {
      const env = params.fallbackEnvelope;
      subject = (env.subject || '(No subject)').trim();
      const fromAddr = env.from?.[0];
      fromEmail = (fromAddr?.address || (isSentFolder ? account.email : 'unknown@unknown')).toLowerCase();
      fromName = fromAddr?.name || fromEmail.split('@')[0];
      toList = (env.to || []).map((v) => ({
        name: v.name || (v.address || '').split('@')[0],
        email: (v.address || '').toLowerCase(),
      }));
      ccList = (env.cc || []).map((v) => ({
        name: v.name || (v.address || '').split('@')[0],
        email: (v.address || '').toLowerCase(),
      }));
      bodyHtml = params.fallbackHtml || null;
      bodyText = (params.fallbackText || (bodyHtml ? stripHtml(bodyHtml) : '') || params.oversizedNote || '').trim();
      if (params.oversizedNote && !bodyText.includes(params.oversizedNote)) {
        bodyText = `${bodyText}\n\n[${params.oversizedNote}]`.trim();
      }
      sentAt = (env.date || new Date()).toISOString();
      messageIdHeader = env.messageId || null;
      inReplyTo = env.inReplyTo || null;
    }

    const normMsgId = normalizeMessageIdHeader(messageIdHeader);
    if (isSentFolder && normMsgId && knownMessageIds.has(normMsgId)) {
      return;
    }

    const isFromMe = isSentFolder || fromEmail === account.email.toLowerCase();
    const isUnread = isSentFolder ? false : !(params.flags && params.flags.has('\\Seen'));
    const isStarred = Boolean(params.flags && params.flags.has('\\Flagged'));

    let threadId: string | null = null;
    const candidateParentIds = [
      ...(inReplyTo ? [inReplyTo] : []),
      ...referenceIds.slice().reverse(),
    ];
    for (const refId of candidateParentIds) {
      const trimmed = refId.trim();
      if (!trimmed) continue;
      const bare = trimmed.replace(/^<+|>+$/g, '');
      const parent = db
        .prepare(
          'SELECT thread_id FROM messages WHERE account_id = ? AND (message_id_header = ? OR message_id_header = ? OR message_id_header = ?) LIMIT 1'
        )
        .get(account.id, trimmed, `<${bare}>`, bare) as { thread_id: string } | undefined;
      if (parent) {
        threadId = parent.thread_id;
        break;
      }
    }
    if (!threadId) {
      const normSubj = normalizeSubjectForThread(subject);
      if (normSubj) {
        const recentThreads = db
          .prepare('SELECT id, subject FROM threads WHERE account_id = ? ORDER BY last_message_at DESC LIMIT 200')
          .all(account.id) as unknown as Array<{ id: string; subject: string }>;
        const matched = recentThreads.find((t) => normalizeSubjectForThread(t.subject) === normSubj);
        if (matched) threadId = matched.id;
      }
    }

    const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 140);
    const msgId = isSentFolder ? sentLocalMsgId : `msg-${crypto.randomUUID()}`;

    if (!threadId) {
      threadId = `thr-${crypto.randomUUID()}`;
      const participants = [{ name: fromName, email: fromEmail }, ...toList].filter(
        (p, idx, arr) => arr.findIndex((x) => x.email === p.email) === idx
      );
      if (isSentFolder) {
        const recipientLabel = toList[0]?.name || toList[0]?.email || 'recipient';
        db.prepare(`
          INSERT INTO threads (
            id, account_id, subject, participants_json, snippet, last_message_at,
            message_count, is_unread, is_starred, is_archived, is_sent_only,
            ai_triaged, ai_category, ai_urgency, ai_needs_reply, ai_summary
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, 0, 1, 1, 'fyi', 'normal', 0, ?)
        `).run(
          threadId,
          account.id,
          subject,
          JSON.stringify(participants),
          snippet,
          sentAt,
          isStarred ? 1 : 0,
          `Sent to ${recipientLabel}: ${snippet.slice(0, 80)}`
        );
      } else {
        db.prepare(`
          INSERT INTO threads (
            id, account_id, subject, participants_json, snippet, last_message_at,
            message_count, is_unread, is_starred, is_archived, is_sent_only,
            ai_triaged, ai_category, ai_urgency, ai_needs_reply
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, 0, 'priority', 'normal', 0)
        `).run(
          threadId,
          account.id,
          subject,
          JSON.stringify(participants),
          snippet,
          sentAt,
          isUnread ? 1 : 0,
          isStarred ? 1 : 0,
          isFromMe ? 1 : 0
        );
      }
    } else if (isSentFolder) {
      db.prepare(`
        UPDATE threads
        SET message_count = message_count + 1,
            snippet = CASE WHEN ? >= last_message_at THEN ? ELSE snippet END,
            last_message_at = CASE WHEN ? >= last_message_at THEN ? ELSE last_message_at END,
            is_unread = CASE WHEN ? >= last_message_at THEN 0 ELSE is_unread END,
            ai_needs_reply = CASE WHEN ? >= last_message_at THEN 0 ELSE ai_needs_reply END,
            is_starred = CASE WHEN ? = 1 THEN 1 ELSE is_starred END
        WHERE id = ?
      `).run(sentAt, snippet, sentAt, sentAt, sentAt, sentAt, isStarred ? 1 : 0, threadId);
    } else {
      db.prepare(`
        UPDATE threads
        SET message_count = message_count + 1,
            snippet = CASE WHEN ? > last_message_at THEN ? ELSE snippet END,
            is_archived = CASE WHEN ? > last_message_at THEN 0 ELSE is_archived END,
            is_trashed = CASE WHEN ? > last_message_at THEN 0 ELSE is_trashed END,
            snoozed_until = CASE WHEN ? > last_message_at THEN NULL ELSE snoozed_until END,
            last_message_at = CASE WHEN ? > last_message_at THEN ? ELSE last_message_at END,
            is_unread = CASE WHEN ? = 1 THEN 1 ELSE is_unread END,
            is_starred = CASE WHEN ? = 1 THEN 1 ELSE is_starred END,
            is_sent_only = CASE WHEN ? = 0 THEN 0 ELSE is_sent_only END,
            ai_triaged = 0
        WHERE id = ?
      `).run(
        sentAt,
        snippet,
        sentAt,
        sentAt,
        sentAt,
        sentAt,
        sentAt,
        isUnread ? 1 : 0,
        isStarred ? 1 : 0,
        isFromMe ? 1 : 0,
        threadId
      );
    }

    // Save real attachment payloads & rewrite cid: inline image URLs
    const cidMap = new Map<string, string>();
    let parsedInvite: ParsedCalendarInvite | null = null;
    const attMeta: Array<{ filename: string; contentType: string; size: number }> = [];

    for (const a of parsedAttachments.slice(0, 50)) {
      const fname = a.filename || 'attachment';
      const ctype = a.contentType || 'application/octet-stream';
      const buf = Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content || '');
      if (buf.length === 0 || buf.length > 15 * 1024 * 1024) continue;

      if (!parsedInvite && (ctype.toLowerCase().includes('calendar') || fname.toLowerCase().endsWith('.ics'))) {
        parsedInvite = parseIcsContent(buf.toString('utf8'));
      }

      const rawCid = a.cid || a.contentId || null;
      const isInline = Boolean(a.contentDisposition === 'inline' || a.related || rawCid);
      const saved = saveAttachmentBuffer({
        accountId: account.id,
        messageId: msgId,
        threadId,
        filename: fname,
        contentType: ctype,
        content: buf,
        contentId: rawCid,
        isInline: isInline && !fname.toLowerCase().endsWith('.ics'),
      });
      if (rawCid) {
        const cleanCid = rawCid.replace(/^<|>$/g, '').trim();
        cidMap.set(cleanCid, saved.id);
        cidMap.set(cleanCid.toLowerCase(), saved.id);
      }
      if (!saved.is_inline) {
        attMeta.push({ filename: fname, contentType: ctype, size: buf.length });
      }
    }

    bodyHtml = extractInlineDataImages(rewriteInlineCidUrls(bodyHtml, cidMap), {
      accountId: account.id,
      messageId: msgId,
      threadId,
    });

    db.prepare(`
      INSERT INTO messages (
        id, thread_id, account_id, external_uid, imap_mailbox, imap_mailbox_uid, imap_uid_validity, message_id_header, in_reply_to,
        from_name, from_email, to_json, cc_json, subject, body_text, body_html,
        list_unsubscribe, calendar_invite_json, sent_at, is_from_me, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      msgId,
      threadId,
      account.id,
      isSentFolder || params.mailbox ? null : params.uid,
      params.mailbox,
      params.mailbox ? params.uid : null,
      params.uidValidity,
      messageIdHeader,
      inReplyTo,
      fromName,
      fromEmail,
      JSON.stringify(toList),
      JSON.stringify(ccList),
      subject,
      bodyText.slice(0, 40000),
      bodyHtml ? bodyHtml.slice(0, 2_000_000) : null,
      listUnsubscribe,
      parsedInvite ? JSON.stringify(parsedInvite) : null,
      sentAt,
      isFromMe ? 1 : 0,
      JSON.stringify(attMeta)
    );

    if (normMsgId) knownMessageIds.add(normMsgId);

    indexMessageFts({
      id: msgId,
      thread_id: threadId,
      account_id: account.id,
      subject,
      from_name: fromName,
      from_email: fromEmail,
      body_text: bodyText.slice(0, 15000),
    });

    if (!isSentFolder) {
      newThreadIds.add(threadId);
    }
    syncedCount++;
  };

  const connRef: {
    current: { imap: ImapFlow; lock: { release: () => void } | null; mailboxPath: string | null } | null;
  } = { current: null };

  const ensureMailboxOpen = async (mailboxPath: string): Promise<ImapFlow> => {
    stalled = false;
    resetInactivity();
    if (connRef.current && connRef.current.imap.usable) {
      if (connRef.current.mailboxPath === mailboxPath && connRef.current.lock) {
        return connRef.current.imap;
      }
      try {
        connRef.current.lock?.release();
      } catch {
        // ignore
      }
      connRef.current.lock = null;
      connRef.current.mailboxPath = null;
      const lock = await connRef.current.imap.getMailboxLock(mailboxPath);
      resetInactivity();
      connRef.current.lock = lock;
      connRef.current.mailboxPath = mailboxPath;
      return connRef.current.imap;
    }

    if (connRef.current) {
      try {
        connRef.current.lock?.release();
      } catch {
        // ignore
      }
      await safeCloseImap(connRef.current.imap);
      connRef.current = null;
      client = null;
    }

    const imap = createImapClient(account.imap_host!, account.imap_port, Boolean(account.imap_secure), auth);
    client = imap;
    connRef.current = { imap, lock: null, mailboxPath: null };
    await imap.connect();
    resetInactivity();
    const lock = await imap.getMailboxLock(mailboxPath);
    resetInactivity();
    connRef.current = { imap, lock, mailboxPath };
    return imap;
  };

  const syncFolderPass = async (mailboxPath: string, folder: 'inbox' | 'sent', folderLimit: number, sinceDate: Date) => {
    const imap = await ensureMailboxOpen(mailboxPath);
    const mailbox = folder === 'inbox' && mailboxPath !== 'INBOX' ? mailboxPath : null;
    const uidValidity = mailbox ? getImapUidValidity(imap) : null;
    if (mailbox && !uidValidity) throw new Error('IMAP server did not report UIDVALIDITY.');

    const reopenFolder = async () => {
      const activeImap = await ensureMailboxOpen(mailboxPath);
      if (mailbox && getImapUidValidity(activeImap) !== uidValidity) {
        throw new Error('IMAP mailbox UIDVALIDITY changed during sync.');
      }
      return activeImap;
    };
    let targetUids: number[] = [];
    try {
      const searchResult = await imap.search({ since: sinceDate }, { uid: true });
      const allUids = Array.isArray(searchResult) ? searchResult : [];
      targetUids = allUids.slice(-folderLimit);
    } catch (searchErr) {
      console.warn(
        `[IMAP sync] SEARCH SINCE fallback (${account.imap_host} ${mailboxPath}):`,
        searchErr instanceof Error ? searchErr.message : searchErr
      );
    }
    resetInactivity();

    // Fallback to newest sequence numbers if SEARCH SINCE failed or returned nothing on non-empty mailbox
    const mailboxExists =
      imap.mailbox && typeof imap.mailbox === 'object' ? Number(imap.mailbox.exists || 0) : 0;
    if (targetUids.length === 0 && mailboxExists > 0) {
      const startSeq = Math.max(1, mailboxExists - folderLimit + 1);
      for await (const meta of imap.fetch(`${startSeq}:*`, { uid: true })) {
        if (meta.uid) targetUids.push(meta.uid);
      }
      resetInactivity();
    }

    const existingUids = new Set<number>();
    if (folder === 'sent') {
      const prefix = `imap-sent-${account.id}-`;
      const rows = db
        .prepare('SELECT id FROM messages WHERE account_id = ? AND id LIKE ?')
        .all(account.id, `${prefix}%`) as unknown as Array<{ id: string }>;
      for (const r of rows) {
        const parsedUid = Number(r.id.slice(prefix.length));
        if (Number.isFinite(parsedUid)) existingUids.add(parsedUid);
      }
    } else {
      const rows = db
        .prepare(`SELECT COALESCE(imap_mailbox_uid, external_uid) AS uid FROM messages
          WHERE account_id = ? AND imap_mailbox IS ? AND imap_uid_validity IS ?
            AND COALESCE(imap_mailbox_uid, external_uid) IS NOT NULL`)
        .all(account.id, mailbox, uidValidity) as unknown as Array<{ uid: number }>;
      for (const row of rows) existingUids.add(row.uid);
    }

    // Sort newest-first so the user immediately receives their latest emails
    const missingUids = targetUids
      .filter((u) => !existingUids.has(u))
      .sort((a, b) => b - a);

    let queue: Array<{ uid: number; size: number; flags?: Set<string> }> = [];
    if (missingUids.length > 0) {
      const sizeMap = new Map<number, { size: number; flags?: Set<string>; messageId?: string }>();
      for await (const meta of imap.fetch(
        missingUids,
        folder === 'sent' ? { uid: true, flags: true, size: true, envelope: true } : { uid: true, flags: true, size: true },
        { uid: true }
      )) {
        sizeMap.set(meta.uid, {
          size: Number(meta.size || 0),
          flags: meta.flags,
          messageId: meta.envelope?.messageId,
        });
      }
      resetInactivity();
      queue = missingUids
        .filter((uid) => {
          if (folder !== 'sent') return true;
          const norm = normalizeMessageIdHeader(sizeMap.get(uid)?.messageId);
          return !norm || !knownMessageIds.has(norm);
        })
        .map((uid) => ({
          uid,
          size: sizeMap.get(uid)?.size || 0,
          flags: sizeMap.get(uid)?.flags,
        }));
    }

    console.log(
      `[IMAP sync] ${account.imap_host} (${mailboxPath}) discovered ${targetUids.length} recent (${queue.length} new) in ${Date.now() - startedAt}ms`
    );

    const fetchEnvelopeAndBodyOnly = async (
      activeImap: ImapFlow,
      item: { uid: number; size: number; flags?: Set<string> },
      reasonNote?: string
    ) => {
      const fetched = await activeImap.fetchOne(
        String(item.uid),
        { uid: true, flags: true, envelope: true, bodyStructure: true },
        { uid: true }
      );
      resetInactivity();
      if (fetched && typeof fetched === 'object') {
        const parts = findTextBodyPart(fetched.bodyStructure as unknown as Record<string, unknown> | undefined);
        let textContent = '';
        let htmlContent: string | null = null;
        if (parts.textPart) {
          try {
            const dl = await activeImap.download(String(item.uid), parts.textPart, { uid: true });
            textContent = (await readStreamToBuffer(dl.content)).toString('utf8');
            resetInactivity();
          } catch {
            // ignore
          }
        }
        if (parts.htmlPart) {
          try {
            const dl = await activeImap.download(String(item.uid), parts.htmlPart, { uid: true });
            htmlContent = (await readStreamToBuffer(dl.content)).toString('utf8');
            resetInactivity();
          } catch {
            // ignore
          }
        }
        const mb = (item.size / (1024 * 1024)).toFixed(1);
        await persistParsedImapMessage({
          uid: item.uid,
          folder,
          mailbox,
          uidValidity,
          flags: fetched.flags || item.flags,
          fallbackEnvelope: fetched.envelope,
          fallbackText: textContent,
          fallbackHtml: htmlContent,
          oversizedNote:
            reasonNote || `Large email (${mb} MB) synced without raw attachments to keep inbox fast`,
        });
      }
    };

    // Build size-aware batches: small messages in groups of 5, medium/huge 1-by-1 so nothing stalls the socket
    const batches: Array<Array<{ uid: number; size: number; flags?: Set<string>; forceBodyOnly?: boolean }>> = [];
    let currentSmall: Array<{ uid: number; size: number; flags?: Set<string>; forceBodyOnly?: boolean }> = [];
    for (const item of queue) {
      if (item.size > MEDIUM_MESSAGE_BYTES) {
        if (currentSmall.length > 0) {
          batches.push(currentSmall);
          currentSmall = [];
        }
        batches.push([item]);
      } else {
        currentSmall.push(item);
        if (currentSmall.length >= SMALL_BATCH_SIZE) {
          batches.push(currentSmall);
          currentSmall = [];
        }
      }
    }
    if (currentSmall.length > 0) batches.push(currentSmall);

    let reconnectsUsed = 0;
    const MAX_RECONNECTS = 6;

    for (let bi = 0; bi < batches.length; bi++) {
      if (Date.now() - startedAt > MAX_TOTAL_MS) {
        console.warn(`[IMAP sync] ${account.imap_host} (${mailboxPath}) reached ${MAX_TOTAL_MS}ms budget after ${syncedCount} msgs; returning partial progress`);
        break;
      }
      if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id)) break;

      const batch = batches[bi];
      const isSingleBodyOnly =
        batch.length === 1 && (Boolean(batch[0].forceBodyOnly) || batch[0].size > HUGE_MESSAGE_BYTES);

      try {
        const activeImap = await reopenFolder();
        resetInactivity();

        if (isSingleBodyOnly) {
          // Guard: >6MB email or fallback — fetch envelope + text/html body only so large attachments never stall sync
          await fetchEnvelopeAndBodyOnly(activeImap, batch[0]);
          continue;
        }

        // Drain the small batch from the IMAP socket first (prevents TCP backpressure ECONNRESET on Feishu/QQ/163!)
        const buffered: Array<{ uid: number; flags?: Set<string>; source: Buffer }> = [];
        for await (const msg of activeImap.fetch(
          batch.map((b) => b.uid),
          { uid: true, flags: true, source: true },
          { uid: true }
        )) {
          resetInactivity();
          if (msg.source) {
            buffered.push({ uid: msg.uid, flags: msg.flags, source: Buffer.from(msg.source) });
          }
        }

        // Parse & persist offline after socket batch completes
        for (const item of buffered) {
          await persistParsedImapMessage({
            uid: item.uid,
            folder,
            mailbox,
            uidValidity,
            flags: item.flags,
            source: item.source,
          });
          resetInactivity();
        }
      } catch (batchErr) {
        console.warn(
          `[IMAP sync] batch ${bi + 1}/${batches.length} failed (${account.imap_host} ${mailboxPath}):`,
          batchErr instanceof Error ? batchErr.message : batchErr
        );
        try {
          connRef.current?.lock?.release();
        } catch {
          // ignore
        }
        await safeCloseImap(connRef.current?.imap || null);
        connRef.current = null;
        client = null;

        if (reconnectsUsed < MAX_RECONNECTS && Date.now() - startedAt < MAX_TOTAL_MS - 15_000) {
          reconnectsUsed++;
          if (batch.length > 1) {
            // Split failed multi-UID batch into 1-by-1 items so one bad message never blocks its neighbors
            batches.splice(bi + 1, 0, ...batch.map((x) => [x]));
          } else if (!batch[0].forceBodyOnly) {
            // Single message failed full-source download: immediately downgrade it to fast body-only fallback
            batches.splice(bi + 1, 0, [{ ...batch[0], forceBodyOnly: true }]);
          }
          continue;
        }

        // If we already saved emails or this is the secondary Sent pass, stop gracefully
        if (syncedCount > 0 || folder === 'sent') {
          break;
        }
        if (stalled) {
          throw new Error('IMAP server stopped responding. Please try again.');
        }
        throw batchErr;
      }
    }

    // Repair any previously synced messages whose HTML was hard-truncated at the old 400,000-char cap
    // (caused by mailparser inlining cid: screenshots as giant base64 strings).
    const truncatedCandidates: Array<{ id: string; threadId: string; uid: number }> = [];
    if (folder === 'sent') {
      const prefix = `imap-sent-${account.id}-`;
      const rows = db
        .prepare(
          'SELECT id, thread_id FROM messages WHERE account_id = ? AND id LIKE ? AND LENGTH(body_html) = 400000 LIMIT 6'
        )
        .all(account.id, `${prefix}%`) as unknown as Array<{ id: string; thread_id: string }>;
      for (const r of rows) {
        const parsedUid = Number(r.id.slice(prefix.length));
        if (Number.isFinite(parsedUid)) {
          truncatedCandidates.push({ id: r.id, threadId: r.thread_id, uid: parsedUid });
        }
      }
    } else {
      const rows = db
        .prepare(
          `SELECT id, thread_id, COALESCE(imap_mailbox_uid, external_uid) AS uid FROM messages
            WHERE account_id = ? AND imap_mailbox IS ? AND imap_uid_validity IS ?
              AND COALESCE(imap_mailbox_uid, external_uid) IS NOT NULL AND LENGTH(body_html) = 400000 LIMIT 6`
        )
        .all(account.id, mailbox, uidValidity) as unknown as Array<{ id: string; thread_id: string; uid: number }>;
      for (const r of rows) {
        truncatedCandidates.push({ id: r.id, threadId: r.thread_id, uid: r.uid });
      }
    }

    for (const cand of truncatedCandidates) {
      if (Date.now() - startedAt > MAX_TOTAL_MS - 15_000) break;
      if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id)) break;
      try {
        const activeImap = await reopenFolder();
        resetInactivity();
        const fetched = await activeImap.fetchOne(
          String(cand.uid),
          { uid: true, source: true },
          { uid: true }
        );
        resetInactivity();
        if (!fetched || typeof fetched !== 'object' || !fetched.source) continue;

        const parsed = await simpleParser(Buffer.from(fetched.source), { keepCidLinks: true });
        let repairedHtml = typeof parsed.html === 'string' ? parsed.html : null;
        if (!repairedHtml) continue;

        db.prepare('DELETE FROM attachments WHERE message_id = ?').run(cand.id);
        const cidMap = new Map<string, string>();
        const attMeta: Array<{ filename: string; contentType: string; size: number }> = [];
        for (const a of (parsed.attachments || []).slice(0, 50)) {
          const fname = a.filename || 'attachment';
          const ctype = a.contentType || 'application/octet-stream';
          const buf = Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content || '');
          if (buf.length === 0 || buf.length > 15 * 1024 * 1024) continue;
          const rawCid = a.cid || a.contentId || null;
          const isInline = Boolean(a.contentDisposition === 'inline' || a.related || rawCid);
          const saved = saveAttachmentBuffer({
            accountId: account.id,
            messageId: cand.id,
            threadId: cand.threadId,
            filename: fname,
            contentType: ctype,
            content: buf,
            contentId: rawCid,
            isInline: isInline && !fname.toLowerCase().endsWith('.ics'),
          });
          if (rawCid) {
            const cleanCid = rawCid.replace(/^<|>$/g, '').trim();
            cidMap.set(cleanCid, saved.id);
            cidMap.set(cleanCid.toLowerCase(), saved.id);
          }
          if (!saved.is_inline) {
            attMeta.push({ filename: fname, contentType: ctype, size: buf.length });
          }
        }

        repairedHtml = extractInlineDataImages(rewriteInlineCidUrls(repairedHtml, cidMap), {
          accountId: account.id,
          messageId: cand.id,
          threadId: cand.threadId,
        });
        if (!repairedHtml) continue;

        db.prepare('UPDATE messages SET body_html = ?, attachments_json = ? WHERE id = ?').run(
          repairedHtml.slice(0, 2_000_000),
          JSON.stringify(attMeta),
          cand.id
        );
        syncedCount++;
        console.log(
          `[IMAP sync] Repaired truncated HTML for ${cand.id} (${repairedHtml.length} chars, ${Math.floor(cidMap.size / 2)} cid images)`
        );
      } catch (repErr) {
        console.warn(
          `[IMAP sync] Truncated HTML repair skipped for ${cand.id}:`,
          repErr instanceof Error ? repErr.message : repErr
        );
      }
    }
  };

  try {
    const limit = Math.max(10, Math.min(account.sync_limit || 50, 200));
    const sinceDate = new Date(Date.now() - (account.sync_days || 30) * 24 * 3600 * 1000);

    await syncFolderPass('INBOX', 'inbox', limit, sinceDate);

    const canSyncAnotherFolder = () => Date.now() - startedAt < MAX_TOTAL_MS - 15_000 &&
      Boolean(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id));

    let mailboxes: ListResponse[] = [];
    if (canSyncAnotherFolder()) {
      try {
        const activeImap = await ensureMailboxOpen('INBOX');
        mailboxes = await activeImap.list();
        resetInactivity();
      } catch (err) {
        console.warn('[IMAP sync] Unable to list mailboxes:', err instanceof Error ? err.message : err);
      }
    }

    const sentPath = findImapSentMailboxPath(mailboxes);
    const additionalFolders: Array<{ path: string; kind: 'inbox' | 'sent' }> = [];
    if (account.provider === 'custom') {
      for (const mailbox of mailboxes) {
        if (mailbox.path.toUpperCase() === 'INBOX' || mailbox.path === sentPath) continue;
        if (mailbox.specialUse || [...mailbox.flags].some((flag) => excludedImapMailboxFlags.has(flag.toLowerCase()))) continue;
        additionalFolders.push({ path: mailbox.path, kind: 'inbox' });
      }
    }
    if (sentPath && sentPath.toUpperCase() !== 'INBOX') additionalFolders.push({ path: sentPath, kind: 'sent' });

    for (const folder of additionalFolders) {
      if (!canSyncAnotherFolder()) break;
      try {
        await syncFolderPass(folder.path, folder.kind, folder.kind === 'sent' ? Math.min(limit, 50) : limit, sinceDate);
      } catch (err) {
        console.warn(
          `[IMAP sync] Folder sync skipped (${account.imap_host} ${folder.path}):`,
          err instanceof Error ? err.message : err
        );
      }
    }
  } catch (err) {
    if (syncedCount > 0) {
      console.warn(
        `[IMAP sync] ${account.imap_host} returning ${syncedCount} saved messages despite late error:`,
        err instanceof Error ? err.message : err
      );
      return { syncedCount, newThreads: Array.from(newThreadIds) };
    }
    if (stalled) {
      throw new Error('IMAP server stopped responding for 45s. Please try again.');
    }
    throw err;
  } finally {
    clearInactivity();
    try {
      connRef.current?.lock?.release();
    } catch {
      // ignore
    }
    await safeCloseImap(connRef.current?.imap || client);
  }

  console.log(`[IMAP sync] ${account.imap_host} synced ${syncedCount} messages in ${Date.now() - startedAt}ms`);
  return { syncedCount, newThreads: Array.from(newThreadIds) };
}

function buildMimeWithAttachments(params: {
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string | null;
  inReplyTo?: string;
  attachments: AttachmentRow[];
}): string {
  const boundary = `tiiny_${crypto.randomBytes(10).toString('hex')}`;
  const headers = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    ...(params.cc ? [`Cc: ${params.cc}`] : []),
    ...(params.bcc ? [`Bcc: ${params.bcc}`] : []),
    `Subject: ${params.subject}`,
    ...(params.inReplyTo ? [`In-Reply-To: ${params.inReplyTo}`, `References: ${params.inReplyTo}`] : []),
    'MIME-Version: 1.0',
  ];

  if (params.attachments.length === 0 && !params.bodyHtml) {
    return [...headers, 'Content-Type: text/plain; charset="UTF-8"', '', params.bodyText].join('\r\n');
  }

  const parts: string[] = [];
  if (params.bodyHtml) {
    const altBoundary = `alt_${crypto.randomBytes(8).toString('hex')}`;
    parts.push(
      [
        `--${boundary}`,
        `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
        '',
        `--${altBoundary}`,
        'Content-Type: text/plain; charset="UTF-8"',
        '',
        params.bodyText,
        `--${altBoundary}`,
        'Content-Type: text/html; charset="UTF-8"',
        '',
        params.bodyHtml,
        `--${altBoundary}--`,
      ].join('\r\n')
    );
  } else {
    parts.push(
      [`--${boundary}`, 'Content-Type: text/plain; charset="UTF-8"', '', params.bodyText].join('\r\n')
    );
  }

  for (const att of params.attachments) {
    if (!fs.existsSync(att.storage_path)) continue;
    const b64 = fs.readFileSync(att.storage_path).toString('base64');
    parts.push(
      [
        `--${boundary}`,
        `Content-Type: ${att.content_type}; name="${att.filename}"`,
        `Content-Disposition: attachment; filename="${att.filename}"`,
        'Content-Transfer-Encoding: base64',
        '',
        b64,
      ].join('\r\n')
    );
  }

  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    ...parts,
    `--${boundary}--`,
  ].join('\r\n');
}

export async function sendEmailMessage(params: {
  accountId: string;
  to: Array<{ name?: string; email: string }>;
  cc?: Array<{ name?: string; email: string }>;
  bcc?: Array<{ name?: string; email: string }>;
  subject: string;
  bodyText: string;
  bodyHtml?: string | null;
  threadId?: string | null;
  inReplyTo?: string | null;
  attachmentIds?: string[];
  remindIfNoReplyDays?: number | null;
}): Promise<{ threadId: string; messageId: string }> {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(params.accountId) as unknown as AccountRow | undefined;
  if (!account) throw new Error('Account not found');

  const attachmentRows: AttachmentRow[] = [];
  for (const aid of params.attachmentIds || []) {
    const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(aid) as unknown as AttachmentRow | undefined;
    if (row && fs.existsSync(row.storage_path)) attachmentRows.push(row);
  }

  const auth = await resolveAccountAuth(account);
  let messageIdHeader = `<${crypto.randomUUID()}@tiiny.mail>`;

  const fromStr = account.name ? `"${account.name}" <${account.email}>` : account.email;
  const toStr = params.to.map((r) => (r.name ? `"${r.name}" <${r.email}>` : r.email)).join(', ');
  const ccStr = params.cc?.length
    ? params.cc.map((r) => (r.name ? `"${r.name}" <${r.email}>` : r.email)).join(', ')
    : undefined;
  const bccStr = params.bcc?.length
    ? params.bcc.map((r) => (r.name ? `"${r.name}" <${r.email}>` : r.email)).join(', ')
    : undefined;

  if (account.provider === 'demo') {
    // Offline-safe local Demo mailbox: record outgoing message locally without external SMTP
    messageIdHeader = `<demo-sent-${crypto.randomUUID().slice(0, 10)}@tiiny.mail>`;
  } else if (account.auth_type === 'oauth2' && account.provider === 'gmail' && auth.accessToken) {
    const rawMime = buildMimeWithAttachments({
      from: fromStr,
      to: toStr,
      cc: ccStr,
      bcc: bccStr,
      subject: params.subject,
      bodyText: params.bodyText,
      bodyHtml: params.bodyHtml,
      inReplyTo: params.inReplyTo || undefined,
      attachments: attachmentRows,
    });
    const encodedRaw = Buffer.from(rawMime, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const gmailThreadId = params.threadId?.startsWith(`gmail-${account.id}-`)
      ? params.threadId.slice(`gmail-${account.id}-`.length)
      : undefined;

    const sendRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        raw: encodedRaw,
        ...(gmailThreadId ? { threadId: gmailThreadId } : {}),
      }),
    });
    if (!sendRes.ok) {
      throw new Error(`Gmail send failed: ${await sendRes.text()}`);
    }
    const sentData = (await sendRes.json()) as { id?: string };
    if (sentData.id) messageIdHeader = sentData.id;
  } else if (account.auth_type === 'tiiny_cloud' && account.provider === 'outlook') {
    const cloudAttachments = attachmentRows.map((a) => ({
      filename: a.filename,
      mime_type: a.content_type || 'application/octet-stream',
      content_base64: fs.readFileSync(a.storage_path).toString('base64'),
    }));

    const sent = await sendOutlookCloudMessage({
      to: params.to.map((r) => r.email),
      cc: params.cc?.map((r) => r.email),
      bcc: params.bcc?.map((r) => r.email),
      subject: params.subject,
      bodyText: params.bodyText,
      bodyHtml: params.bodyHtml || null,
      attachments: cloudAttachments.length > 0 ? cloudAttachments : undefined,
      userId: auth.cloudUserId,
    });
    if (sent.messageId) messageIdHeader = sent.messageId;
  } else if (account.auth_type === 'oauth2' && account.provider === 'outlook' && auth.accessToken) {
    const graphAttachments = attachmentRows.map((a) => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: a.filename,
      contentType: a.content_type,
      contentBytes: fs.readFileSync(a.storage_path).toString('base64'),
    }));

    const sendRes = await fetch('https://graph.microsoft.com/v1.0/me/sendMail', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          subject: params.subject,
          body: {
            contentType: params.bodyHtml ? 'HTML' : 'Text',
            content: params.bodyHtml || params.bodyText,
          },
          toRecipients: params.to.map((r) => ({ emailAddress: { address: r.email, name: r.name } })),
          ...(params.cc?.length
            ? { ccRecipients: params.cc.map((r) => ({ emailAddress: { address: r.email, name: r.name } })) }
            : {}),
          ...(params.bcc?.length
            ? { bccRecipients: params.bcc.map((r) => ({ emailAddress: { address: r.email, name: r.name } })) }
            : {}),
          ...(graphAttachments.length > 0 ? { attachments: graphAttachments } : {}),
        },
        saveToSentItems: true,
      }),
    });
    if (!sendRes.ok) {
      throw new Error(`Outlook send failed: ${await sendRes.text()}`);
    }
  } else {
    if (!account.smtp_host) throw new Error('Account is missing SMTP host configuration.');
    const transport = createSmtpTransport(account.smtp_host, account.smtp_port, Boolean(account.smtp_secure), auth);
    const info = await transport.sendMail({
      from: fromStr,
      to: toStr,
      cc: ccStr,
      bcc: bccStr,
      subject: params.subject,
      text: params.bodyText,
      html: params.bodyHtml || undefined,
      inReplyTo: params.inReplyTo || undefined,
      references: params.inReplyTo ? [params.inReplyTo] : undefined,
      attachments: attachmentRows.map((a) => ({
        filename: a.filename,
        path: a.storage_path,
        contentType: a.content_type,
      })),
    });
    if (info.messageId) messageIdHeader = info.messageId;
  }

  const now = new Date().toISOString();
  const normalizedTo = params.to.map((r) => ({
    name: r.name || r.email.split('@')[0],
    email: r.email.toLowerCase(),
  }));
  const normalizedCc = (params.cc || []).map((r) => ({
    name: r.name || r.email.split('@')[0],
    email: r.email.toLowerCase(),
  }));
  const normalizedBcc = (params.bcc || []).map((r) => ({
    name: r.name || r.email.split('@')[0],
    email: r.email.toLowerCase(),
  }));

  const remindAt =
    params.remindIfNoReplyDays && params.remindIfNoReplyDays > 0
      ? new Date(Date.now() + params.remindIfNoReplyDays * 24 * 3600 * 1000).toISOString()
      : null;

  let threadId = params.threadId || null;
  const snippet = params.bodyText.replace(/\s+/g, ' ').trim().slice(0, 140);

  if (!threadId) {
    threadId = `thr-${crypto.randomUUID()}`;
    const participants = [{ name: account.name, email: account.email }, ...normalizedTo, ...normalizedCc].filter(
      (p, idx, arr) => arr.findIndex((x) => x.email === p.email) === idx
    );
    const initialCategory = remindAt ? 'waiting' : 'fyi';
    db.prepare(`
      INSERT INTO threads (
        id, account_id, subject, participants_json, snippet, last_message_at,
        message_count, is_unread, is_starred, is_archived, is_sent_only,
        remind_if_no_reply_at, ai_triaged, ai_category, ai_urgency, ai_needs_reply, ai_summary
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0, 0, 1, ?, 1, ?, 'normal', 0, ?)
    `).run(
      threadId,
      account.id,
      params.subject,
      JSON.stringify(participants),
      snippet,
      now,
      remindAt,
      initialCategory,
      `Sent to ${normalizedTo[0]?.name || normalizedTo[0]?.email}: ${snippet.slice(0, 80)}`
    );
  } else {
    const repliedCategory = remindAt ? 'waiting' : 'fyi';
    db.prepare(`
      UPDATE threads
      SET message_count = message_count + 1,
          snippet = ?,
          last_message_at = ?,
          is_unread = 0,
          ai_needs_reply = 0,
          ai_draft = NULL,
          remind_if_no_reply_at = COALESCE(?, remind_if_no_reply_at),
          ai_category = CASE
            WHEN ? = 'waiting' THEN 'waiting'
            WHEN ai_category IN ('priority', 'waiting') THEN 'fyi'
            ELSE ai_category
          END
      WHERE id = ?
    `).run(snippet, now, remindAt, repliedCategory, threadId);
  }

  const msgId = `msg-${crypto.randomUUID()}`;
  const attMeta = attachmentRows.map((a) => ({
    filename: a.filename,
    contentType: a.content_type,
    size: a.size,
  }));

  db.prepare(`
    INSERT INTO messages (
      id, thread_id, account_id, message_id_header, in_reply_to,
      from_name, from_email, to_json, cc_json, bcc_json, subject, body_text, body_html,
      sent_at, is_from_me, attachments_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    msgId,
    threadId,
    account.id,
    messageIdHeader,
    params.inReplyTo || null,
    account.name,
    account.email,
    JSON.stringify(normalizedTo),
    JSON.stringify(normalizedCc),
    JSON.stringify(normalizedBcc),
    params.subject,
    params.bodyText,
    params.bodyHtml || null,
    now,
    JSON.stringify(attMeta)
  );

  // Bind uploaded attachments to this sent message & thread
  for (const att of attachmentRows) {
    db.prepare('UPDATE attachments SET message_id = ?, thread_id = ? WHERE id = ?').run(msgId, threadId, att.id);
  }

  indexMessageFts({
    id: msgId,
    thread_id: threadId,
    account_id: account.id,
    subject: params.subject,
    from_name: account.name,
    from_email: account.email,
    body_text: params.bodyText,
  });

  db.prepare("DELETE FROM briefings WHERE account_id IN (?, 'all')").run(account.id);

  return { threadId, messageId: msgId };
}

export async function respondToCalendarInvite(params: {
  threadId: string;
  messageId: string;
  status: 'accepted' | 'tentative' | 'declined';
}): Promise<ParsedCalendarInvite> {
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(params.messageId) as unknown as
    | MessageRow
    | undefined;
  if (!msg) throw new Error('Message not found');
  const invite = safeJsonParse<ParsedCalendarInvite | null>(msg.calendar_invite_json, null);
  if (!invite) throw new Error('No calendar invitation found on this message');

  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(msg.account_id) as unknown as
    | AccountRow
    | undefined;
  if (!account) throw new Error('Account not found');

  const updated: ParsedCalendarInvite = { ...invite, rsvpStatus: params.status };
  db.prepare('UPDATE messages SET calendar_invite_json = ? WHERE id = ?').run(JSON.stringify(updated), msg.id);

  // Send standard RSVP reply to organizer if organizer email is available
  const recipientEmail = invite.organizerEmail || msg.from_email;
  if (recipientEmail && recipientEmail.toLowerCase() !== account.email.toLowerCase()) {
    const icsReply = buildIcsRsvpReply({
      invite: updated,
      attendeeEmail: account.email,
      attendeeName: account.name,
      status: params.status,
    });
    const att = saveAttachmentBuffer({
      accountId: account.id,
      filename: 'invite.ics',
      contentType: 'text/calendar; method=REPLY',
      content: Buffer.from(icsReply, 'utf8'),
    });
    const statusLabel =
      params.status === 'accepted' ? 'Accepted' : params.status === 'tentative' ? 'Tentative' : 'Declined';
    try {
      await sendEmailMessage({
        accountId: account.id,
        to: [{ name: invite.organizerName, email: recipientEmail }],
        subject: `${statusLabel}: ${invite.summary}`,
        bodyText: `${account.name} has ${params.status} your invitation to "${invite.summary}".`,
        threadId: params.threadId,
        inReplyTo: msg.message_id_header,
        attachmentIds: [att.id],
      });
    } catch (err) {
      console.warn('[Calendar RSVP send warning]', err instanceof Error ? err.message : err);
    }
  }

  return updated;
}

type ThreadFlagAction = { read?: boolean; starred?: boolean; archived?: boolean; trashed?: boolean; spam?: boolean };

export const outlookBulkActions: ReadonlyMap<string, ThreadFlagAction> = new Map([
  ['archive', { archived: true, read: true }], ['unarchive', { archived: false }],
  ['trash', { trashed: true, read: true }], ['restore', { trashed: false, spam: false, archived: false }],
  ['spam', { spam: true, read: true }], ['notSpam', { spam: false }],
  ['markRead', { read: true }], ['markUnread', { read: false }],
  ['star', { starred: true }], ['unstar', { starred: false }],
]);

const pendingOutlookActions = new Map<string, { action: ThreadFlagAction; result: Promise<void> }>();

// Wait for the original move before sending Undo, even if the first request is still in flight.
export async function syncOutlookThreadAction(threadId: string, action: ThreadFlagAction): Promise<boolean> {
  const account = db.prepare(`
    SELECT a.id FROM accounts a JOIN threads t ON t.account_id = a.id
    WHERE t.id = ? AND a.provider = 'outlook' AND a.auth_type = 'oauth2' AND a.two_way_sync = 1
  `).get(threadId);
  if (!account) return false;
  const previous = pendingOutlookActions.get(threadId);
  // Undo depends on a successful move. Independent actions can still run after a failure.
  const undo = (previous?.action.trashed && action.trashed === false) ||
    (previous?.action.archived && action.archived === false) ||
    (previous?.action.spam && action.spam === false);
  const ready = previous?.result ?? Promise.resolve();
  const result = (undo ? ready : ready.catch(() => {})).then(() =>
    syncThreadFlagToServerIfEnabled(String(account.id), threadId, action)
  );
  const pending = { action, result };
  pendingOutlookActions.set(threadId, pending);
  try {
    await result;
    return true;
  } finally {
    if (pendingOutlookActions.get(threadId) === pending) pendingOutlookActions.delete(threadId);
  }
}

export async function syncThreadFlagToServerIfEnabled(
  accountId: string,
  threadId: string,
  action: ThreadFlagAction
): Promise<void> {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as unknown as AccountRow | undefined;
  if (!account || !account.two_way_sync) {
    return;
  }

  try {
    const auth = await resolveAccountAuth(account);

    if (account.auth_type === 'oauth2' && account.provider === 'gmail' && auth.accessToken) {
      const prefix = `gmail-${account.id}-`;
      if (!threadId.startsWith(prefix)) return;
      const gmailThreadId = threadId.slice(prefix.length);
      if (action.trashed === true) {
        await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(gmailThreadId)}/trash`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${auth.accessToken}` },
        });
        return;
      }
      const addLabelIds: string[] = [];
      const removeLabelIds: string[] = [];
      if (action.read === true) removeLabelIds.push('UNREAD');
      if (action.read === false) addLabelIds.push('UNREAD');
      if (action.starred === true) addLabelIds.push('STARRED');
      if (action.starred === false) removeLabelIds.push('STARRED');
      if (action.archived === true) removeLabelIds.push('INBOX');
      if (action.archived === false) addLabelIds.push('INBOX');
      if (addLabelIds.length === 0 && removeLabelIds.length === 0) return;

      await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(gmailThreadId)}/modify`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ addLabelIds, removeLabelIds }),
      });
      return;
    }

    if (account.auth_type === 'tiiny_cloud' && account.provider === 'outlook') {
      const msgs = db.prepare('SELECT id FROM messages WHERE thread_id = ?').all(threadId) as unknown as Array<{
        id: string;
      }>;
      for (const m of msgs) {
        if (!m.id.startsWith('mscloud-msg-')) continue;
        const cloudMsgId = m.id.slice('mscloud-msg-'.length);
        if (action.read !== undefined || action.starred !== undefined) {
          await markOutlookCloudMessage(
            cloudMsgId,
            {
              ...(action.read !== undefined ? { read: action.read } : {}),
              ...(action.starred !== undefined ? { flagged: action.starred } : {}),
            },
            auth.cloudUserId
          );
        }
        if (action.trashed === true) {
          await trashOutlookCloudMessage(cloudMsgId, auth.cloudUserId);
        } else if (action.archived === true) {
          await archiveOutlookCloudMessage(cloudMsgId, auth.cloudUserId);
        }
      }
      return;
    }

    if (account.auth_type === 'oauth2' && account.provider === 'outlook' && auth.accessToken) {
      const messages = db.prepare(`
        SELECT DISTINCT COALESCE(outlook_immutable_id, substr(id, 8)) AS graphId
        FROM messages WHERE account_id = ? AND thread_id = ? AND id LIKE 'ms-msg-%'
      `).all(accountId, threadId) as Array<{ graphId: string }>;
      let destination: OutlookExcludedFolder | 'inbox' | undefined;
      if (action.trashed) destination = 'deleteditems';
      else if (action.archived) destination = 'archive';
      else if (action.spam) destination = 'junkemail';
      else if (action.trashed === false || action.archived === false || action.spam === false) {
        // A stale Undo must not pull mail out of a custom folder after a failed move.
        const thread = db.prepare('SELECT is_trashed, is_archived, is_spam FROM threads WHERE id = ?').get(threadId);
        if ((action.trashed === false && thread?.is_trashed) ||
            (action.archived === false && thread?.is_archived) ||
            (action.spam === false && thread?.is_spam)) destination = 'inbox';
      }

      const patch: Record<string, unknown> = {};
      if (action.read !== undefined) patch.isRead = action.read;
      if (action.starred !== undefined) patch.flag = { flagStatus: action.starred ? 'flagged' : 'notFlagged' };
      for (const { graphId } of messages) {
        const url = `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(graphId)}`;
        const send = async (method: 'PATCH' | 'POST', body: object) => {
          const response = await fetch(method === 'POST' ? url + '/move' : url, {
            method,
            headers: {
              Authorization: `Bearer ${auth.accessToken}`,
              'Content-Type': 'application/json',
              Prefer: 'IdType="ImmutableId"',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new Error(`Microsoft Graph ${method} failed (${response.status})`);
        };
        if (Object.keys(patch).length) await send('PATCH', patch);
        if (destination) await send('POST', { destinationId: destination });
      }
      if (destination && messages.length) {
        reconcileOutlookThreads(accountId, new Map([[threadId, { folder: destination === 'inbox' ? null : destination }]]));
      }
      return;
    }

    if (!account.imap_host) return;
    const msgs = db
      .prepare(`SELECT COALESCE(imap_mailbox_uid, external_uid) AS uid, imap_mailbox, imap_uid_validity FROM messages
        WHERE account_id = ? AND thread_id = ? AND COALESCE(imap_mailbox_uid, external_uid) IS NOT NULL`)
      .all(accountId, threadId) as unknown as Array<{
        uid: number;
        imap_mailbox: string | null;
        imap_uid_validity: string | null;
      }>;
    const messagesByMailbox = new Map<string, typeof msgs>();
    for (const message of msgs) {
      const mailbox = message.imap_mailbox ?? 'INBOX';
      const messages = messagesByMailbox.get(mailbox);
      if (messages) messages.push(message);
      else messagesByMailbox.set(mailbox, [message]);
    }
    if (!messagesByMailbox.size) return;

    const client = createImapClient(account.imap_host, account.imap_port, Boolean(account.imap_secure), auth);
    await client.connect();
    try {
      for (const [mailbox, messages] of messagesByMailbox) {
        try {
          const lock = await client.getMailboxLock(mailbox);
          try {
            const uidValidity = getImapUidValidity(client);
            const uids = messages
              .filter((m) => m.imap_mailbox === null || (uidValidity !== null && m.imap_uid_validity === uidValidity))
              .map((m) => m.uid);
            if (!uids.length) continue;
            if (action.read === true) await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
            if (action.read === false) await client.messageFlagsRemove(uids, ['\\Seen'], { uid: true });
            if (action.starred === true) await client.messageFlagsAdd(uids, ['\\Flagged'], { uid: true });
            if (action.starred === false) await client.messageFlagsRemove(uids, ['\\Flagged'], { uid: true });
            if (action.trashed === true) await client.messageFlagsAdd(uids, ['\\Deleted'], { uid: true });
          } finally {
            lock.release();
          }
        } catch (err) {
          console.warn(`[Two-way IMAP sync warning] ${mailbox}:`, err instanceof Error ? err.message : err);
        }
      }
    } finally {
      await client.logout().catch(() => {});
    }
  } catch (err) {
    if (account.provider === 'outlook' && account.auth_type === 'oauth2') throw err;
    console.warn('[Two-way sync warning]', err instanceof Error ? err.message : err);
  }
}

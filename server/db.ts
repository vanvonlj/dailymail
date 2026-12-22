import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import type { ParsedCalendarInvite } from './icsParser.ts';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
fs.mkdirSync(config.attachmentsDir, { recursive: true });

export const db = new DatabaseSync(config.dbPath);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    provider TEXT NOT NULL,
    auth_type TEXT NOT NULL DEFAULT 'password',
    imap_host TEXT,
    imap_port INTEGER DEFAULT 993,
    imap_secure INTEGER DEFAULT 1,
    smtp_host TEXT,
    smtp_port INTEGER DEFAULT 465,
    smtp_secure INTEGER DEFAULT 1,
    username TEXT,
    encrypted_secret TEXT,
    sync_days INTEGER DEFAULT 30,
    sync_limit INTEGER DEFAULT 50,
    two_way_sync INTEGER DEFAULT 0,
    last_synced_at TEXT,
    sync_status TEXT DEFAULT 'idle',
    sync_error TEXT,
    is_active INTEGER DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    participants_json TEXT NOT NULL DEFAULT '[]',
    snippet TEXT NOT NULL DEFAULT '',
    last_message_at TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 1,
    is_unread INTEGER NOT NULL DEFAULT 1,
    is_starred INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0,
    is_trashed INTEGER NOT NULL DEFAULT 0,
    is_spam INTEGER NOT NULL DEFAULT 0,
    unsubscribed INTEGER NOT NULL DEFAULT 0,
    is_sent_only INTEGER NOT NULL DEFAULT 0,
    snoozed_until TEXT,
    remind_if_no_reply_at TEXT,
    ai_triaged INTEGER NOT NULL DEFAULT 0,
    ai_category TEXT NOT NULL DEFAULT 'priority',
    ai_urgency TEXT NOT NULL DEFAULT 'normal',
    ai_needs_reply INTEGER NOT NULL DEFAULT 0,
    ai_summary TEXT,
    ai_brief_json TEXT DEFAULT '[]',
    ai_action_items_json TEXT DEFAULT '[]',
    ai_dates_json TEXT DEFAULT '[]',
    ai_tags_json TEXT DEFAULT '[]',
    ai_matched_rules_json TEXT DEFAULT '[]',
    ai_draft TEXT,
    ai_intent_chips_json TEXT DEFAULT '[]',
    ai_draft_updated_at TEXT,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_threads_account_date
    ON threads(account_id, last_message_at DESC);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    external_uid INTEGER,
    message_id_header TEXT,
    in_reply_to TEXT,
    from_name TEXT NOT NULL DEFAULT '',
    from_email TEXT NOT NULL,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    body_html TEXT,
    list_unsubscribe TEXT,
    calendar_invite_json TEXT,
    sent_at TEXT NOT NULL,
    is_from_me INTEGER NOT NULL DEFAULT 0,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_messages_thread_date
    ON messages(thread_id, sent_at ASC);

  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    message_id TEXT,
    thread_id TEXT,
    account_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    content_id TEXT,
    is_inline INTEGER NOT NULL DEFAULT 0,
    storage_path TEXT NOT NULL,
    ai_summary TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
  CREATE INDEX IF NOT EXISTS idx_attachments_thread ON attachments(thread_id);

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED,
    thread_id UNINDEXED,
    account_id UNINDEXED,
    subject,
    from_name,
    from_email,
    body_text
  );

  CREATE TABLE IF NOT EXISTS scheduled_sends (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    thread_id TEXT,
    in_reply_to TEXT,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    body_html TEXT,
    attachment_ids_json TEXT NOT NULL DEFAULT '[]',
    send_at TEXT NOT NULL,
    is_undo_window INTEGER NOT NULL DEFAULT 0,
    remind_if_no_reply_days INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_scheduled_status_time ON scheduled_sends(status, send_at ASC);

  CREATE TABLE IF NOT EXISTS sender_preferences (
    id TEXT PRIMARY KEY,
    email_or_domain TEXT NOT NULL UNIQUE,
    match_type TEXT NOT NULL DEFAULT 'email',
    forced_category TEXT,
    is_vip INTEGER NOT NULL DEFAULT 0,
    is_muted INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS snippets (
    id TEXT PRIMARY KEY,
    shortcut TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    instruction TEXT NOT NULL,
    action_type TEXT NOT NULL DEFAULT 'categorize',
    target_category TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    is_preset INTEGER NOT NULL DEFAULT 0,
    matched_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS profile (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT 'Me',
    role_bio TEXT NOT NULL DEFAULT '',
    writing_style TEXT NOT NULL DEFAULT 'concise',
    sign_off TEXT NOT NULL DEFAULT 'Best,',
    custom_facts TEXT NOT NULL DEFAULT '',
    learn_from_sent INTEGER NOT NULL DEFAULT 1,
    auto_draft_enabled INTEGER NOT NULL DEFAULT 0,
    auto_triage_enabled INTEGER NOT NULL DEFAULT 1,
    summary_language TEXT NOT NULL DEFAULT 'auto',
    undo_send_seconds INTEGER NOT NULL DEFAULT 8,
    auto_sync_interval_sec INTEGER NOT NULL DEFAULT 90,
    theme TEXT NOT NULL DEFAULT 'light'
  );

  CREATE TABLE IF NOT EXISTS briefings (
    account_id TEXT PRIMARY KEY,
    generated_at TEXT NOT NULL,
    data_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS oauth_apps (
    provider TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    encrypted_client_secret TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_config (
    id TEXT PRIMARY KEY,
    base_url TEXT NOT NULL,
    encrypted_api_key TEXT,
    model TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS labels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL DEFAULT '#0088FF',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS thread_labels (
    thread_id TEXT NOT NULL,
    label_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, label_id),
    FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE,
    FOREIGN KEY (label_id) REFERENCES labels(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS calendar_sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'ics',
    account_id TEXT,
    ics_url TEXT,
    is_enabled INTEGER NOT NULL DEFAULT 1,
    last_synced_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    external_id TEXT,
    summary TEXT NOT NULL,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    location TEXT,
    meeting_url TEXT,
    is_all_day INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'confirmed',
    FOREIGN KEY (source_id) REFERENCES calendar_sources(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_cal_events_time ON calendar_events(start_at ASC, end_at ASC);

  CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    merchant TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Other',
    amount REAL NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    expense_date TEXT NOT NULL,
    invoice_number TEXT,
    attachment_id TEXT,
    filename TEXT,
    subject TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'detected',
    created_at TEXT NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
    FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_expenses_account_date ON expenses(account_id, expense_date DESC);

  CREATE TABLE IF NOT EXISTS commitments (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    direction TEXT NOT NULL,
    counterparty_name TEXT NOT NULL DEFAULT '',
    counterparty_email TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL,
    quote TEXT NOT NULL DEFAULT '',
    due_date TEXT,
    due_label TEXT,
    promised_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    snoozed_until TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
    FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_commitments_account_status ON commitments(account_id, status, direction);
  CREATE INDEX IF NOT EXISTS idx_commitments_thread ON commitments(thread_id);

  CREATE TABLE IF NOT EXISTS notification_channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    encrypted_config TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    schedule_morning_enabled INTEGER NOT NULL DEFAULT 1,
    schedule_morning_time TEXT NOT NULL DEFAULT '08:30',
    schedule_evening_enabled INTEGER NOT NULL DEFAULT 0,
    schedule_evening_time TEXT NOT NULL DEFAULT '18:00',
    schedule_weekdays_only INTEGER NOT NULL DEFAULT 1,
    schedule_monthly_expense_enabled INTEGER NOT NULL DEFAULT 1,
    alert_vip_urgent INTEGER NOT NULL DEFAULT 1,
    alert_2fa_codes INTEGER NOT NULL DEFAULT 1,
    alert_red_flags INTEGER NOT NULL DEFAULT 1,
    include_commitments INTEGER NOT NULL DEFAULT 1,
    include_calendar INTEGER NOT NULL DEFAULT 1,
    include_expenses INTEGER NOT NULL DEFAULT 1,
    app_url TEXT,
    last_morning_sent_date TEXT,
    last_evening_sent_date TEXT,
    last_monthly_sent_month TEXT,
    last_sent_at TEXT,
    last_status TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notification_logs (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    dedupe_key TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (channel_id) REFERENCES notification_channels(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_notif_logs_channel_time ON notification_logs(channel_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_notif_logs_dedupe ON notification_logs(channel_id, dedupe_key);

  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL DEFAULT 'fact',
    scope_key TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    evidence_quote TEXT,
    source_thread_id TEXT,
    source TEXT NOT NULL DEFAULT 'auto',
    status TEXT NOT NULL DEFAULT 'active',
    fingerprint TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_memories_status_scope ON memories(status, category, scope_key);
  CREATE INDEX IF NOT EXISTS idx_memories_fp ON memories(fingerprint);
`);

// Safe idempotent column migrations for pre-existing local databases
function ensureColumn(table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

ensureColumn('threads', 'is_trashed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('threads', 'is_spam', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('accounts', 'outlook_folder_sync_at', 'TEXT');
ensureColumn('messages', 'outlook_immutable_id', 'TEXT');
// Records which flag Outlook sync set so a server-side restore preserves local actions.
ensureColumn('threads', 'outlook_sync_applied_flag', 'TEXT');
ensureColumn('threads', 'unsubscribed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('threads', 'remind_if_no_reply_at', 'TEXT');
ensureColumn('threads', 'ai_suggested_event_json', 'TEXT');
ensureColumn('threads', 'commitments_scanned', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('threads', 'memory_scanned', 'INTEGER NOT NULL DEFAULT 0');

ensureColumn('messages', 'bcc_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('messages', 'list_unsubscribe', 'TEXT');
ensureColumn('messages', 'calendar_invite_json', 'TEXT');
// Older clients treat every external_uid as an INBOX UID when writing flags.
ensureColumn('messages', 'imap_mailbox', 'TEXT');
ensureColumn('messages', 'imap_mailbox_uid', 'INTEGER');
ensureColumn('messages', 'imap_uid_validity', 'TEXT');
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_imap_location ON messages (
  account_id, imap_mailbox, imap_uid_validity, COALESCE(imap_mailbox_uid, external_uid)
) WHERE COALESCE(imap_mailbox_uid, external_uid) IS NOT NULL`);

ensureColumn('profile', 'summary_language', "TEXT NOT NULL DEFAULT 'auto'");
ensureColumn('profile', 'undo_send_seconds', 'INTEGER NOT NULL DEFAULT 8');
ensureColumn('profile', 'auto_sync_interval_sec', 'INTEGER NOT NULL DEFAULT 90');
ensureColumn('profile', 'desktop_notifications_enabled', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('profile', 'internal_domains', "TEXT NOT NULL DEFAULT ''");
ensureColumn('profile', 'auto_analyze_attachments', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('profile', 'auto_collect_expenses', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('profile', 'auto_memory_enabled', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('expenses', 'notes', 'TEXT');
ensureColumn('expenses', 'ai_verified', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('expenses', 'net_amount', 'REAL');
ensureColumn('expenses', 'tax_amount', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expenses', 'tax_rate', 'TEXT');
ensureColumn('attachments', 'red_flags_json', 'TEXT');
ensureColumn('rules', 'notify_channel_id', 'TEXT');

export interface AccountRow {
  id: string;
  name: string;
  email: string;
  provider: string;
  auth_type: string;
  imap_host: string | null;
  imap_port: number;
  imap_secure: number;
  smtp_host: string | null;
  smtp_port: number;
  smtp_secure: number;
  username: string | null;
  encrypted_secret: string | null;
  sync_days: number;
  sync_limit: number;
  two_way_sync: number;
  outlook_folder_sync_at?: string | null;
  last_synced_at: string | null;
  sync_status: string;
  sync_error: string | null;
  is_active: number;
  created_at: string;
}

export interface ThreadRow {
  id: string;
  account_id: string;
  subject: string;
  participants_json: string;
  snippet: string;
  last_message_at: string;
  message_count: number;
  is_unread: number;
  is_starred: number;
  is_archived: number;
  is_trashed: number;
  is_spam: number;
  unsubscribed: number;
  is_sent_only: number;
  snoozed_until: string | null;
  remind_if_no_reply_at: string | null;
  ai_triaged: number;
  ai_category: string;
  ai_urgency: string;
  ai_needs_reply: number;
  ai_summary: string | null;
  ai_brief_json: string;
  ai_action_items_json: string;
  ai_dates_json: string;
  ai_tags_json: string;
  ai_matched_rules_json: string;
  ai_draft: string | null;
  ai_intent_chips_json: string;
  ai_draft_updated_at: string | null;
  ai_suggested_event_json: string | null;
}

export interface SuggestedEventSlot {
  startIso: string;
  endIso: string;
  dayLabel: string;
  timeRange: string;
}

export interface SuggestedEvent {
  title: string;
  durationMin: number;
  location?: string | null;
  preferredTimeHint?: string | null;
  attendees: Array<{ name?: string; email: string }>;
  proposedSlots: SuggestedEventSlot[];
  createdEventId?: string | null;
  createdProvider?: 'google' | 'outlook' | 'local' | null;
  createdStartIso?: string | null;
  createdAt?: string | null;
}

export interface MessageRow {
  id: string;
  thread_id: string;
  account_id: string;
  external_uid: number | null;
  message_id_header: string | null;
  in_reply_to: string | null;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string;
  body_text: string;
  body_html: string | null;
  list_unsubscribe: string | null;
  calendar_invite_json: string | null;
  sent_at: string;
  is_from_me: number;
  attachments_json: string;
}

export interface AttachmentRow {
  id: string;
  message_id: string | null;
  thread_id: string | null;
  account_id: string;
  filename: string;
  content_type: string;
  size: number;
  content_id: string | null;
  is_inline: number;
  storage_path: string;
  ai_summary: string | null;
  created_at: string;
}

export interface ScheduledSendRow {
  id: string;
  account_id: string;
  thread_id: string | null;
  in_reply_to: string | null;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string;
  body_text: string;
  body_html: string | null;
  attachment_ids_json: string;
  send_at: string;
  is_undo_window: number;
  remind_if_no_reply_days: number | null;
  status: string;
  error: string | null;
  created_at: string;
}

export interface SenderPreferenceRow {
  id: string;
  email_or_domain: string;
  match_type: string;
  forced_category: string | null;
  is_vip: number;
  is_muted: number;
  updated_at: string;
}

export interface SnippetRow {
  id: string;
  shortcut: string;
  title: string;
  content: string;
  created_at: string;
}

export interface RuleRow {
  id: string;
  name: string;
  instruction: string;
  action_type: string;
  target_category: string | null;
  notify_channel_id?: string | null;
  enabled: number;
  is_preset: number;
  matched_count: number;
  created_at: string;
}

export interface ProfileRow {
  id: string;
  display_name: string;
  role_bio: string;
  writing_style: string;
  sign_off: string;
  custom_facts: string;
  learn_from_sent: number;
  auto_draft_enabled: number;
  auto_triage_enabled: number;
  summary_language: string;
  undo_send_seconds: number;
  auto_sync_interval_sec: number;
  desktop_notifications_enabled: number;
  internal_domains: string;
  auto_analyze_attachments: number;
  auto_collect_expenses: number;
  auto_memory_enabled: number;
  theme: string;
}

export interface MemoryRow {
  id: string;
  category: string;
  scope_key: string;
  content: string;
  evidence_quote: string | null;
  source_thread_id: string | null;
  source: string;
  status: string;
  fingerprint: string;
  created_at: string;
  updated_at: string;
}

export interface LabelRow {
  id: string;
  name: string;
  color: string;
  created_at: string;
}

export interface CalendarSourceRow {
  id: string;
  name: string;
  provider: string;
  account_id: string | null;
  ics_url: string | null;
  is_enabled: number;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
}

export interface CalendarEventRow {
  id: string;
  source_id: string;
  external_id: string | null;
  summary: string;
  start_at: string;
  end_at: string;
  location: string | null;
  meeting_url: string | null;
  is_all_day: number;
  status: string;
}

export interface ExpenseRow {
  id: string;
  account_id: string;
  thread_id: string;
  message_id: string;
  merchant: string;
  category: string;
  amount: number;
  currency: string;
  expense_date: string;
  invoice_number: string | null;
  attachment_id: string | null;
  filename: string | null;
  subject: string;
  notes: string | null;
  ai_verified: number;
  net_amount?: number | null;
  tax_amount?: number | null;
  tax_rate?: string | null;
  status: string;
  created_at: string;
}

export function ensureDefaults(): void {
  const existingProfile = db.prepare('SELECT id FROM profile WHERE id = ?').get('default');
  if (!existingProfile) {
    db.prepare(`
      INSERT INTO profile (
        id, display_name, role_bio, writing_style, sign_off, custom_facts,
        learn_from_sent, auto_draft_enabled, auto_triage_enabled,
        summary_language, undo_send_seconds, auto_sync_interval_sec, theme
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 1, 'auto', 8, 90, 'light')
    `).run('default', 'Me', '', 'concise', 'Best,', '');
  }

  // Clean up any legacy sample sandbox accounts
  const sampleAccounts = db.prepare("SELECT id FROM accounts WHERE provider = 'sample'").all() as Array<{ id: string }>;
  for (const s of sampleAccounts) {
    db.prepare('DELETE FROM messages_fts WHERE account_id = ?').run(s.id);
    db.prepare('DELETE FROM briefings WHERE account_id = ?').run(s.id);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(s.id);
  }

  // Clean up legacy sample persona ("Alex Rivera")
  const prof = db.prepare('SELECT display_name, role_bio FROM profile WHERE id = ?').get('default') as
    | { display_name: string; role_bio: string }
    | undefined;
  if (prof && (prof.display_name === 'Alex Rivera' || prof.role_bio.includes('San Francisco'))) {
    const firstAcc = db
      .prepare('SELECT name FROM accounts ORDER BY created_at ASC LIMIT 1')
      .get() as { name: string } | undefined;
    const rawName = firstAcc?.name?.trim() || 'Me';
    const niceName = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : 'Me';
    const firstName = niceName.split(' ')[0];
    db.prepare(`
      UPDATE profile
      SET display_name = ?, role_bio = '', sign_off = ?, custom_facts = ''
      WHERE id = 'default'
    `).run(niceName, niceName === 'Me' ? 'Best,' : `Best,\n${firstName}`);
    db.prepare('DELETE FROM briefings').run();
  }

  const ruleCount = (db.prepare('SELECT COUNT(*) as c FROM rules').get() as { c: number }).c;
  if (ruleCount === 0) {
    const now = new Date().toISOString();
    const presets = [
      {
        id: 'rule-promo-archive',
        name: 'Quiet promotional noise',
        instruction: 'Move promotional sales, marketing blasts, and discount offers to Digests and mark them low priority.',
        action_type: 'categorize',
        target_category: 'digest',
        enabled: 1,
        is_preset: 1,
      },
      {
        id: 'rule-receipts-bills',
        name: 'Track receipts & bills',
        instruction: 'Identify invoices, receipts, utility bills, and travel bookings; extract amounts and due dates clearly.',
        action_type: 'extract',
        target_category: 'digest',
        enabled: 1,
        is_preset: 1,
      },
      {
        id: 'rule-deadlines-star',
        name: 'Surface urgent deadlines',
        instruction: 'Highlight and star personal or client emails with explicit deadlines within the next 7 days.',
        action_type: 'star',
        target_category: 'priority',
        enabled: 1,
        is_preset: 1,
      },
    ];
    const stmt = db.prepare(`
      INSERT INTO rules (id, name, instruction, action_type, target_category, enabled, is_preset, matched_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);
    for (const r of presets) {
      stmt.run(r.id, r.name, r.instruction, r.action_type, r.target_category, r.enabled, r.is_preset, now);
    }
  }

  const snippetCount = (db.prepare('SELECT COUNT(*) as c FROM snippets').get() as { c: number }).c;
  if (snippetCount === 0) {
    const now = new Date().toISOString();
    const defaultSnippets = [
      {
        id: 'snip-cal',
        shortcut: 'cal',
        title: 'Share availability',
        content: 'Happy to chat — feel free to grab a slot that works for you, or let me know two times that fit your schedule.',
      },
      {
        id: 'snip-thanks',
        shortcut: 'thanks',
        title: 'Quick acknowledgment',
        content: 'Thanks for sending this over! I’ll review it and follow up shortly.',
      },
      {
        id: 'snip-followup',
        shortcut: 'ping',
        title: 'Polite follow-up',
        content: 'Just bumping this to the top of your inbox in case it got buried — let me know when you have a chance to take a look.',
      },
    ];
    const stmt = db.prepare('INSERT INTO snippets (id, shortcut, title, content, created_at) VALUES (?, ?, ?, ?, ?)');
    for (const s of defaultSnippets) {
      stmt.run(s.id, s.shortcut, s.title, s.content, now);
    }
  }
}

export function indexMessageFts(msg: {
  id: string;
  thread_id: string;
  account_id: string;
  subject: string;
  from_name: string;
  from_email: string;
  body_text: string;
}): void {
  db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(msg.id);
  db.prepare(`
    INSERT INTO messages_fts (message_id, thread_id, account_id, subject, from_name, from_email, body_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(msg.id, msg.thread_id, msg.account_id, msg.subject, msg.from_name, msg.from_email, msg.body_text);
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function serializeAccount(row: AccountRow) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    provider: row.provider,
    authType: row.auth_type,
    imapHost: row.imap_host,
    imapPort: row.imap_port,
    imapSecure: Boolean(row.imap_secure),
    smtpHost: row.smtp_host,
    smtpPort: row.smtp_port,
    smtpSecure: Boolean(row.smtp_secure),
    username: row.username,
    syncDays: row.sync_days,
    syncLimit: row.sync_limit,
    twoWaySync: Boolean(row.two_way_sync),
    lastSyncedAt: row.last_synced_at,
    syncStatus: row.sync_status,
    syncError: row.sync_error,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
  };
}

export function extractOtpCode(subject: string, snippetOrBody: string): string | null {
  const combined = `${subject}\n${snippetOrBody}`;
  const hasOtpContext =
    /\b(verification|verify|security|passcode|one[- ]?time|otp|2fa|two[- ]?factor|login|sign[- ]?in|sudo|auth(?:entication)?|confirm(?:ation)?)\b|验证码|动态码|校验码|登录码|安全码/i.test(
      combined
    );
  if (!hasOtpContext) return null;

  // Prefer explicit labeled patterns first
  const explicitPatterns = [
    /(?:verification|security|confirmation|login|sign[- ]?in|auth(?:entication)?|one[- ]?time)\s+code(?:\s+is)?[\s:：#*-]*([0-9]{4,8})\b/i,
    /(?:passcode|otp|pin|code)(?:\s+is)?[\s:：#*-]+([0-9]{4,8})\b/i,
    /(?:验证码|动态码|校验码|登录码|安全码)(?:为|是)?[\s:：#【\[]*([0-9]{4,8})/,
    /\b([0-9]{6})\b/,
    /\b([0-9]{4,8})\b/,
  ];

  for (const re of explicitPatterns) {
    const m = combined.match(re);
    if (m && m[1]) {
      const candidate = m[1];
      // Reject common 4-digit years like 2024..2035 unless 6+ digits
      if (candidate.length === 4 && Number(candidate) >= 1990 && Number(candidate) <= 2039) continue;
      return candidate;
    }
  }
  return null;
}

export function serializeThread(row: ThreadRow) {
  const attCountRow = db
    .prepare('SELECT COUNT(*) as c FROM attachments WHERE thread_id = ? AND is_inline = 0')
    .get(row.id) as { c: number } | undefined;
  const legacyAttCheck = db
    .prepare("SELECT COUNT(*) as c FROM messages WHERE thread_id = ? AND attachments_json != '[]' AND attachments_json != ''")
    .get(row.id) as { c: number } | undefined;
  const inviteCheck = db
    .prepare('SELECT COUNT(*) as c FROM messages WHERE thread_id = ? AND calendar_invite_json IS NOT NULL')
    .get(row.id) as { c: number } | undefined;
  const labelRows = db
    .prepare(
      `SELECT l.id, l.name, l.color, l.created_at
       FROM labels l
       JOIN thread_labels tl ON tl.label_id = l.id
       WHERE tl.thread_id = ?
       ORDER BY l.name ASC`
    )
    .all(row.id) as unknown as LabelRow[];

  const participants = safeJsonParse<Array<{ name: string; email: string }>>(row.participants_json, []);
  const senderEmails = participants.map((p) => p.email.toLowerCase()).filter(Boolean);
  let isVipSender = false;
  if (senderEmails.length > 0) {
    const vipRows = db
      .prepare('SELECT email_or_domain, match_type FROM sender_preferences WHERE is_vip = 1')
      .all() as Array<{ email_or_domain: string; match_type: string }>;
    for (const v of vipRows) {
      const key = v.email_or_domain.toLowerCase();
      if (
        senderEmails.some((e) =>
          v.match_type === 'domain' ? e.endsWith(`@${key}`) || e === key : e === key
        )
      ) {
        isVipSender = true;
        break;
      }
    }
  }

  const otpCode = extractOtpCode(row.subject, row.snippet);

  return {
    id: row.id,
    accountId: row.account_id,
    subject: row.subject,
    participants,
    snippet: row.snippet,
    lastMessageAt: row.last_message_at,
    messageCount: row.message_count,
    isUnread: Boolean(row.is_unread),
    isStarred: Boolean(row.is_starred),
    isArchived: Boolean(row.is_archived),
    isTrashed: Boolean(row.is_trashed),
    isSpam: Boolean(row.is_spam),
    unsubscribed: Boolean(row.unsubscribed),
    isSentOnly: Boolean(row.is_sent_only),
    snoozedUntil: row.snoozed_until,
    remindIfNoReplyAt: row.remind_if_no_reply_at,
    hasAttachments: Boolean((attCountRow?.c || 0) > 0 || (legacyAttCheck?.c || 0) > 0),
    hasCalendarInvite: Boolean((inviteCheck?.c || 0) > 0),
    otpCode,
    isVipSender,
    labels: labelRows.map((l) => ({ id: l.id, name: l.name, color: l.color })),
    aiTriaged: Boolean(row.ai_triaged),
    aiCategory: row.ai_category as 'priority' | 'waiting' | 'fyi' | 'digest',
    aiUrgency: row.ai_urgency as 'high' | 'normal' | 'low',
    aiNeedsReply: Boolean(row.ai_needs_reply),
    aiSummary: row.ai_summary,
    aiBrief: safeJsonParse<string[]>(row.ai_brief_json, []),
    aiActionItems: safeJsonParse<Array<{ id: string; text: string; dueDate?: string; done: boolean }>>(
      row.ai_action_items_json,
      []
    ),
    aiDates: safeJsonParse<Array<{ label: string; date: string; type?: string }>>(row.ai_dates_json, []),
    aiTags: safeJsonParse<string[]>(row.ai_tags_json, []),
    aiMatchedRules: safeJsonParse<Array<{ ruleId: string; ruleName: string; action: string }>>(
      row.ai_matched_rules_json,
      []
    ),
    aiDraft: row.ai_draft,
    aiIntentChips: safeJsonParse<string[]>(row.ai_intent_chips_json, []),
    aiDraftUpdatedAt: row.ai_draft_updated_at,
    aiSuggestedEvent: safeJsonParse<SuggestedEvent | null>(row.ai_suggested_event_json, null),
  };
}

export function serializeAttachment(row: AttachmentRow & { red_flags_json?: string | null }) {
  return {
    id: row.id,
    messageId: row.message_id,
    threadId: row.thread_id,
    filename: row.filename,
    contentType: row.content_type,
    size: row.size,
    contentId: row.content_id,
    isInline: Boolean(row.is_inline),
    aiSummary: row.ai_summary,
    redFlags: row.red_flags_json ? safeJsonParse(row.red_flags_json, null) : null,
    downloadUrl: `/api/attachments/${row.id}/content`,
  };
}

export function serializeMessage(row: MessageRow) {
  const storedAttachments = db
    .prepare('SELECT * FROM attachments WHERE message_id = ? AND is_inline = 0 ORDER BY created_at ASC')
    .all(row.id) as unknown as AttachmentRow[];

  const attachments =
    storedAttachments.length > 0
      ? storedAttachments.map(serializeAttachment)
      : safeJsonParse<Array<{ filename: string; contentType: string; size: number }>>(row.attachments_json, []).map(
          (a, i) => ({
            id: `meta-${row.id}-${i}`,
            messageId: row.id,
            threadId: row.thread_id,
            filename: a.filename,
            contentType: a.contentType,
            size: a.size,
            contentId: null,
            isInline: false,
            aiSummary: null,
            downloadUrl: null as string | null,
          })
        );

  return {
    id: row.id,
    threadId: row.thread_id,
    accountId: row.account_id,
    externalUid: row.external_uid,
    messageIdHeader: row.message_id_header,
    inReplyTo: row.in_reply_to,
    fromName: row.from_name,
    fromEmail: row.from_email,
    to: safeJsonParse<Array<{ name: string; email: string }>>(row.to_json, []),
    cc: safeJsonParse<Array<{ name: string; email: string }>>(row.cc_json, []),
    bcc: safeJsonParse<Array<{ name: string; email: string }>>(row.bcc_json, []),
    subject: row.subject,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    listUnsubscribe: row.list_unsubscribe,
    calendarInvite: safeJsonParse<ParsedCalendarInvite | null>(row.calendar_invite_json, null),
    sentAt: row.sent_at,
    isFromMe: Boolean(row.is_from_me),
    attachments,
  };
}

export function serializeScheduledSend(row: ScheduledSendRow) {
  return {
    id: row.id,
    accountId: row.account_id,
    threadId: row.thread_id,
    inReplyTo: row.in_reply_to,
    to: safeJsonParse<Array<{ name?: string; email: string }>>(row.to_json, []),
    cc: safeJsonParse<Array<{ name?: string; email: string }>>(row.cc_json, []),
    bcc: safeJsonParse<Array<{ name?: string; email: string }>>(row.bcc_json, []),
    subject: row.subject,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    attachmentIds: safeJsonParse<string[]>(row.attachment_ids_json, []),
    sendAt: row.send_at,
    isUndoWindow: Boolean(row.is_undo_window),
    remindIfNoReplyDays: row.remind_if_no_reply_days,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
  };
}

export function serializeSenderPreference(row: SenderPreferenceRow) {
  return {
    id: row.id,
    emailOrDomain: row.email_or_domain,
    matchType: row.match_type as 'email' | 'domain',
    forcedCategory: row.forced_category as 'priority' | 'fyi' | 'digest' | 'spam' | null,
    isVip: Boolean(row.is_vip),
    isMuted: Boolean(row.is_muted),
    updatedAt: row.updated_at,
  };
}

export function serializeSnippet(row: SnippetRow) {
  return {
    id: row.id,
    shortcut: row.shortcut,
    title: row.title,
    content: row.content,
    createdAt: row.created_at,
  };
}

export function serializeRule(row: RuleRow) {
  let notifyChannelName: string | null = null;
  let notifyProvider: string | null = null;
  if (row.notify_channel_id) {
    const ch = db
      .prepare('SELECT name, provider FROM notification_channels WHERE id = ?')
      .get(row.notify_channel_id) as { name: string; provider: string } | undefined;
    if (ch) {
      notifyChannelName = ch.name;
      notifyProvider = ch.provider;
    }
  }
  return {
    id: row.id,
    name: row.name,
    instruction: row.instruction,
    actionType: row.action_type,
    targetCategory: row.target_category,
    notifyChannelId: row.notify_channel_id || null,
    notifyChannelName,
    notifyProvider,
    enabled: Boolean(row.enabled),
    isPreset: Boolean(row.is_preset),
    matchedCount: row.matched_count,
    createdAt: row.created_at,
  };
}

export function serializeLabel(row: LabelRow, count = 0) {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    count,
    createdAt: row.created_at,
  };
}

export function serializeCalendarSource(row: CalendarSourceRow) {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider as 'google' | 'outlook' | 'ics' | 'local',
    accountId: row.account_id,
    icsUrl: row.ics_url,
    isEnabled: Boolean(row.is_enabled),
    lastSyncedAt: row.last_synced_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

export function serializeCalendarEvent(row: CalendarEventRow) {
  return {
    id: row.id,
    sourceId: row.source_id,
    externalId: row.external_id,
    summary: row.summary,
    startAt: row.start_at,
    endAt: row.end_at,
    location: row.location,
    meetingUrl: row.meeting_url,
    isAllDay: Boolean(row.is_all_day),
    status: row.status,
  };
}

export interface CommitmentRow {
  id: string;
  account_id: string;
  thread_id: string;
  direction: 'made_by_me' | 'waiting_on_them';
  counterparty_name: string;
  counterparty_email: string;
  summary: string;
  quote: string;
  due_date: string | null;
  due_label: string | null;
  promised_at: string;
  status: 'open' | 'done' | 'dismissed';
  snoozed_until: string | null;
  created_at: string;
  updated_at: string;
}

export function serializeCommitment(row: CommitmentRow, threadSubject = '') {
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let isOverdue = false;
  let daysOverdue = 0;
  let isDueToday = false;

  if (row.due_date && /^\d{4}-\d{2}-\d{2}$/.test(row.due_date)) {
    const [y, m, d] = row.due_date.split('-').map(Number);
    const dueMidnight = new Date(y, m - 1, d).getTime();
    const diffDays = Math.floor((todayMidnight - dueMidnight) / (24 * 3600 * 1000));
    if (diffDays > 0) {
      isOverdue = true;
      daysOverdue = diffDays;
    } else if (diffDays === 0) {
      isDueToday = true;
    }
  }

  const promisedMs = Date.parse(row.promised_at) || now.getTime();
  const waitingDays = Math.max(0, Math.floor((now.getTime() - promisedMs) / (24 * 3600 * 1000)));
  // If no explicit due_date on waiting_on_them and waiting >= 3 days, treat as overdue follow-up
  if (!row.due_date && row.direction === 'waiting_on_them' && waitingDays >= 3) {
    isOverdue = true;
    daysOverdue = waitingDays - 2;
  }

  return {
    id: row.id,
    accountId: row.account_id,
    threadId: row.thread_id,
    threadSubject,
    direction: row.direction,
    counterpartyName: row.counterparty_name,
    counterpartyEmail: row.counterparty_email,
    summary: row.summary,
    quote: row.quote,
    dueDate: row.due_date,
    dueLabel: row.due_label,
    promisedAt: row.promised_at,
    status: row.status,
    snoozedUntil: row.snoozed_until,
    isOverdue,
    isDueToday,
    daysOverdue,
    waitingDays,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function serializeExpense(row: ExpenseRow) {
  return {
    id: row.id,
    accountId: row.account_id,
    threadId: row.thread_id,
    messageId: row.message_id,
    merchant: row.merchant,
    category: row.category,
    amount: row.amount,
    currency: row.currency,
    expenseDate: row.expense_date,
    invoiceNumber: row.invoice_number,
    attachmentId: row.attachment_id,
    filename: row.filename,
    downloadUrl: row.attachment_id ? `/api/attachments/${row.attachment_id}/content` : null,
    subject: row.subject,
    notes: row.notes || null,
    aiVerified: Boolean(row.ai_verified),
    netAmount:
      typeof row.net_amount === 'number' && Number.isFinite(row.net_amount)
        ? row.net_amount
        : Math.max(0, Math.round((row.amount - Number(row.tax_amount || 0)) * 100) / 100),
    taxAmount: Math.round(Number(row.tax_amount || 0) * 100) / 100,
    taxRate: row.tax_rate || null,
    status: row.status,
    createdAt: row.created_at,
  };
}

export interface NotificationChannelRow {
  id: string;
  name: string;
  provider: 'slack' | 'teams' | 'telegram' | 'feishu';
  encrypted_config: string;
  enabled: number;
  schedule_morning_enabled: number;
  schedule_morning_time: string;
  schedule_evening_enabled: number;
  schedule_evening_time: string;
  schedule_weekdays_only: number;
  schedule_monthly_expense_enabled: number;
  alert_vip_urgent: number;
  alert_2fa_codes: number;
  alert_red_flags: number;
  include_commitments: number;
  include_calendar: number;
  include_expenses: number;
  app_url: string | null;
  last_morning_sent_date: string | null;
  last_evening_sent_date: string | null;
  last_monthly_sent_month: string | null;
  last_sent_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface NotificationLogRow {
  id: string;
  channel_id: string;
  event_type: string;
  dedupe_key: string | null;
  title: string;
  status: string;
  error: string | null;
  created_at: string;
}

export function serializeNotificationLog(row: NotificationLogRow, channelName?: string, provider?: string) {
  return {
    id: row.id,
    channelId: row.channel_id,
    channelName: channelName || '',
    provider: provider || '',
    eventType: row.event_type,
    title: row.title,
    status: row.status as 'sent' | 'failed',
    error: row.error,
    createdAt: row.created_at,
  };
}

export function serializeProfile(row: ProfileRow) {
  return {
    displayName: row.display_name,
    roleBio: row.role_bio,
    writingStyle: row.writing_style as 'concise' | 'warm' | 'direct' | 'formal',
    signOff: row.sign_off,
    customFacts: row.custom_facts,
    learnFromSent: Boolean(row.learn_from_sent),
    autoDraftEnabled: Boolean(row.auto_draft_enabled),
    autoTriageEnabled: Boolean(row.auto_triage_enabled),
    summaryLanguage: (row.summary_language || 'auto') as 'auto' | 'en' | 'zh',
    undoSendSeconds: row.undo_send_seconds ?? 8,
    autoSyncIntervalSec: row.auto_sync_interval_sec ?? 90,
    desktopNotificationsEnabled: row.desktop_notifications_enabled !== 0,
    internalDomains: (row.internal_domains || '')
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase().replace(/^@/, ''))
      .filter(Boolean),
    autoAnalyzeAttachments: row.auto_analyze_attachments !== 0,
    autoCollectExpenses: row.auto_collect_expenses !== 0,
    autoMemoryEnabled: row.auto_memory_enabled !== 0,
    theme: row.theme as 'system' | 'light' | 'dark',
  };
}

export function serializeMemory(row: MemoryRow) {
  return {
    id: row.id,
    category: (row.category || 'fact') as 'contact' | 'preference' | 'fact',
    scopeKey: row.scope_key || '',
    content: row.content,
    evidenceQuote: row.evidence_quote || null,
    sourceThreadId: row.source_thread_id || null,
    source: (row.source || 'auto') as 'auto' | 'explicit',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

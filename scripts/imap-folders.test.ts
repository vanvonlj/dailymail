import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ImapFlow } from 'imapflow';

test('Custom IMAP sync imports routed mail and keeps UIDs scoped to its source folder', async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'dailymail-imap-'));
  process.env.DATA_DIR = dataDir;
  process.env.DB_PATH = path.join(dataDir, 'test.db');
  process.env.ATTACHMENTS_DIR = path.join(dataDir, 'attachments');
  const { db } = await import('../server/db.ts');
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const { encryptSecret } = await import('../server/crypto.ts');
  const { syncMailAccount, syncThreadFlagToServerIfEnabled } = await import('../server/mailService.ts');
  db.prepare(`
    INSERT INTO accounts (id, name, email, provider, auth_type, encrypted_secret, created_at, imap_host, imap_port, two_way_sync)
    VALUES ('custom', 'Custom', 'test@example.com', 'custom', 'password', ?, ?, 'imap.example.com', 993, 1)
  `).run(encryptSecret({ password: randomUUID() }), new Date().toISOString());

  const mailboxes = [
    { path: 'INBOX', name: 'INBOX', flags: new Set<string>(), subject: '', uidValidity: 1n },
    { path: 'Rules/Reports', name: 'Reports', flags: new Set<string>(), subject: 'Report', uidValidity: 10n },
    { path: 'Rules/Billing', name: 'Billing', flags: new Set<string>(), subject: 'Invoice', uidValidity: 20n },
    { path: 'Rules', name: 'Rules', flags: new Set(['\\Noselect']), subject: 'Container', uidValidity: 1n },
    { path: 'Junk', name: 'Junk', flags: new Set(['\\Junk']), subject: 'Spam', uidValidity: 1n },
    { path: 'Sent', name: 'Sent', flags: new Set<string>(), specialUse: '\\Sent', subject: 'Sent mail', uidValidity: 1n },
  ];
  const opened: string[] = [];
  const writes: string[] = [];
  t.mock.method(ImapFlow.prototype, 'connect', async function (this: ImapFlow) { this.usable = true; });
  t.mock.method(ImapFlow.prototype, 'logout', async function (this: ImapFlow) { this.usable = false; });
  t.mock.method(ImapFlow.prototype, 'close', function (this: ImapFlow) { this.usable = false; });
  t.mock.method(ImapFlow.prototype, 'list', async () => mailboxes);
  t.mock.method(ImapFlow.prototype, 'getMailboxLock', async function (this: ImapFlow, path: string) {
    const folder = mailboxes.find((mailbox) => mailbox.path === path);
    assert.ok(folder);
    opened.push(path);
    this.mailbox = { path, delimiter: '/', flags: folder.flags, uidValidity: folder.uidValidity, uidNext: 2, exists: folder.subject ? 1 : 0 };
    return { path, release() {} };
  });
  t.mock.method(ImapFlow.prototype, 'search', async function (this: ImapFlow) {
    return this.mailbox && this.mailbox.exists ? [1] : [];
  });
  t.mock.method(ImapFlow.prototype, 'fetch', async function* (this: ImapFlow, uids: number[]) {
    assert.deepEqual(uids, [1]);
    const folder = this.mailbox && mailboxes.find((mailbox) => this.mailbox && mailbox.path === this.mailbox.path);
    assert.ok(folder);
    yield {
      uid: 1,
      size: 100,
      flags: new Set<string>(),
      source: Buffer.from(`From: sender@example.com\r\nTo: test@example.com\r\nSubject: ${folder.subject}\r\n\r\nBody`),
    };
  });
  t.mock.method(ImapFlow.prototype, 'messageFlagsAdd', async function (this: ImapFlow, uids: number[], flags: string[]) {
    assert.deepEqual(uids, [1]);
    assert.deepEqual(flags, ['\\Seen']);
    assert.ok(this.mailbox);
    writes.push(this.mailbox.path);
    return true;
  });

  assert.equal((await syncMailAccount('custom')).syncedCount, 3);
  assert.deepEqual(opened, ['INBOX', 'Rules/Reports', 'Rules/Billing', 'Sent']);
  assert.deepEqual(db.prepare('SELECT subject FROM messages ORDER BY subject').all().map((row) => row.subject), [
    'Invoice', 'Report', 'Sent mail',
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE external_uid IS NOT NULL').get()?.count, 0);
  assert.equal((await syncMailAccount('custom')).syncedCount, 0);

  mailboxes[0].subject = 'Report';
  assert.equal((await syncMailAccount('custom')).syncedCount, 1);
  const thread = db.prepare("SELECT id FROM threads WHERE subject = 'Report'").get();
  assert.ok(thread && typeof thread.id === 'string');
  await syncThreadFlagToServerIfEnabled('custom', thread.id, { read: true });
  assert.deepEqual(writes.sort(), ['INBOX', 'Rules/Reports']);

  writes.length = 0;
  mailboxes[1].uidValidity = 11n;
  mailboxes[1].subject = 'Replacement report';
  await syncThreadFlagToServerIfEnabled('custom', thread.id, { read: true });
  assert.deepEqual(writes, ['INBOX']);
  assert.equal((await syncMailAccount('custom')).syncedCount, 1);
  assert.equal((await syncMailAccount('custom')).syncedCount, 0);
});

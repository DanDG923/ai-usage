'use strict';
require('../setup.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { expandSnapshot } = require('../../electron/backup-export.cjs');
const { UsageStore } = require('../../electron/store.cjs');
const { importLocalSessions, refreshCodex } = require('../../electron/codex-collector.cjs');
const { importClaudeTranscripts, importClaudeInbox } = require('../../electron/claude-collector.cjs');
const { createFableUsageTracker } = require('../../electron/fable-tracker.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-accounting-'));
  const previousProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = root;
  const store = new UsageStore(path.join(root, 'usage.sqlite'), path.join(root, 'Backups'));
  t.after(() => {
    store.close();
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    const resolved = path.resolve(root);
    assert.ok(resolved.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
    assert.ok(path.basename(resolved).startsWith('ai-usage-accounting-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const write = (relative, records) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${records.map(JSON.stringify).join('\n')}\n`);
    return file;
  };
  return { root, store, write };
}

const now = Date.now() - 60_000;
const timestamp = (index) => new Date(now + index * 1000).toISOString();
const tokens = (multiplier = 1) => ({ input_tokens: 100 * multiplier, cached_input_tokens: 20 * multiplier,
  cache_write_input_tokens: 0, output_tokens: 10 * multiplier, reasoning_output_tokens: 2 * multiplier,
  total_tokens: 110 * multiplier });
const context = [
  { type: 'session_meta', payload: { id: 'session-a', cwd: 'C:\\synthetic' } },
  { type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
];
const tokenRecord = (index, cumulative = 1) => ({
  type: 'event_msg', timestamp: timestamp(index), payload: {
    type: 'token_count', info: { total_token_usage: tokens(cumulative), last_token_usage: tokens() },
    rate_limits: { limit_id: 'codex', primary: {
      used_percent: index + 10, window_minutes: 300, resets_at: Math.floor((now + 3600000) / 1000),
    } },
  },
});

function seedOldEvent(store, record, overrides = {}) {
  const usage = record.payload.info.last_token_usage;
  store.recordUsageEvent({ eventKey: `codex:session-a:${record.timestamp}`, sourceId: 'codex',
    occurredAt: record.timestamp, sessionId: 'session-a', model: 'gpt-5.6-sol', project: 'C:\\synthetic',
    inputTokens: usage.input_tokens, cachedInputTokens: usage.cached_input_tokens,
    cacheWriteInputTokens: usage.cache_write_input_tokens, cacheWrite5mInputTokens: usage.cache_write_input_tokens,
    outputTokens: usage.output_tokens, reasoningOutputTokens: usage.reasoning_output_tokens,
    metadata: { source: 'codex-session-log' }, ...overrides });
}

function legacyCursor(store, file) {
  const stat = fs.statSync(file);
  store.markImportedFile(file, stat.mtimeMs, stat.size, {
    sessionId: 'session-a', model: 'gpt-5.6-sol', agentAttributionVersion: 1,
  });
}

test('ordinal migration repairs an old completed cursor only after a backup, then remains idempotent', (t) => {
  const { store, write } = fixture(t);
  const first = tokenRecord(1);
  const second = tokenRecord(1, 3);
  second.payload.info.last_token_usage = tokens(2);
  const file = write('.codex/sessions/rollout.jsonl', [...context, first, second]);
  seedOldEvent(store, second);
  const stat = fs.statSync(file);
  store.markImportedFile(file, stat.mtimeMs, stat.size, {
    sessionId: 'session-a', model: 'gpt-5.6-sol', agentAttributionVersion: 1, accountingVersion: 1,
  });
  const result = importLocalSessions(store);
  assert.ok(result.reconciliationBackup);
  const backup = store.readExport(result.reconciliationBackup.exportPath);
  assert.equal(backup.usageEvents.length, 1);
  assert.equal(backup.usageEvents[0].input_tokens, 200);
  assert.deepEqual(store.prepare('SELECT input_tokens FROM usage_events ORDER BY event_key').all().map((row) => row.input_tokens), [100, 200]);
  assert.equal(store.getImportedFile(file).state.eventKeyVersion, 1);
  assert.equal(importLocalSessions(store).events, 0);
  fs.appendFileSync(file, `${JSON.stringify(tokenRecord(2, 4))}\n`);
  assert.equal(importLocalSessions(store).events, 1);
  assert.equal(store.prepare('SELECT SUM(input_tokens) AS total FROM usage_events').get().total, 400);
});

test('ordinal migration preserves a conflicting collision group and imports unrelated records', (t) => {
  const { store, write } = fixture(t);
  const first = tokenRecord(1);
  const second = tokenRecord(1, 3);
  second.payload.info.last_token_usage = tokens(2);
  const file = write('.codex/sessions/rollout.jsonl', [...context, first, second, tokenRecord(2, 4)]);
  seedOldEvent(store, second, { inputTokens: 777, metadata: { source: 'manual' } });
  legacyCursor(store, file);
  const result = importLocalSessions(store);
  assert.equal(result.rejected, 2);
  assert.equal(result.events, 1);
  assert.equal(store.prepare('SELECT COUNT(*) AS count, SUM(input_tokens) AS tokens FROM usage_events').get().tokens, 877);
  assert.equal(result.reconciliationBackup, null);
});

test('an ordinal repair whose safety backup fails leaves the old ledger and cursor intact', (t) => {
  const { store, write } = fixture(t);
  const first = tokenRecord(1);
  const second = tokenRecord(1, 3);
  second.payload.info.last_token_usage = tokens(2);
  const file = write('.codex/sessions/rollout.jsonl', [...context, first, second]);
  seedOldEvent(store, second);
  legacyCursor(store, file);
  const before = store.getImportedFile(file);
  store.createBackup = () => { throw new Error('backup disk unavailable'); };
  assert.throws(() => importLocalSessions(store), /backup disk unavailable/);
  assert.equal(store.prepare('SELECT SUM(input_tokens) AS tokens FROM usage_events').get().tokens, 200);
  assert.deepEqual(store.getImportedFile(file), before);
});

test('Codex skips repeated cumulative snapshots across refreshes while preserving quotas and identical new requests', (t) => {
  const { store, write } = fixture(t);
  const file = write('.codex/sessions/rollout.jsonl', [...context, tokenRecord(1)]);
  assert.equal(importLocalSessions(store).events, 1);
  const cursor = store.getImportedFile(file);
  assert.equal(cursor.state.accountingVersion, 1);
  assert.ok(cursor.state.lastTokenSnapshot.fingerprint);
  fs.appendFileSync(file, `${[tokenRecord(2), tokenRecord(3, 2), tokenRecord(4, 2), tokenRecord(5, 1)]
    .map(JSON.stringify).join('\n')}\n`);
  const next = importLocalSessions(store);
  assert.equal(next.events, 2, 'increasing and reset cumulative totals remain new requests');
  assert.equal(next.duplicateEvents, 2);
  assert.equal(next.observations, 4, 'quota notifications remain useful even without new token usage');
  assert.equal(next.reconciliationBackup, null, 'clean import does not create a safety backup');
  assert.deepEqual({ ...store.prepare('SELECT COUNT(*) AS events, SUM(input_tokens + output_tokens) AS tokens FROM usage_events').get() },
    { events: 3, tokens: 330 });
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM quota_observations').get().count, 5);
  assert.equal(importLocalSessions(store).importedFiles, 0);
});

test('same-timestamp snapshots preserve their first event and legacy logs without cumulative totals keep every request', (t) => {
  const { store, write } = fixture(t);
  const legacy = [tokenRecord(2), tokenRecord(3)];
  for (const record of legacy) delete record.payload.info.total_token_usage;
  write('.codex/sessions/rollout.jsonl', [...context, tokenRecord(1), tokenRecord(1), ...legacy]);
  const result = importLocalSessions(store);
  assert.equal(result.events, 3);
  assert.equal(result.duplicateEvents, 1);
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 3);
});

test('compaction resets snapshot identity even when the first new request reports the same counters', (t) => {
  const { store, write } = fixture(t);
  write('.codex/sessions/rollout.jsonl', [...context, tokenRecord(1), { type: 'compacted' }, tokenRecord(2)]);
  assert.equal(importLocalSessions(store).events, 2);
});

test('a persisted snapshot cannot suppress usage when its retained ledger event no longer exists', (t) => {
  const { store, write } = fixture(t);
  const file = write('.codex/sessions/rollout.jsonl', [...context, tokenRecord(1)]);
  importLocalSessions(store);
  store.prepare('DELETE FROM usage_events').run();
  fs.appendFileSync(file, `${JSON.stringify(tokenRecord(2))}\n`);
  const result = importLocalSessions(store);
  assert.equal(result.events, 1);
  assert.equal(result.duplicateEvents, 0);
  assert.equal(store.prepare('SELECT event_key FROM usage_events').get().event_key, `codex:session-a:${timestamp(2)}`);
});

test('legacy source-backed duplicates are backed up and repaired once without deleting conflicting ledger rows', (t) => {
  const { store, write } = fixture(t);
  const records = Array.from({ length: 10 }, (_, index) => tokenRecord(index + 1));
  const file = write('.codex/sessions/rollout.jsonl', [...context, ...records]);
  records.forEach((record, index) => seedOldEvent(store, record,
    index === 2 ? { inputTokens: 999 }
      : index === 3 ? { metadata: { source: 'manual-import' } }
        : index === 4 ? { model: 'gpt-6-astra' }
          : index === 5 ? { sessionId: 'edited-session' }
            : index === 6 ? { project: 'C:\\corrected-project' }
              : index === 7 ? { metadata: { source: 'codex-session-log', taskId: 'corrected-task' } }
                : index === 8 ? { metadata: { source: 'codex-session-log', note: 'user annotation' } }
                  : index === 9 ? { metadata: { taskId: null, agentId: 'session-a', agentKind: 'main', source: 'codex-session-log' } } : {}));
  legacyCursor(store, file);
  const result = importLocalSessions(store);
  assert.equal(result.reconciledEvents, 2);
  assert.equal(result.duplicateEvents, 9);
  assert.ok(fs.existsSync(result.reconciliationBackup.exportPath));
  const backup = store.readExport(result.reconciliationBackup.exportPath);
  assert.equal(backup.usageEvents.length, 10, 'the safety copy retains the complete pre-repair ledger');
  const unpacked = path.join(store.backupDirectory, 'unpacked.sqlite');
  expandSnapshot(result.reconciliationBackup.databasePath, unpacked);
  const backupDatabase = new DatabaseSync(unpacked, { readOnly: true });
  try {
    assert.equal(backupDatabase.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(backupDatabase.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 10);
  } finally { backupDatabase.close(); }
  const restored = new UsageStore(':memory:', path.join(path.dirname(file), 'RestoreBackups'));
  try {
    restored.restoreFromExport(backup);
    assert.equal(restored.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 10);
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { restored.close(); }
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 8);
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM quota_observations').get().count, 10);
  assert.equal(store.getImportedFile(file).state.accountingVersion, 1);
  assert.equal(store.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const again = importLocalSessions(store);
  assert.equal(again.importedFiles, 0);
  assert.equal(again.reconciliationBackup, null);
});

test('restoring a pre-repair backup schedules source-backed reconciliation even when log bytes are unchanged', (t) => {
  const { store, write } = fixture(t);
  const records = [tokenRecord(1), tokenRecord(2)];
  const file = write('.codex/sessions/rollout.jsonl', [...context, ...records]);
  records.forEach((record) => seedOldEvent(store, record));
  legacyCursor(store, file);
  const first = importLocalSessions(store);
  const backup = store.readExport(first.reconciliationBackup.exportPath);
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 1);
  store.restoreFromExport(backup);
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 2);
  const restored = importLocalSessions(store);
  assert.equal(restored.reconciledEvents, 1);
  assert.ok(restored.reconciliationBackup);
  assert.notEqual(restored.reconciliationBackup.exportPath, first.reconciliationBackup.exportPath);
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 1);
  assert.equal(importLocalSessions(store).importedFiles, 0);
});

test('migration repairs previously imported old logs without importing untracked logs outside the live lookback', (t) => {
  const { store, write } = fixture(t);
  const records = [tokenRecord(1), tokenRecord(2)];
  const file = write('.codex/sessions/archived.jsonl', [...context, ...records]);
  const untracked = write('.codex/sessions/untracked.jsonl', [...context, tokenRecord(3, 2)]);
  const old = new Date(now - 200 * 86400000);
  for (const item of [file, untracked]) fs.utimesSync(item, old, old);
  records.forEach((record) => seedOldEvent(store, record));
  legacyCursor(store, file);
  const result = importLocalSessions(store);
  assert.equal(result.importedFiles, 1);
  assert.equal(result.reconciledEvents, 1);
  assert.equal(store.getImportedFile(file).state.accountingVersion, 1);
  assert.equal(store.getImportedFile(untracked), null);
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 1);
  assert.equal(importLocalSessions(store).importedFiles, 0, 'the old file needs no repeated migration');
});

test('a failed safety backup leaves every legacy ledger row and cursor unchanged', (t) => {
  const { store, write } = fixture(t);
  const records = [tokenRecord(1), tokenRecord(2)];
  const file = write('.codex/sessions/rollout.jsonl', [...context, ...records]);
  records.forEach((record) => seedOldEvent(store, record));
  legacyCursor(store, file);
  const before = store.prepare('SELECT * FROM usage_events ORDER BY event_key').all();
  const previous = store.getImportedFile(file);
  let backupAttempts = 0;
  store.createBackup = () => { backupAttempts += 1; throw new Error('Synthetic backup write failure'); };
  assert.throws(() => importLocalSessions(store), /Synthetic backup write failure/);
  assert.equal(backupAttempts, 1);
  assert.deepEqual(store.prepare('SELECT * FROM usage_events ORDER BY event_key').all(), before);
  assert.deepEqual(store.getImportedFile(file), previous);
});

test('repair cannot delete the retained same-timestamp row, and failed cursor writes roll back duplicate deletion', (t) => {
  const { store, write } = fixture(t);
  const first = tokenRecord(1), duplicate = tokenRecord(2);
  const file = write('.codex/sessions/rollout.jsonl', [...context, first, first, duplicate]);
  seedOldEvent(store, first);
  seedOldEvent(store, duplicate);
  legacyCursor(store, file);
  const original = store.markImportedFile;
  store.markImportedFile = () => { throw Object.assign(new Error('Synthetic SQLite failure'), { code: 'ERR_SQLITE_ERROR' }); };
  assert.throws(() => importLocalSessions(store), /Synthetic SQLite failure/);
  assert.equal(store.prepare('SELECT COUNT(*) AS count FROM usage_events').get().count, 2);
  assert.equal(store.getImportedFile(file).state.accountingVersion, undefined);
  store.markImportedFile = original;
  assert.equal(importLocalSessions(store).reconciledEvents, 1);
  assert.equal(store.prepare('SELECT event_key FROM usage_events').get().event_key, `codex:session-a:${first.timestamp}`);
});

for (const source of ['codex', 'claude', 'inbox']) {
  test(`${source} rejects null and other nonobject JSON records and advances past them`, (t) => {
    const { store, write } = fixture(t);
    const malformed = [null, [], 42, 'not a record', false];
    let records, relative, importFile;
    if (source === 'codex') {
      records = [...context, tokenRecord(1), ...malformed, tokenRecord(2, 2)];
      relative = '.codex/sessions/rollout.jsonl';
      importFile = () => importLocalSessions(store);
    } else if (source === 'claude') {
      const row = (index) => ({ type: 'assistant', timestamp: timestamp(index), sessionId: 'session-a',
        message: { id: `message-${index}`, model: 'claude-opus-5', usage: { input_tokens: 100, output_tokens: 10 } } });
      records = [row(1), ...malformed, row(2)];
      relative = '.claude/projects/rollout.jsonl';
      importFile = () => importClaudeTranscripts(store);
    } else {
      const row = (index) => ({ captured_at: timestamp(index), rate_limits: {
        seven_day: { used_percentage: 20, resets_at: new Date(now + 86400000).toISOString() },
      } });
      records = [row(1), ...malformed, row(2)];
      relative = 'inbox.jsonl';
      importFile = () => importClaudeInbox(store, file);
    }
    const file = write(relative, records);
    const result = importFile();
    assert.equal(result.rejected ?? result.rejectedRows ?? result.rejectedRecords, 5);
    const table = source === 'inbox' ? 'quota_observations' : 'usage_events';
    assert.equal(store.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 2);
    assert.equal(store.getImportedFile(file).size_bytes, fs.statSync(file).size);
    const second = importFile();
    assert.equal(second.events ?? second.usageEvents, 0);
  });
}

test('diagnostics time sequential imports and timestamp allowance readings after the provider completes', async (t) => {
  const { store } = fixture(t);
  const baseline = Date.now();
  let wallClock = baseline;
  t.mock.method(Date, 'now', () => wallClock);
  const order = [];
  const tracker = createFableUsageTracker({ store, clock: () => new Date(wallClock),
    activityReader: { import: async () => { order.push('activity'); wallClock += 20; throw new Error('Import failed'); } },
    usagePort: { read: async () => { order.push('provider'); wallClock += 100; return { rate_limits_available: false }; } } });
  const result = await tracker.refresh();
  assert.deepEqual(order, ['activity', 'provider']);
  assert.equal(result.provider.durationMs, 100);
  assert.equal(result.health.activityDurationMs, 20);
  assert.equal(result.refreshedAt, new Date(baseline + 120).toISOString());
});

const rollout = (serial) => `rollout-2026-09-29T10-00-00-0199a0c1-0000-7000-8000-00000000000${serial}.jsonl`;
const codexRows = (store) => store.prepare("SELECT COUNT(*) AS count FROM usage_events WHERE source_id = 'codex'").get().count;

test('a thread archived in Codex keeps its cursor, so work written before the move is imported once', (t) => {
  const { root, store, write } = fixture(t);
  const live = write(`.codex/sessions/2026/09/29/${rollout(1)}`, [...context, tokenRecord(1, 1)]);
  assert.equal(importLocalSessions(store).events, 1);
  // More work, then Archive in Codex before the next refresh: the rollout
  // moves to archived_sessions with its unread tail.
  fs.appendFileSync(live, `${[tokenRecord(2, 2), tokenRecord(3, 3)].map(JSON.stringify).join('\n')}\n`);
  const archived = path.join(root, '.codex', 'archived_sessions', rollout(1));
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.renameSync(live, archived);
  const result = importLocalSessions(store);
  assert.equal(result.events, 2, 'only the tail is read');
  assert.equal(result.reconciliationBackup, null, 'a moved log needs no safety backup');
  assert.equal(codexRows(store), 3);
  assert.equal(store.getImportedFile(live), null);
  assert.ok(store.getImportedFile(archived));
  assert.equal(importLocalSessions(store).importedFiles, 0);
  // Unarchiving moves it back unchanged; the cursor follows and nothing repeats.
  fs.renameSync(archived, live);
  assert.equal(importLocalSessions(store).events, 0);
  assert.ok(store.getImportedFile(live));
  assert.equal(store.getImportedFile(archived), null);
  assert.equal(codexRows(store), 3);
});

test('a thread started and archived between two refreshes is imported from the archive', (t) => {
  const { store, write } = fixture(t);
  write(`.codex/archived_sessions/${rollout(2)}`, [...context, tokenRecord(1, 1), tokenRecord(2, 2)]);
  assert.equal(importLocalSessions(store).events, 2);
  assert.equal(codexRows(store), 2);
});

test('a copy of a rollout does not take the cursor of an original that is still in place', (t) => {
  const { root, store, write } = fixture(t);
  const live = write(`.codex/sessions/2026/09/29/${rollout(3)}`, [...context, tokenRecord(1, 1)]);
  importLocalSessions(store);
  const copy = path.join(root, '.codex', 'archived_sessions', rollout(3));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(live, copy);
  importLocalSessions(store);
  assert.ok(store.getImportedFile(live), 'the original keeps its cursor');
  assert.equal(codexRows(store), 1, 'the copy adds nothing');
});

test('a restore rechecks archived and relocated Codex logs as well as live ones, and leaves Claude alone', (t) => {
  const { root, store, write } = fixture(t);
  const archived = write(`.codex/archived_sessions/${rollout(4)}`, [...context, tokenRecord(1, 1)]);
  importLocalSessions(store);
  // A cursor under a CODEX_HOME outside the profile, and a Claude transcript cursor.
  const relocated = path.join(root, 'elsewhere', 'sessions', rollout(5));
  store.markImportedFile(relocated, 1, 1, { sessionId: 'session-b', agentAttributionVersion: 1, accountingVersion: 1, eventKeyVersion: 1 });
  const transcript = path.join(root, '.claude', 'projects', 'demo', 'session.jsonl');
  store.markImportedFile(transcript, 1, 1, { collector: 'claude-transcript', agentAttributionVersion: 1, accountingVersion: 1 });
  store.restoreFromExport({ schemaVersion: 1, usageEvents: [{ event_key: 'codex:restored:1', source_id: 'codex',
    occurred_at: timestamp(5), input_tokens: 1, output_tokens: 1 }] });
  assert.equal(store.getImportedFile(archived).state.accountingVersion, undefined);
  assert.equal(store.getImportedFile(relocated).state.accountingVersion, undefined);
  assert.equal(store.getImportedFile(transcript).state.accountingVersion, 1);
});

// An archived log keeps its old modification time. A legacy cursor must keep
// its lookback exemption at the new place, or the repair never reaches it.
function repairsOldLogArchivedBeforeItsRepair(t, invalidate) {
  const { root, store, write } = fixture(t);
  const records = [tokenRecord(1), tokenRecord(2)];
  const live = write(`.codex/sessions/2026/03/01/${rollout(6)}`, [...context, ...records]);
  const old = new Date(now - 200 * 86400000);
  fs.utimesSync(live, old, old);
  invalidate(store, live, records);
  const untracked = write(`.codex/archived_sessions/${rollout(7)}`, [...context, tokenRecord(3, 2)]);
  fs.utimesSync(untracked, old, old);
  const archived = path.join(root, '.codex', 'archived_sessions', rollout(6));
  fs.renameSync(live, archived);
  const result = importLocalSessions(store);
  assert.equal(result.importedFiles, 1);
  assert.equal(result.reconciledEvents, 1);
  assert.ok(result.reconciliationBackup, 'the repair is backed up first');
  assert.equal(codexRows(store), 1);
  assert.equal(store.getImportedFile(archived).state.accountingVersion, 1);
  assert.equal(store.getImportedFile(live), null);
  assert.equal(store.getImportedFile(untracked), null, 'an untracked old log stays outside the lookback');
  assert.equal(importLocalSessions(store).importedFiles, 0, 'the archived log needs no repeated repair');
}

test('an old log archived before its legacy repair is repaired from the archive', (t) => {
  repairsOldLogArchivedBeforeItsRepair(t, (store, live, records) => {
    records.forEach((record) => seedOldEvent(store, record));
    legacyCursor(store, live);
  });
});

test('an old log archived after a restore invalidated its cursor is repaired from the archive', (t) => {
  repairsOldLogArchivedBeforeItsRepair(t, (store, live, records) => {
    // Imported back when it was recent, then an older backup restores a
    // duplicate row and invalidates the current cursor.
    assert.equal(importLocalSessions(store, 365).events, 1);
    const duplicate = records[1];
    const usage = duplicate.payload.info.last_token_usage;
    store.restoreFromExport({ schemaVersion: 1, usageEvents: [{ event_key: `codex:session-a:${duplicate.timestamp}`,
      source_id: 'codex', occurred_at: duplicate.timestamp, session_id: 'session-a', model: 'gpt-5.6-sol',
      project: 'C:\\synthetic', input_tokens: usage.input_tokens, cached_input_tokens: usage.cached_input_tokens,
      cache_write_input_tokens: 0, cache_write_5m_input_tokens: 0, cache_write_1h_input_tokens: 0,
      output_tokens: usage.output_tokens, reasoning_output_tokens: usage.reasoning_output_tokens,
      metadata_json: JSON.stringify({ source: 'codex-session-log' }) }] });
    assert.equal(codexRows(store), 2);
    assert.equal(store.getImportedFile(live).state.accountingVersion, undefined);
  });
});

test('Codex inclusive input survives import, tier grouping, dashboard, tasks, cycles and CSV', (t) => {
  const { store, write } = fixture(t);
  store.updateSettings({ currency: 'USD' });
  const turn = { type: 'turn_context', payload: { model: 'gpt-6.3-astra', turn_id: 'root' } };
  const rows = [272_000, 272_001, 272_000].map((input, i) => {
    const row = tokenRecord(i);
    row.payload.info.last_token_usage = { input_tokens: input, cached_input_tokens: 100_000,
      ...(i === 2 ? {} : { cache_write_input_tokens: 10_000 }), output_tokens: 1000,
      reasoning_output_tokens: 100, total_tokens: input + 1000 };
    delete row.payload.info.total_token_usage;
    return row;
  });
  write('.codex/sessions/usage.jsonl', [context[0], turn, ...rows]);
  assert.equal(importLocalSessions(store).events, 3);
  const raw = store.prepare('SELECT * FROM usage_events ORDER BY occurred_at').all();
  assert.deepEqual(raw.map(row => row.input_tokens), [272000, 272001, 272000]);
  const prices = raw.map(row => store.calculateCost(row));
  assert.deepEqual(prices.map(p => p.longContext), [false, true, false]);
  assert.deepEqual(prices.map(p => p.actualUsd), [1.476, 2.932016, 1.456]);
  assert.equal(prices[0].withoutCacheUsd, 2.216);
  const end = now + 10_000;
  const settings = store.getSettings();
  const { costs } = store.getDashboardSnapshot(7, end);
  assert.equal(costs.actual, 5.86);
  assert.equal(store.summaryCosts(7, settings, end).actual, 5.86);
  assert.equal(costs.totalTokens, 819001);
  assert.equal(costs.sessions[0].totalTokens, 819001);
  assert.equal(costs.byProject[0].totalTokens, 819001);
  const task = store.getTaskPage({ days: 7 }, end).rows[0];
  assert.equal(task.inputTokens, 496001);
  assert.equal(task.totalTokens, 819001);
  const cycle = store.getCycleHistory('codex', { bucketId: 'codex:primary' }, settings, 8, end)[0];
  assert.deepEqual([cycle.tokens, cycle.cost], [819001, 5.86]);
  const csv = store.exportLedgerCsv(7, end).csv.trim().split('\r\n').slice(1);
  assert.deepEqual(csv.map(line => Number(line.split(',').at(-2))), [1.476, 2.932016, 1.456]);
  assert.equal(csv[0].split(',')[5], '272000');
  store.updatePrice({ model: turn.payload.model, inputUsdPerMillion: 3, cacheWriteUsdPerMillion: 4,
    cacheWrite1hUsdPerMillion: 5, cacheReadUsdPerMillion: 0.2, outputUsdPerMillion: 10 });
  assert.equal(store.calculateCost(raw[0]).actualUsd, 0.556);
});

test('a possible legacy parent-filed fork event stays intact and visible as unresolved', async t => {
  const { store, write } = fixture(t);
  const record = tokenRecord(5);
  seedOldEvent(store, record);
  const child = { type: 'session_meta', timestamp: timestamp(0), payload: { id: 'child' } };
  write('.codex/sessions/child.jsonl', [child, { ...context[0], timestamp: timestamp(0) }, context[1], record]);
  const before = store.prepare('SELECT * FROM usage_events').all();
  const result = importLocalSessions(store);
  assert.deepEqual(store.prepare('SELECT * FROM usage_events').all(), before);
  assert.equal(result.duplicateEvents, 0);
  assert.equal(result.unresolvedForkEvents, 1);
  await refreshCodex(store, { findBinary: () => null });
  assert.match(store.prepare("SELECT status_detail FROM sources WHERE id = 'codex'").get().status_detail,
    /1 unresolved fork record/);
});

test('Codex turn directories apply to the right project and survive incremental import', t => {
  const { store, write } = fixture(t);
  const turn = { type: 'turn_context', payload: { model: 'gpt-5.6-sol', cwd: 'C:/second', turn_id: 'two' } };
  const file = write('.codex/sessions/rollout.jsonl', [...context, tokenRecord(1), turn, tokenRecord(2, 2)]);
  importLocalSessions(store);
  fs.appendFileSync(file, JSON.stringify(tokenRecord(3, 3)) + '\n');
  assert.equal(importLocalSessions(store).events, 1);
  const projects = store.getCostAnalytics(7).byProject;
  assert.deepEqual(Object.fromEntries(projects.map(row => [row.project, row.totalTokens])),
    { [context[0].payload.cwd]: 110, 'C:/second': 220 });
  assert.equal(store.getTaskPage({ query: 'second' }).rows[0].taskId, 'two');
  assert.equal(store.exportLedgerCsv(7).csv.split('C:/second').length, 3);
});

for (const first of ['parent', 'child']) {
  test('Codex fork keeps distinct same-time usage, skips copied history, first file ' + first, t => {
    const { store, write } = fixture(t);
    const meta = id => ({ type: 'session_meta', timestamp: timestamp(0), payload: { id } });
    const child = tokenRecord(5, 3);
    child.payload.info.last_token_usage = tokens(2);
    const records = {
      parent: [meta('parent'), context[1], tokenRecord(5)],
      child: [meta('child'), meta('parent'), context[1], tokenRecord(0), child],
    };
    for (const name of [first, first === 'child' ? 'parent' : 'child']) {
      write('.codex/sessions/' + name + '.jsonl', records[name]);
      importLocalSessions(store);
    }
    assert.equal(importLocalSessions(store).events, 0);
    assert.deepEqual(store.prepare('SELECT session_id, input_tokens FROM usage_events ORDER BY session_id')
      .all().map(row => [row.session_id, row.input_tokens]), [['child', 200], ['parent', 100]]);
  });
}

for (const first of ['parent', 'child']) {
  test('equal sparse counts in two rollouts are independent, first file ' + first, t => {
    const { store, write } = fixture(t);
    const meta = id => ({ type: 'session_meta', timestamp: timestamp(0), payload: { id } });
    const record = tokenRecord(5);
    delete record.payload.info.total_token_usage;
    const records = {
      parent: [meta('parent'), context[1], record, record],
      child: [meta('child'), meta('parent'), context[1], tokenRecord(0), record, record],
    };
    for (const name of [first, first === 'child' ? 'parent' : 'child']) {
      write('.codex/sessions/' + name + '.jsonl', records[name]);
      importLocalSessions(store);
    }
    assert.equal(importLocalSessions(store).events, 0);
    assert.deepEqual(store.prepare('SELECT session_id, input_tokens FROM usage_events ORDER BY event_key')
      .all().map(row => [row.session_id, row.input_tokens]),
    [['child', 100], ['child', 100], ['parent', 100], ['parent', 100]]);
  });
}

test('a pre-upgrade parent log confirms ownership even when the matching row lacks provenance', t => {
  const { store, write } = fixture(t);
  const record = tokenRecord(5);
  const file = write('.codex/sessions/parent.jsonl', [...context, record, tokenRecord(7, 2)]);
  importLocalSessions(store);
  // A cursor created before the fork fix has sessionId but no ownId.
  const cursor = store.getImportedFile(file);
  delete cursor.state.ownId;
  store.markImportedFile(file, cursor.modified_ms, cursor.size_bytes, cursor.state);
  seedOldEvent(store, record);
  const child = { type: 'session_meta', timestamp: timestamp(0), payload: { id: 'child' } };
  write('.codex/sessions/child.jsonl', [child, { ...context[0], timestamp: timestamp(0) }, context[1], record]);
  assert.equal(importLocalSessions(store).events, 1);
  assert.equal(codexRows(store), 3);
});

test('a fresh turn started inside the fork copy window keeps its usage and directory', t => {
  const { store, write } = fixture(t);
  const copy = Math.floor(now / 1000) * 1000 + 900;
  const at = ms => new Date(copy + ms).toISOString();
  const meta = id => ({ type: 'session_meta', timestamp: at(0), payload: { id } });
  const file = write('.codex/sessions/fast.jsonl', [meta('child'), meta('parent'),
    { type: 'event_msg', timestamp: at(10), payload: { type: 'task_started', started_at: Math.floor(copy / 1000) } },
    { ...context[1], timestamp: at(20) }, { ...tokenRecord(0), timestamp: at(30) }]);
  assert.equal(importLocalSessions(store).events, 0);
  const turn = [
    { type: 'event_msg', timestamp: at(250), payload: { type: 'task_started', started_at: Math.floor((copy + 250) / 1000) } },
    { type: 'turn_context', timestamp: at(260), payload: { model: 'gpt-5.6-sol', cwd: 'C:/fork', turn_id: 'new' } },
    { ...tokenRecord(0), timestamp: at(500) },
  ];
  fs.appendFileSync(file, turn.map(JSON.stringify).join('\n') + '\n');
  assert.equal(importLocalSessions(store).events, 1);
  assert.deepEqual(store.prepare('SELECT session_id, project FROM usage_events').all()
    .map(row => [row.session_id, row.project]), [['child', 'C:/fork']]);
});

test('a delayed parent resolves an unmarked row without importing repeat snapshots or changing unrelated rows', t => {
  const { store, write, root } = fixture(t);
  const record = tokenRecord(5);
  seedOldEvent(store, record);
  const child = { type: 'session_meta', timestamp: timestamp(0), payload: { id: 'child' } };
  const file = write('.codex/sessions/child.jsonl', [child, { ...context[0], timestamp: timestamp(0) },
    context[1], record, tokenRecord(6), tokenRecord(7, 2)]);
  const result = importLocalSessions(store);
  assert.equal(result.unresolvedForkEvents, 1);
  assert.equal(result.duplicateEvents, 1);
  assert.equal(codexRows(store), 2);
  const other = store.prepare("SELECT * FROM usage_events WHERE session_id = 'child'").get();
  const archive = path.join(root, '.codex', 'archived_sessions');
  fs.mkdirSync(archive);
  fs.renameSync(file, path.join(archive, 'child.jsonl'));
  assert.equal(importLocalSessions(store).unresolvedForkEvents, 1);
  write('.codex/sessions/parent.jsonl', [...context, record]);
  assert.equal(importLocalSessions(store).unresolvedForkEvents, 0);
  assert.equal(codexRows(store), 3);
  assert.deepEqual(store.prepare('SELECT * FROM usage_events WHERE event_key = ?').get(other.event_key), other);
  assert.equal(importLocalSessions(store).events, 0);
});

test('a legacy cursor that took its parent ID from copied history cannot confirm a second request', t => {
  const { store, write } = fixture(t);
  const meta = id => ({ type: 'session_meta', timestamp: timestamp(0), payload: { id } });
  const record = tokenRecord(5);
  const records = [meta('child'), meta('session-a'), context[1], record];
  const original = write('.codex/sessions/original.jsonl', records);
  const stat = fs.statSync(original);
  store.markImportedFile(original, stat.mtimeMs, stat.size, {
    sessionId: 'session-a', agentAttributionVersion: 1, accountingVersion: 1, eventKeyVersion: 1,
  });
  seedOldEvent(store, record);
  write('.codex/sessions/rescan.jsonl', records);
  const result = importLocalSessions(store);
  assert.equal(result.unresolvedForkEvents, 1);
  assert.equal(codexRows(store), 1);
});

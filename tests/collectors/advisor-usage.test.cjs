'use strict';
require('../setup.cjs');

const assert = require('node:assert/strict');
const test = require('node:test');
const { importClaudeTranscripts } = require('../../electron/claude-collector.cjs');
const { providerHome } = require('../helpers/provider-home.cjs');

const FILE = '.claude/projects/demo/session.jsonl';
const at = (secondsAgo) => new Date(Date.now() - secondsAgo * 1000).toISOString();
const writes = (fiveMinute, oneHour) => ({ ephemeral_5m_input_tokens: fiveMinute, ephemeral_1h_input_tokens: oneHour });
const pass = (type, input, output, read, cache, model) => ({
  type, input_tokens: input, output_tokens: output, cache_read_input_tokens: read,
  cache_creation_input_tokens: cache.ephemeral_5m_input_tokens + cache.ephemeral_1h_input_tokens, cache_creation: cache,
  ...(model ? { model } : {}),
});

// As Claude Code logs it: the totals cover both executor passes, the cache
// durations only the first, and the advisor's tokens are in neither.
const advised = (overrides = {}) => ({
  type: 'assistant', timestamp: at(30), sessionId: 'session-1', requestId: 'request-1', ...overrides,
  message: {
    id: 'message-1', model: 'claude-opus-5-6',
    usage: {
      input_tokens: 4, output_tokens: 990, cache_read_input_tokens: 135_000, cache_creation_input_tokens: 2_500,
      cache_creation: writes(0, 1_000),
      iterations: [
        pass('message', 2, 700, 67_000, writes(0, 1_000)),
        pass('advisor_message', 70_000, 3_500, 0, writes(0, 0), 'claude-fable-5-2'),
        pass('message', 2, 290, 68_000, writes(1_500, 0)),
      ],
    },
    ...overrides.message,
  },
});
const rows = (store) => store.prepare(`SELECT event_key, model, session_id, input_tokens, cached_input_tokens, output_tokens,
  cache_write_input_tokens AS writes, cache_write_5m_input_tokens AS writes5m, cache_write_1h_input_tokens AS writes1h
  FROM usage_events ORDER BY event_key`).all().map((row) => ({ ...row }));

test('a request that consulted the advisor is imported, with the advisor as its own model', (t) => {
  const { store, write } = providerHome(t, 'ai-usage-advisor-');
  write(FILE, [advised()]);
  const result = importClaudeTranscripts(store);
  assert.deepEqual({ usageEvents: result.usageEvents, fableEvents: result.fableEvents, rejectedRows: result.rejectedRows },
    { usageEvents: 2, fableEvents: 1, rejectedRows: 0 });
  assert.deepEqual(rows(store), [
    { event_key: 'claude-transcript:session-1:message-1', model: 'claude-opus-5-6', session_id: 'session-1',
      input_tokens: 4, cached_input_tokens: 135_000, output_tokens: 990, writes: 2_500, writes5m: 1_500, writes1h: 1_000 },
    { event_key: 'claude-transcript:session-1:message-1:advisor:0', model: 'claude-fable-5-2', session_id: 'session-1',
      input_tokens: 70_000, cached_input_tokens: 0, output_tokens: 3_500, writes: 0, writes5m: 0, writes1h: 0 },
  ]);
});

test('a log read before advisor passes were counted is read once more, without duplicates', (t) => {
  const { store, write } = providerHome(t, 'ai-usage-advisor-upgrade-');
  write(FILE, [advised()]);
  importClaudeTranscripts(store);
  store.prepare('DELETE FROM usage_events').run();
  store.prepare("UPDATE imported_files SET state_json = json_remove(state_json, '$.iterationVersion')").run();
  assert.equal(importClaudeTranscripts(store).usageEvents, 2, 'the earlier cursor does not hide them');
  assert.equal(importClaudeTranscripts(store).importedFiles, 0, 'the repair runs once');
  assert.equal(rows(store).length, 2);
});

test('passes that do not account for the total leave the record rejected, and a fork copy is not counted', (t) => {
  const { store, write } = providerHome(t, 'ai-usage-advisor-conflict-');
  const conflicting = advised();
  conflicting.message.usage.iterations = conflicting.message.usage.iterations.slice(0, 1);
  write(FILE, [conflicting, advised({ sessionId: 'fork', forkedFrom: { sessionId: 'session-1' } , message: { id: 'message-2' } })]);
  const result = importClaudeTranscripts(store);
  assert.equal(result.rejectedRows, 1);
  assert.match(result.lastRejection, /durations must sum/);
  assert.deepEqual(rows(store), []);
});

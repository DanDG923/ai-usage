'use strict';

// Isolated provider roots with real JSONL files. The shared test setup
// redirects HOME and cleans up only the disposable fixture.
require('../tests/setup.cjs');
const { providerHome } = require('../tests/helpers/provider-home.cjs');
const { importLocalSessions } = require('../electron/codex-collector.cjs');
const { importClaudeTranscripts } = require('../electron/claude-collector.cjs');
const assert = require('node:assert/strict');
const count = Number(process.argv[2] || 1000);
if (!Number.isInteger(count) || count < 1 || count > 10000) throw Error('Expected 1 to 10000 files per provider.');
let cleanup;
const { store, write } = providerHome({ after(callback) { cleanup = callback; } }, 'ai-usage-scan-');
try {
  for (let i = 0; i < count; i++) {
    write(`.codex/sessions/2026/09/${i % 28}/rollout-${i}.jsonl`, [{ type: 'session_meta', payload: { id: String(i) } }]);
    write(`.claude/projects/project-${i % 25}/chat-${i}.jsonl`, [{ type: 'user', sessionId: String(i) }]);
  }
  for (const collect of [importLocalSessions, importClaudeTranscripts]) {
    const start = performance.now();
    const first = collect(store);
    const firstMs = performance.now() - start;
    assert.equal(first.importedFiles, count);
    const times = [];
    for (let i = 0; i < 9; i++) {
      const at = performance.now();
      const again = collect(store);
      if (i >= 2) times.push(performance.now() - at);
      assert.equal(again.importedFiles, 0);
      assert.equal(again.readErrors, 0);
    }
    console.log({ collector: collect.name, count, firstMs, unchangedMedianMs: times.sort((a, b) => a - b)[3] });
  }
} finally { cleanup(); }

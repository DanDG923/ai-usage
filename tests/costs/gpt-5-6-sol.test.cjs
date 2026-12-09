'use strict';
require('../setup.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { UsageStore } = require('../../electron/store.cjs');

const MODEL = 'gpt-5.6-sol';
const LEGACY_RATES = [4, 5, 5, 0.4, 20];
const CURRENT_RATES = [5, 6.25, 12.5, 0.5, 30];
const LEGACY_DATE = '2026-08-01';
const LEGACY_SOURCE = 'https://developers.openai.com/api/docs/models/compare';
const CURRENT_SOURCE = 'https://developers.openai.com/api/docs/models/gpt-5.6-sol';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-gpt-5-6-sol-'));
  const open = () => new UsageStore(path.join(root, 'db.sqlite'), path.join(root, 'Backups'));
  let store = open();
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    get store() { return store; },
    reopen() { store.close(); store = open(); return store; },
  };
}

const rates = (row) => [row.input_usd_per_million, row.cache_write_usd_per_million,
  row.cache_write_1h_usd_per_million, row.cache_read_usd_per_million, row.output_usd_per_million];

test('new databases price GPT-5.6 Sol at the current standard rates', (t) => {
  const { store } = fixture(t);
  const row = store.resolvePrice(MODEL);
  assert.deepEqual(rates(row), CURRENT_RATES);
  assert.equal(row.source_url, CURRENT_SOURCE);
  assert.equal(row.is_seed, 1);
});

test('reopening an existing database migrates the untouched GPT-5.6 Sol default and reprices recorded usage', (t) => {
  const context = fixture(t);
  let { store } = context;
  store.db.prepare('UPDATE price_catalog SET input_usd_per_million = ?, cache_write_usd_per_million = ?, ' +
    'cache_write_1h_usd_per_million = ?, cache_read_usd_per_million = ?, output_usd_per_million = ?, ' +
    'effective_from = ?, source_url = ?, is_seed = 1 WHERE model = ?')
    .run(...LEGACY_RATES, LEGACY_DATE, LEGACY_SOURCE, MODEL);
  store.recordUsageEvent({
    eventKey: 'legacy-sol', sourceId: 'codex', occurredAt: '2026-11-18T09:00:00.000Z',
    sessionId: 'legacy-sol-session', model: MODEL, outputTokens: 1_000_000,
  });
  const event = () => store.db.prepare('SELECT * FROM usage_events WHERE event_key = ?').get('legacy-sol');
  assert.equal(store.calculateCost(event()).actualUsd, 20);

  store = context.reopen();
  assert.deepEqual(rates(store.resolvePrice(MODEL)), CURRENT_RATES);
  assert.equal(store.resolvePrice(MODEL).source_url, CURRENT_SOURCE);
  assert.equal(store.calculateCost(event()).actualUsd, 30);
  assert.deepEqual(rates(context.reopen().resolvePrice(MODEL)), CURRENT_RATES);
});

test('an explicit GPT-5.6 Sol override survives reopening even if it matches the old default', (t) => {
  const context = fixture(t);
  context.store.updatePrice({
    model: MODEL, inputUsdPerMillion: 4, cacheWriteUsdPerMillion: 5, cacheWrite1hUsdPerMillion: 5,
    cacheReadUsdPerMillion: 0.4, outputUsdPerMillion: 20, effectiveFrom: LEGACY_DATE, sourceUrl: LEGACY_SOURCE,
  });
  const row = context.reopen().resolvePrice(MODEL);
  assert.deepEqual(rates(row), LEGACY_RATES);
  assert.equal(row.is_seed, 0);
  assert.equal(row.effective_from, LEGACY_DATE);
  assert.equal(row.source_url, LEGACY_SOURCE);
});

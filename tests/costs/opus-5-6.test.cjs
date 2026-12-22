'use strict';
require('../setup.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { projectFableAllowance } = require('../../electron/fable-projection.cjs');
const { UsageStore } = require('../../electron/store.cjs');
const { iso, near } = require('../helpers/time.cjs');

const HOUR = 3_600_000;
const MILLION = 1_000_000;
const NOW = Date.parse('2026-12-21T20:00:00Z');
const RESET = '2026-12-25T08:00:00.000Z';
const MODELS = [
  { model: 'claude-opus-5-6', next: 'claude-opus-5-7', rates: [4, 5, 8, 0.2, 20] },
  { model: 'claude-sonnet-5-6', next: 'claude-sonnet-5-7', rates: [2, 2.5, 4, 0.1, 10] },
];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-opus-5-6-'));
  const file = path.join(root, 'db.sqlite');
  const backups = path.join(root, 'Backups');
  const context = { store: new UsageStore(file, backups) };
  context.reopen = () => {
    context.store.close();
    context.store = new UsageStore(file, backups);
    return context.store;
  };
  t.after(() => { context.store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  context.usage = (key, occurredAt, model, tokens = {}) => context.store.recordUsageEvent({
    eventKey: `opus-5-6:${key}`, sourceId: 'claude', occurredAt: iso(occurredAt), sessionId: `session-${key}`, model,
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, ...tokens,
  });
  context.claude = (observedAt, usedPercent) => context.store.recordObservation({
    sourceId: 'claude', bucketId: 'seven_day', bucketName: 'Weekly', observedAt: iso(observedAt), usedPercent,
    remainingPercent: 100 - usedPercent, resetsAt: RESET, windowMinutes: 10_080, planType: 'max',
    provenance: 'official-claude-usage', confidence: 1, metadata: { scope: 'overall' },
  });
  context.costs = () => context.store.getCostAnalytics(1, context.store.getSettings(), NOW);
  context.store.updateSettings({ currency: 'USD' });
  return context;
}

const rates = (price) => [price.input_usd_per_million, price.cache_write_usd_per_million,
  price.cache_write_1h_usd_per_million, price.cache_read_usd_per_million, price.output_usd_per_million];

test('Opus 5.6 and Sonnet 5.6 have their own price rows, at any prompt length', (t) => {
  const { store } = fixture(t);
  for (const { model, next, rates: expected } of MODELS) {
    const price = store.resolvePrice(model);
    assert.equal(price.model, model);
    assert.deepEqual(rates(price), expected, model);
    assert.equal(price.effective_from, '2026-12-21');
    assert.equal(price.is_seed, 1);
    assert.equal(store.resolvePrice(`${model}-20261221`)?.model, model, 'a dated snapshot');
    assert.equal(store.resolvePrice(next), null, 'the next point release does not borrow it');

    const every = store.calculateCost({
      source_id: 'claude', model, input_tokens: MILLION, cached_input_tokens: MILLION,
      cache_write_input_tokens: 2 * MILLION, cache_write_5m_input_tokens: MILLION, cache_write_1h_input_tokens: MILLION,
      output_tokens: MILLION,
    });
    near(every.actualUsd, expected.reduce((sum, rate) => sum + rate, 0), 1e-9, `${model}, every category`);
    assert.equal(store.calculateCost({ source_id: 'claude', model, input_tokens: 900_000 }).longContext, false);
  }
});

test('an existing database gains the Opus 5.6 row on reopen, reprices history and keeps custom rates', (t) => {
  const context = fixture(t);
  let store = context.store;
  store.db.prepare('DELETE FROM price_catalog WHERE model = ?').run('claude-opus-5-6');
  context.usage('old-opus', NOW - HOUR, 'claude-opus-5-6', { inputTokens: MILLION, cachedInputTokens: 10 * MILLION });
  assert.deepEqual(context.costs().unpricedModels.map((row) => row.model), ['claude-opus-5-6'], 'it does not borrow Opus 5\'s');

  store = context.reopen();
  const after = context.costs();
  assert.equal(after.isComplete, true);
  assert.equal(after.actual, 6, '$4 input and ten million cache reads at $0.20');
  store.updatePrice({ model: 'claude-opus-5-6', inputUsdPerMillion: 4, cacheWriteUsdPerMillion: 5,
    cacheWrite1hUsdPerMillion: 8, cacheReadUsdPerMillion: 0.4, outputUsdPerMillion: 20 });
  context.reopen();
  assert.equal(context.costs().actual, 8, 'a custom rate survives the seed');
});

test('the Fable estimate weighs Opus 5.6 and Sonnet 5.6 at their own cache-read rates', (t) => {
  // Ten overall points with no Fable reading. 5M Fable 5.2 cache reads are one
  // pressure unit; 2.5M Opus 5.6 and 5M Sonnet 5.6 cache reads are half a unit
  // each. Fable has half the step, doubled for its half share. As Opus 5 and
  // Sonnet 5 the other two came to 2.25 units.
  const context = fixture(t);
  context.claude(NOW - 25 * HOUR, 10);
  context.usage('fable', NOW - 20 * HOUR, 'claude-fable-5-2', { cachedInputTokens: 5 * MILLION });
  context.usage('opus', NOW - 19 * HOUR, 'claude-opus-5-6', { cachedInputTokens: 2.5 * MILLION });
  context.usage('sonnet', NOW - 18 * HOUR, 'claude-sonnet-5-6', { cachedInputTokens: 5 * MILLION });
  context.claude(NOW - HOUR, 20);
  const projection = projectFableAllowance(context.store, NOW);
  assert.equal(projection.available, true);
  assert.equal(projection.calibration.method, 'overall-share');
  assert.equal(projection.calibration.profile, 'allowance-pressure-v5');
  near(projection.usedPercent, 10, 1e-9, 'Fable 5.2 beside Opus 5.6 and Sonnet 5.6');
});

'use strict';
require('../setup.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const { deriveLearningSamples, forecastQuota } = require('../../electron/forecast.cjs');
const { UsageStore } = require('../../electron/store.cjs');
const { near } = require('../helpers/time.cjs');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const start = new Date(2026, 8, 7).getTime();
const fullDay = { activeDays: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24 };
const daytime = { ...fullDay, startHour: 8, endHour: 22 };
function row(observedAt, usedPercent, resetsAt = start + 7 * DAY) {
  return { sourceId: 'codex', bucketId: 'codex:primary', observedAt, usedPercent, remainingPercent: 100 - usedPercent,
    windowMinutes: 10_080, resetsAt, provenance: 'official' };
}
function daily(totals, weeksAgo = 0) {
  const from = start - weeksAgo * 7 * DAY;
  return totals.map((used, i) => row(from + i * DAY, used, from + 7 * DAY));
}
function normalWeek(weeksAgo = 1) {
  return daily([0, 3, 6, 9, 12, 15, 18, 21], weeksAgo);
}
function run(rows, options = {}) {
  return forecastQuota(rows, { now: rows.at(-1).observedAt, schedule: fullDay, ...options });
}
function burn(forecast) {
  return forecast.estimatedCurrentRemaining - forecast.series.expected.at(-1).projected;
}

for (const phase of ['scheduled', 'off schedule']) {
  test(`one exceptional day counts in full without setting the next three days' ${phase} pace`, () => {
    const schedule = phase === 'scheduled' ? fullDay : { ...fullDay, activeDays: [] };
    const normal = run(daily([0, 3, 6, 9, 12]), { schedule });
    const rows = daily([0, 3, 6, 9, 39]);
    const before = structuredClone(rows);
    const result = run(rows, { schedule });
    near(burn(normal), 9, 1e-8);
    assert.equal(result.estimatedCurrentRemaining, 61);
    assert.equal(result.series.expected[0].remaining, 61);
    assert.equal(result.series.observed.at(-1).remaining, 61);
    assert.ok(burn(result) >= burn(normal) && burn(result) <= 13.5 + 1e-8, `future use ${burn(result)}`);
    assert.ok(result.heavyRemaining < result.expectedRemaining - 20, 'the heavier case allows another exceptional day');
    assert.equal(result.state, 'safe');
    assert.equal(result.resetAdjustment, undefined);
    assert.equal(result.paceLimited, true);
    assert.equal(normal.paceLimited, undefined);
    assert.deepEqual(rows, before);
    near(deriveLearningSamples(rows, schedule, rows.at(-1).observedAt).reduce((sum, s) => sum + s.delta, 0), 39, 1e-8);
  });
}

// A burst spread across many percentage steps either side of midnight.
// The next ordinary workday starts at 08:00 local time.
function overnight({ repeat = false, polls = false } = {}) {
  const rows = [];
  for (let i = 0; i < 7; i += 1) {
    const day = start + (i - 7) * DAY;
    rows.push(row(day + 9 * HOUR, i * 3, start), row(day + 16 * HOUR, i * 3 + 3, start));
  }
  for (let night = 0; night <= Number(repeat); night += 1) {
    const evening = start + night * DAY + 20 * HOUR;
    for (let step = 0; step <= 20; step += 1) {
      const at = evening + step * HOUR / 4;
      rows.push(row(at, night * 20 + step));
      if (polls && step < 20) {
        for (let minute = 1; minute < 15; minute += 1) rows.push(row(at + minute * 60_000, night * 20 + step));
      }
    }
  }
  return rows;
}

test('one overnight session cannot become a whole week of nights or trigger a pace alert', () => {
  for (const polls of [false, true]) {
    const rows = overnight({ polls });
    for (const compactReadings of [false, true]) {
      const result = run(rows, { schedule: daytime, compactReadings });
      assert.equal(result.estimatedCurrentRemaining, 80);
      assert.ok(result.expectedRemaining > 40, `expected ${result.expectedRemaining}`);
      assert.ok(result.heavyRemaining > 10 && result.heavyRemaining < result.expectedRemaining - 8);
      assert.ok(result.safePace > 0.7 && result.paceRatio < 0.9, `pace ratio ${result.paceRatio}`);
      assert.equal(result.exhaustsAt, null);
      assert.equal(result.state, 'safe');
      assert.equal(result.paceLimited, true);
    }
  }
});

test('another genuinely busy night lifts the expected pace and restores the run-out warning', () => {
  const result = run(overnight({ repeat: true }), { schedule: daytime });
  assert.equal(result.estimatedCurrentRemaining, 60);
  assert.equal(result.expectedRemaining, 0);
  assert.ok(result.exhaustsAt);
  assert.equal(result.state, 'critical');
});

test('one continuous session across the day boundary does not confirm itself on a 24-hour schedule', () => {
  const rows = [...normalWeek(), row(start, 0), row(start + 23 * HOUR, 0),
    row(start + 23.5 * HOUR, 10), row(start + DAY, 15), row(start + 24.5 * HOUR, 20)];
  const once = run(rows);
  assert.equal(once.estimatedCurrentRemaining, 80);
  assert.ok(once.expectedRemaining > 50, `expected ${once.expectedRemaining}`);
  assert.ok(once.heavyRemaining < once.expectedRemaining - 13);
  const second = [row(start + 47.5 * HOUR, 30), row(start + 48.5 * HOUR, 40)];
  // With a 23-hour gap the 10 points before midnight could be spread
  // across the day. A fresh starting poll establishes a second session.
  assert.notEqual(run([...rows, ...second]).state, 'safe');
  const twice = run([...rows, row(start + 47 * HOUR, 20), ...second]);
  assert.equal(twice.estimatedCurrentRemaining, 60);
  assert.equal(twice.state, 'critical');
});

test('two consecutive heavy days show a change in behaviour, even with a long quiet history', () => {
  const history = [...normalWeek(3), ...normalWeek(2), ...normalWeek()];
  const once = run([...history, ...daily([0, 20])]);
  const repeated = run([...history, ...daily([0, 20, 40])]);
  assert.ok(once.expectedRemaining > 50, `once ${once.expectedRemaining}`);
  assert.equal(repeated.expectedRemaining, 0);
  assert.ok(repeated.exhaustsAt);
  assert.equal(repeated.state, 'critical');
});

test('a smaller second rise confirms only that much extra daily demand and ages out', () => {
  const history = normalWeek();
  const both = run([...history, ...daily([0, 30, 37])]);
  near(burn(both), 5 * 7, 1e-8);
  const spaced = run([...history, ...daily([0, 30, 33, 36, 43])]);
  near(burn(spaced), 3 * 4.5, 1e-8);
});

test('spending more in the same two-hour session never improves the forecast when it becomes unusual', () => {
  const history = normalWeek();
  let previous = 100;
  for (let use = 1; use <= 30; use += 1) {
    const result = run([...history, row(start, 0), row(start + 2 * HOUR, use)]);
    assert.ok(result.expectedRemaining <= previous, `at ${use}%: ${result.expectedRemaining} vs ${previous}`);
    previous = result.expectedRemaining;
  }
});

test('a past peak cannot hide a new, smaller burst in the heavier case', () => {
  const history = [...daily([0, 3, 6, 9, 49, 52, 55, 58], 2), ...normalWeek()];
  const result = run([...history, ...daily([0, 25])]);
  near(result.estimatedCurrentRemaining, 75, 1e-8);
  assert.ok(result.heavyRemaining < result.expectedRemaining - 18, `heavier ${result.heavyRemaining} vs ${result.expectedRemaining}`);
});

test('new quiet readings let the heavier forecast recover from a one-off day, without erasing it', () => {
  const history = [...normalWeek(2), ...normalWeek()];
  const days = [0, 45, 48, 51, 54, 57, 60];
  const results = days.slice(1).map((_, i) => run([...history, ...daily(days.slice(0, i + 2))]));
  const extra = results.map((result) => result.expectedRemaining - result.series.heavy.at(-1).projected);
  assert.equal(results[0].state, 'risk');
  assert.ok(extra[0] > 40 && extra[1] > 40, 'a repeat is still plausible the next day');
  assert.ok(extra[2] > 15 && extra[2] < 25, 'the second quiet day reduces the repeat');
  assert.ok(extra[3] < 3, 'by the third quiet day only the usual heavier margin remains');
  assert.equal(results.at(-1).state, 'safe');
  assert.equal(results.at(-1).estimatedCurrentRemaining, 40);
  const fresh = run([...history, ...daily([0, 45, 48, 51, 81])]);
  assert.equal(fresh.heavyRemaining, 0, 'a fresh burst restores the risk');
});

test('a single spike cannot hide a genuinely small balance or the risk of another busy day', () => {
  const result = run(daily([0, 3, 6, 9, 69]));
  assert.ok(result.expectedRemaining > 10);
  assert.equal(result.heavyRemaining, 0);
  assert.ok(result.heavyExhaustsAt);
  assert.equal(result.state, 'risk');
  const low = run(daily([22, 25, 28, 31, 95]));
  assert.equal(low.estimatedCurrentRemaining, 5);
  assert.equal(low.expectedRemaining, 0);
  assert.equal(low.state, 'critical');
});

test('polling at noon each day provides independent days, but a multiday interval cannot supply them', () => {
  const atNoon = daily([0, 3, 6, 9, 39]).map((entry) => row(entry.observedAt + 12 * HOUR, entry.usedPercent, entry.resetsAt + 12 * HOUR));
  const result = run(atNoon);
  assert.equal(result.paceLimited, true);
  assert.ok(burn(result) <= 13.5 + 1e-8);
  const gap = run([atNoon[0], ...atNoon.slice(3)]);
  assert.equal(gap.paceLimited, undefined);
  assert.equal(gap.estimatedCurrentRemaining, 61);
});

test('a full daily reading followed by a burst still supplies a completed comparison day', () => {
  for (const hour of [0, 8, 12, 18]) {
    const from = start + hour * HOUR;
    const reset = from + 7 * DAY;
    const rows = [0, 3, 6, 9].map((used, i) => row(from + i * DAY, used, reset));
    rows.push(row(from + 3 * DAY + 2 * HOUR, 39, reset));
    const result = run(rows);
    assert.equal(result.estimatedCurrentRemaining, 61);
    assert.equal(result.paceLimited, true, `daily poll at ${hour}:00`);
    near(burn(result), 4.5 * (4 - 2 / 24), 1e-8);
  }
});

test('an earlier burst cannot explain away a large unobserved or multiday increase in this window', () => {
  const history = daily([0, 3, 6, 9, 29, 32, 35, 38], 1);
  for (const newest of [
    [row(start + 3 * DAY, 60)],
    [row(start, 0), row(start + 3 * DAY, 60)],
    [row(start, 0), row(start + 3 * DAY, 60), row(start + 3 * DAY + 2 * HOUR, 61)],
  ]) {
    const result = run([...history, ...newest]);
    assert.equal(result.paceLimited, undefined);
    assert.equal(result.state, 'critical');
    assert.ok(result.exhaustsAt);
  }
});

test('heavy use at the first reading lifts the limit before the window has run for an hour', () => {
  const history = daily([0, 3, 6, 9, 29, 32, 35, 38], 1);
  for (const schedule of [fullDay, { ...fullDay, activeDays: [] }]) {
    for (const minutes of [1, 30, 59]) {
      const at = start + minutes * 60_000;
      const heavy = run([...history, row(at, 60)], { schedule });
      assert.equal(heavy.windowPace, null);
      assert.equal(heavy.estimatedCurrentRemaining, 40);
      assert.equal(heavy.paceLimited, undefined, `${minutes} minutes`);
      assert.equal(heavy.state, 'risk');
      // One point is no evidence of a new pace: last week's spike stays limited.
      const light = run([...history, row(at, 1)], { schedule });
      assert.equal(light.paceLimited, true);
      assert.equal(light.state, 'safe');
    }
  }
});

test('one point already used at the first poll does not turn an observed two-hour burst into a week of them', () => {
  const history = normalWeek();
  const first = run([...history, row(start, 0), row(start + 2 * HOUR, 20)]);
  const later = run([...history, row(start + HOUR, 1), row(start + 2 * HOUR, 20)]);
  assert.equal(later.estimatedCurrentRemaining, 80);
  assert.equal(later.paceLimited, true);
  near(later.expectedRemaining, first.expectedRemaining, 1e-8);
  assert.ok(later.heavyRemaining < later.expectedRemaining - 10);
});

test('no burst adjustment from repeated polling, unverified estimates, mixed histories or ignored days', () => {
  const rows = daily([0, 3, 6, 9, 39]);
  const control = run(rows);
  const polls = Array.from({ length: 601 }, (_, i) => row(start + 3 * DAY + i * 60_000, 9 + Math.floor(i / 20)));
  const unconfirmed = rows.map((entry) => ({ ...entry, provenance: 'derived-tokens' }));
  const latestEstimate = [...rows, { ...row(start + 4 * DAY + HOUR, 40), provenance: 'derived-tokens' }];
  const mixed = (patch) => rows.map((entry, i) => i === 1 ? { ...entry, ...patch } : entry);
  const ignored = run(rows, { excludedDates: ['2026-09-10'] });
  assert.equal(ignored.estimatedCurrentRemaining, 61);
  assert.deepEqual(ignored.series.observed, control.series.observed);
  assert.ok(ignored.heavyRemaining > control.heavyRemaining);
  for (const forecast of [run(polls), run(unconfirmed), run(latestEstimate), run(mixed({ bucketId: 'other' })), run(mixed({ sourceId: 'claude' })),
    run(mixed({ windowMinutes: 300 })), run(rows, { excludedDates: ['2026-09-08'] }), ignored]) {
    assert.equal(forecast.paceLimited, undefined);
    assert.ok(Number.isFinite(forecast.expectedRemaining));
  }
});

test('supported weekly readings use the same rule across providers and ignore history older than four weeks', () => {
  for (const [sourceId, bucketId, provenance] of [
    ['codex', 'codex:primary', 'local-official'],
    ['claude', 'seven_day', 'official-claude-usage'],
    ['claude-fable', 'fable_seven_day', 'official-statusline'],
    ['claude', 'seven_day', 'manual-official'],
  ]) {
    const rows = daily([0, 3, 6, 9, 39]).map((entry) => ({ ...entry, sourceId, bucketId, provenance }));
    const result = run(rows);
    assert.equal(result.paceLimited, true, provenance);
    near(result.expectedRemaining, 47.5, 1e-8);
  }
  const old = run([...normalWeek(5), ...daily([0, 30])]);
  assert.equal(old.paceLimited, undefined);
  assert.equal(old.estimatedCurrentRemaining, 70);
});

test('weekly learning does not soften a five-hour run-out', () => {
  const sessions = [2, 2, 2, 2, 65].flatMap((used, i) => [0, 2].map((h) => ({
    ...row(start + i * DAY + h * HOUR, h ? used : 0, start + i * DAY + 5 * HOUR),
    bucketId: 'five_hour', windowMinutes: 300,
  })));
  const result = run(sessions);
  assert.equal(result.paceLimited, undefined);
  assert.equal(result.estimatedCurrentRemaining, 35);
  assert.equal(result.state, 'critical');
});

test('stale catch-up, repeat projections and cached reads share exactly one allowance for another burst', () => {
  const rows = daily([0, 3, 6, 9, 39]);
  const at = rows.at(-1).observedAt;
  const learningCache = new Map();
  const initial = run(rows, { learningCache });
  for (const elapsed of [0, 0.01, 2, 16.5, 24, 26.25, 48]) {
    const result = run(rows, { now: at + elapsed * HOUR, learningCache });
    near(result.expectedRemaining, initial.expectedRemaining, 1e-8);
    near(result.heavyRemaining, initial.heavyRemaining, 1e-8);
    for (const [i, point] of result.series.heavy.entries()) {
      assert.ok(point.remaining <= result.series.expected[i].remaining);
      if (i) assert.ok(point.remaining <= result.series.heavy[i - 1].remaining);
    }
  }
});

for (const [month, date, hours] of [[2, 29, 23], [9, 25, 25]]) {
  test(`a burst on a ${hours}-hour local day is a single period and keeps its true total`, () => {
    const boundary = (offset) => new Date(2026, month, date + offset).getTime();
    const reset = boundary(4);
    const rows = [0, 3, 6, 9, 39].map((used, i) => row(boundary(i - 3), used, reset));
    assert.equal((boundary(1) - boundary(0)) / HOUR, hours);
    const result = run(rows);
    assert.equal(result.paceLimited, true);
    near(burn(result), 13.5, 1e-8);
    near(result.series.heavy[hours].remaining, 31, 1e-8);
  });
}

test('the store relearns on new evidence and exclusions without changing recorded percentages', (t) => {
  const store = new UsageStore(':memory:', require('node:os').tmpdir());
  t.after(() => store.close());
  store.updateSettings({ activeStartHour: 0, activeEndHour: 24 });
  const rows = daily([0, 3, 6, 9, 39]);
  for (const entry of rows) store.recordObservation(entry);
  const read = (now = rows.at(-1).observedAt) => store.getQuota('codex', store.getSettings(), now);
  const adjusted = read();
  assert.equal(adjusted.forecast.paceLimited, true);
  assert.equal(adjusted.remainingPercent, 61);
  assert.deepEqual(read().forecast, adjusted.forecast);
  store.updateSettings({ forecastExcludedDates: ['2026-09-10'] });
  const excluded = read();
  assert.equal(excluded.forecast.paceLimited, undefined);
  assert.equal(excluded.remainingPercent, 61);
  store.updateSettings({ forecastExcludedDates: [] });
  assert.deepEqual(read().forecast, adjusted.forecast);
  store.recordObservation(row(start + 5 * DAY, 69));
  const busy = read(start + 5 * DAY);
  assert.equal(busy.remainingPercent, 31);
  assert.ok(burn(busy.forecast) > 25);
  assert.notEqual(busy.forecast.state, 'safe');
  assert.deepEqual(store.prepare('SELECT used_percent FROM quota_observations ORDER BY observed_at').all()
    .map((r) => r.used_percent), [0, 3, 6, 9, 39, 69]);
});

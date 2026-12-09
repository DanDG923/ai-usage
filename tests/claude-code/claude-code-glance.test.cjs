'use strict';
require('../setup.cjs');

const assert = require('node:assert/strict');
const test = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { buildGlance } = require('../../electron/claude-code-glance.cjs');
const { activeHoursBetween: calendarActiveHoursBetween } = require('../../electron/forecast/calendar.cjs');
const { flyoutPayload } = require('../../electron/flyout.cjs');
const { buildDashboardVerdict } = require('../../electron/dashboard-decision.cjs');
const { startRendererServer } = require('../helpers/renderer-server.cjs');
const { decodedText: text } = require('../helpers/markup.cjs');

// The glance is the flyout's figures for the Claude Code mod, built in the
// main process. These tests hold it to the renderer's own rules.
let server;
let demo;
let budgetModule;
let flyoutModule;
let providerViews;

test.before(async () => {
  server = await startRendererServer();
  [demo, budgetModule, flyoutModule, { providerViews }] = await Promise.all([
    server.ssrLoadModule('/src/data/demo.ts'),
    server.ssrLoadModule('/src/budget.ts'),
    server.ssrLoadModule('/src/components/TrayFlyout.tsx'),
    server.ssrLoadModule('/src/provider-view.ts'),
  ]);
});

test.after(async () => { await server?.close(); });

const flyoutText = (snapshot) => text(renderToStaticMarkup(React.createElement(flyoutModule.TrayFlyout, {
  snapshot, nowMs: Date.parse(snapshot.generatedAt),
})));

function variants() {
  const base = demo.demoSnapshot;
  const safe = structuredClone(base);
  for (const quota of Object.values(safe.quotas)) {
    for (const window of quota?.windows?.length ? quota.windows : [quota]) if (window) window.forecast.state = 'safe';
  }
  safe.dashboardVerdict = buildDashboardVerdict(safe);
  const noFable = structuredClone(base);
  noFable.quotas.fable = null;
  noFable.dashboardVerdict = buildDashboardVerdict(noFable);
  const codexOnly = structuredClone(base);
  codexOnly.settings.showClaudeSubscription = false;
  codexOnly.dashboardVerdict = buildDashboardVerdict(codexOnly);
  const staleClaude = structuredClone(base);
  staleClaude.sources = staleClaude.sources.map((source) => (source.id === 'claude' ? { ...source, status: 'stale' } : source));
  return { demo: base, sharedPool: demo.sharedPoolDemoSnapshot(), safe, noFable, codexOnly, staleClaude };
}

test('each provider row carries the figures the flyout and cards show', () => {
  for (const [name, snapshot] of Object.entries(variants())) {
    const glance = buildGlance(snapshot);
    const views = providerViews(snapshot);
    assert.deepEqual(glance.providers.map((row) => row.id), views.map((view) => view.id), name);
    views.forEach((view, index) => {
      const row = glance.providers[index];
      const label = `${name}/${view.id}`;
      assert.equal(row.name, view.name, label);
      assert.equal(row.subtitle, view.subtitle, label);
      assert.equal(row.state, view.state, label);
      assert.equal(row.waiting, !view.current || view.expired, label);
      assert.equal(row.remaining, view.remaining, label);
      assert.equal(row.expectedRemaining, view.expectedRemaining, label);
      assert.equal(row.estimated, view.estimated, label);
      assert.equal(row.usable, view.poolLimited, label);
      assert.equal(row.resetsAt, view.resetAt, label);
      assert.equal(row.stale, view.stale, label);
      assert.deepEqual(row.secondary.map((entry) => entry.resetsAt), view.secondaryWindows.map((window) => window.resetsAt), label);
    });
  }
});

test('the verdict reads as the flyout annunciator, daily budget included', () => {
  for (const [name, snapshot] of Object.entries(variants())) {
    const glance = buildGlance(snapshot);
    const shown = flyoutText(snapshot);
    assert.ok(shown.includes(glance.verdict.headline), `${name}: ${glance.verdict.headline}`);
    if (glance.verdict.detail) assert.ok(shown.includes(glance.verdict.detail), `${name}: ${glance.verdict.detail}`);
    const state = snapshot.dashboardVerdict.state;
    assert.equal(glance.verdict.state, state, name);
  }
  // The demo's one affected provider has a pace to keep.
  assert.match(buildGlance(demo.demoSnapshot).verdict.detail, /^Stay under [\d.]+% a day to reach the reset\.$/);
  assert.deepEqual(buildGlance(variants().safe).verdict, { state: 'safe', headline: 'All allowances on track', detail: '' });
});

test('the flyout payload carries everything the glance needs', () => {
  for (const [name, snapshot] of Object.entries(variants())) {
    const nowMs = Date.parse('2026-10-01T12:00:00.000Z');
    const full = buildGlance(snapshot, { nowMs });
    const light = buildGlance(JSON.parse(JSON.stringify(flyoutPayload(snapshot))), { nowMs });
    assert.deepEqual(light, full, name);
  }
});

test('an empty or unreadable snapshot waits honestly and invents no figure', () => {
  for (const snapshot of [null, {}, { settings: {}, sources: [], quotas: {} }]) {
    const glance = buildGlance(snapshot, { nowMs: Date.parse('2026-10-01T12:00:00.000Z'), appVersion: '1.0.56' });
    assert.equal(glance.schema, 1);
    assert.equal(glance.appVersion, '1.0.56');
    assert.equal(glance.verdict.headline, 'Waiting for allowance readings');
    assert.ok(glance.providers.every((row) => row.waiting && row.remaining == null && row.expectedRemaining == null));
  }
  const hidden = buildGlance({ settings: { showCodexSubscription: false, showClaudeSubscription: false }, sources: [], quotas: {} });
  assert.equal(hidden.verdict.headline, 'No subscriptions shown');
  assert.deepEqual(hidden.providers, []);
});

test('glance and renderer budget agree with forecast calendar across DST changes in Europe/London and Antarctica/Troll', (t) => {
  const previousTz = process.env.TZ;
  t.after(() => {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  });

  // Schedule spans 00:00-06:00 local so every spring-forward gap and repeated
  // fallback hour in Europe/London (1h shift) and Antarctica/Troll (2h shift)
  // falls inside scheduled active hours:
  //   - London spring-forward (2026-03-29): 5h + 6h + 6h = 17h
  //   - London fall-back (2026-10-25):      7h + 6h + 6h = 19h
  //   - Troll spring-forward (2026-03-29):  4h + 6h + 6h = 16h
  //   - Troll fall-back (2026-10-25):       8h + 6h + 6h = 20h
  const schedule = { activeDays: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 6 };
  const cases = [
    { tz: 'Europe/London', label: 'spring-forward', startIso: '2026-03-28T23:30:00.000Z', endIso: '2026-03-31T08:00:00.000Z', expectedHours: 17 },
    { tz: 'Europe/London', label: 'fall-back', startIso: '2026-10-24T22:30:00.000Z', endIso: '2026-10-27T08:00:00.000Z', expectedHours: 19 },
    { tz: 'Antarctica/Troll', label: 'spring-forward', startIso: '2026-03-28T23:30:00.000Z', endIso: '2026-03-31T08:00:00.000Z', expectedHours: 16 },
    { tz: 'Antarctica/Troll', label: 'fall-back', startIso: '2026-10-24T21:30:00.000Z', endIso: '2026-10-27T08:00:00.000Z', expectedHours: 20 },
  ];

  for (const { tz, label, startIso, endIso, expectedHours } of cases) {
    process.env.TZ = tz;
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    const calendarHours = calendarActiveHoursBetween(startMs, endMs, schedule);
    assert.equal(calendarHours, expectedHours, `${tz} ${label} calendar hours`);
    assert.equal(budgetModule.activeHoursBetween(startMs, endMs, schedule), calendarHours, `${tz} ${label} activeHoursBetween`);

    const makeSnapshot = (activeHoursLeft) => {
      const snapshot = structuredClone(demo.demoSnapshot);
      snapshot.generatedAt = startIso;
      snapshot.settings.activeDays = schedule.activeDays;
      snapshot.settings.activeStartHour = schedule.startHour;
      snapshot.settings.activeEndHour = schedule.endHour;
      snapshot.settings.reservePercent = 10;
      for (const quota of Object.values(snapshot.quotas)) {
        for (const window of quota?.windows?.length ? quota.windows : [quota]) {
          if (window?.forecast) window.forecast.state = 'safe';
        }
      }
      const primary = snapshot.quotas.claude.windows.find((window) => window.bucketId === snapshot.quotas.claude.bucketId)
        || snapshot.quotas.claude;
      primary.resetsAt = endIso;
      primary.remainingPercent = 40;
      primary.usedPercent = 60;
      primary.windowMinutes = 10_080;
      primary.forecast = {
        ...primary.forecast,
        state: 'risk',
        expired: false,
        expectedRemaining: 4,
        reservePercent: 10,
        activeHoursLeft,
      };
      snapshot.quotas.claude.resetsAt = endIso;
      snapshot.quotas.claude.remainingPercent = 40;
      snapshot.quotas.claude.usedPercent = 60;
      snapshot.quotas.claude.forecast = structuredClone(primary.forecast);
      snapshot.dashboardVerdict = buildDashboardVerdict(snapshot);
      return snapshot;
    };

    const withCalendarHours = makeSnapshot(calendarHours);
    const withoutForecastHours = makeSnapshot(undefined);

    const glanceFromCalendar = buildGlance(withCalendarHours, { nowMs: startMs });
    const glanceFallback = buildGlance(withoutForecastHours, { nowMs: startMs });
    assert.equal(glanceFallback.verdict.detail, glanceFromCalendar.verdict.detail, `${tz} ${label} glance detail`);
    assert.match(glanceFallback.verdict.detail, /^Stay under [\d.]+% a day to reach the reset\.$/, `${tz} ${label} has pace`);

    const budgetFromCalendar = budgetModule.dailyBudget(withCalendarHours.quotas.claude, withCalendarHours.settings, startMs);
    const budgetFallback = budgetModule.dailyBudget(withoutForecastHours.quotas.claude, withoutForecastHours.settings, startMs);
    assert.deepEqual(budgetFallback, budgetFromCalendar, `${tz} ${label} renderer dailyBudget`);
  }
});

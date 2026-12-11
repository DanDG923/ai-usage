'use strict';
require('../setup.cjs');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const test = require('node:test');
const { registerIpc } = require('../../electron/ipc-handlers.cjs');
const { mainApplication } = require('../helpers/main-application.cjs');
const { readRepoFile } = require('../helpers/repo.cjs');

function mainHarness() {
  const timers = [];
  const cleared = [];
  const { main, handlers } = mainApplication({ timers: {
    setInterval: (fn) => { const timer = { fn }; timers.push(timer); return timer; },
    clearInterval: (timer) => cleared.push(timer),
  } });
  return { main, handlers, timers, cleared };
}

test('the actual main module protects every registered IPC handler against foreign frames', () => {
  const { main, handlers } = mainHarness();
  main.dashboard.window = { isDestroyed: () => false, webContents: { mainFrame: {} } };
  main.ipc.handleIpc('test', (_event, value) => value);
  const fn = handlers.get('test');
  assert.throws(() => fn({ sender: {}, senderFrame: {} }), /only available/);
  const sender = main.dashboard.window.webContents;
  assert.throws(() => fn({ sender, senderFrame: {} }), /only available/);
  assert.equal(fn({ sender, senderFrame: sender.mainFrame }, 42), 42);
  main.dashboard.window.isDestroyed = () => true;
  assert.throws(() => fn({ sender, senderFrame: sender.mainFrame }), /only available/);
});

test('unchanged settings preserve collection schedule and recent show refresh suppresses ticks', async () => {
  const { main, timers, cleared } = mainHarness();
  let refreshes = 0;
  main.store = { getSettings: () => ({ refreshIntervalMinutes: 15 }) };
  main.refresh.refreshAll = async () => { refreshes++; };
  main.refresh.scheduleAutomaticRefresh();
  main.refresh.scheduleAutomaticRefresh();
  assert.equal(timers.length, 1);
  main.refresh.lastRefreshAt = Date.now();
  timers[0].fn();
  assert.equal(refreshes, 0);
  main.refresh.lastRefreshAt = Date.now() - 16 * 60_000;
  timers[0].fn();
  assert.equal(refreshes, 1);
  main.store.getSettings = () => ({ refreshIntervalMinutes: 0 });
  main.refresh.scheduleAutomaticRefresh();
  assert.equal(cleared.at(-1), timers[0]);
});

test('hidden collection uses only tray data, pushes no dashboard payload, and stores a trimmed previous snapshot', () => {
  const { main } = mainHarness();
  let sent = 0;
  let notifiedWith = null;
  const traySnapshot = {
    kind: 'tray',
    costs: { heavy: true },
    quotas: {
      codex: {
        bucketId: 'weekly',
        resetsAt: 'later',
        usedPercent: 40,
        windows: [
          { bucketId: 'weekly', resetsAt: 'later', usedPercent: 40, forecast: { series: [1, 2, 3] } },
          { bucketId: 'five_hour', resetsAt: 'soon', usedPercent: 15, forecast: { series: [4, 5] } },
        ],
      },
    },
    sources: [{ id: 'codex', status: 'connected', metadata: { heavy: true } }],
  };
  main.store = { getTraySnapshot: () => traySnapshot, getDashboardSnapshot: () => { throw Error('Full snapshot must not be built'); } };
  main.dashboard.window = { isDestroyed: () => false, isVisible: () => false, webContents: { send: () => { sent++; } } };
  main.alerts.showNotifications = (current) => { notifiedWith = current; };
  main.refresh.publishAfterWrite(main.snapshots.currentView());
  assert.equal(sent, 0);
  assert.equal(notifiedWith.kind, 'tray');
  assert.deepEqual(JSON.parse(JSON.stringify(main.snapshots.previousSnapshot)), {
    quotas: {
      codex: {
        windows: [
          { bucketId: 'weekly', resetsAt: 'later', usedPercent: 40 },
          { bucketId: 'five_hour', resetsAt: 'soon', usedPercent: 15 },
        ],
      },
    },
    sources: [{ id: 'codex', status: 'connected' }],
  });
});

test('settings responses stay full snapshots after a hidden refresh invalidates the dashboard cache', () => {
  const { main } = mainHarness();
  main.store = { getSettings: () => ({ theme: 'dark' }), getTraySnapshot: () => ({ kind: 'tray' }), getDashboardSnapshot: () => ({ costs: { periodDays: 30 } }) };
  main.dashboard.window = { isDestroyed: () => false, isVisible: () => false };
  main.snapshots.cachedSnapshot = null;
  assert.equal(main.snapshots.patchSnapshotSettings().costs.periodDays, 30);
  main.snapshots.invalidateSnapshot();
  assert.equal(main.snapshots.lastFullSnapshot.costs.periodDays, 30);
});

test('settings edits do not reintroduce an expired cached forecast after collection is disabled', () => {
  const { main } = mainHarness();
  main.store = { getSettings: () => ({ theme: 'dark' }), getDashboardSnapshot: () => ({ expired: true }) };
  main.snapshots.cachedSnapshot = { days: 30, at: Date.now() - 3_600_000, value: { expired: false } };
  assert.equal(main.snapshots.patchSnapshotSettings().expired, true);
});

test('window release drops full snapshots but preserves reset and fallback notification evidence', () => {
  const { main } = mainHarness();
  let released = 0;
  main.store = { releaseDashboardCaches: () => released++ };
  main.snapshots.cachedSnapshot = { value: { costs: {} } };
  main.snapshots.lastFullSnapshot = main.snapshots.cachedSnapshot.value;
  main.snapshots.previousSnapshot = { costs: { heavy: true }, quotas: { codex: { windows: [{ bucketId: 'weekly', resetsAt: 'later', usedPercent: 90, forecast: { series: [1, 2, 3] } }] } }, sources: [{ id: 'codex', status: 'connected', metadata: { heavy: true } }] };
  main.snapshots.releaseDashboardMemory();
  assert.equal(main.snapshots.cachedSnapshot, null);
  assert.equal(main.snapshots.lastFullSnapshot, null);
  assert.equal(released, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(main.snapshots.previousSnapshot)), {
    quotas: { codex: { windows: [{ bucketId: 'weekly', resetsAt: 'later', usedPercent: 90 }] } },
    sources: [{ id: 'codex', status: 'connected' }],
  });
});

test('in-flight dashboard IPC keeps the hidden window alive until success or failure settles', async () => {
  const { main, handlers } = mainHarness();
  let resolveJob;
  let rejectJob;
  main.dashboard.window = { isDestroyed: () => false, webContents: { mainFrame: {} } };
  main.ipc.handleIpc('test', () => new Promise((resolve, reject) => { resolveJob = resolve; rejectJob = reject; }));
  const sender = main.dashboard.window.webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  const success = handlers.get('test')(event);
  assert.equal(main.ipc.activeDashboardRequests, 1);
  resolveJob(42);
  assert.equal(await success, 42);
  assert.equal(main.ipc.activeDashboardRequests, 0);
  const failure = handlers.get('test')(event);
  rejectJob(Error('failed'));
  await assert.rejects(failure, /failed/);
  assert.equal(main.ipc.activeDashboardRequests, 0);
});

test('tray copy retains the full cost summary without caching a dashboard', () => {
  const { main } = mainHarness();
  main.store = { getTraySnapshot: () => ({ quotas: {}, settings: {} }),
    summaryCosts: periodDays => ({ actual: 12.34, currency: 'GBP', periodDays }) };
  main.dashboard.window = null;
  main.snapshots.periodDays = 90;
  assert.match(main.tray.traySummary(), /12.34/);
  assert.match(main.tray.traySummary(), /90/);
  assert.equal(main.snapshots.cachedSnapshot, null);
  assert.equal(main.snapshots.lastFullSnapshot, null);
});

test('closing IPC serves the last full snapshot rather than a tray-only notification view', () => {
  const handlers = new Map();
  registerIpc({ handleIpc: (name, fn) => handlers.set(name, fn), storageClosing: () => true,
    getCachedSnapshot: () => ({ value: { costs: { periodDays: 30 } } }),
    getPreviousSnapshot: () => ({ quotas: {} }),
  });
  assert.equal(handlers.get('dashboard:get-snapshot')().costs.periodDays, 30);
});

test('a failed period read leaves the main process on the period the renderer still shows', () => {
  const { main } = mainHarness();
  const handlers = new Map();
  let fail = true;
  registerIpc({ handleIpc: (name, fn) => handlers.set(name, fn), storageClosing: () => false,
    setPeriodDays: main.snapshots.setPeriodDays,
    snapshot: () => {
      if (fail) throw new Error('database is locked');
      return { costs: { periodDays: main.snapshots.periodDays } };
    },
  });
  main.snapshots.periodDays = 30;
  assert.throws(() => handlers.get('dashboard:get-snapshot')({}, 90), /locked/);
  // Later pushes are built for this period; 90 days would be discarded by the
  // renderer, which kept 30, and its cost figures would stop updating.
  assert.equal(main.snapshots.periodDays, 30);
  fail = false;
  assert.equal(handlers.get('dashboard:get-snapshot')({}, 90).costs.periodDays, 90);
});

test('Quit during storage close cancels the prepared update instead of authorizing the installer', async () => {
  const { main } = mainHarness();
  let releaseClose;
  const closeWait = new Promise((resolve) => { releaseClose = resolve; });
  main.logs.updateLog = () => {};
  main.lifecycle.stopForShutdown = () => {};
  main.maintenance = { request: async () => ({}) };
  main.lifecycle.closeStorage = () => closeWait;
  const preparation = main.lifecycle.prepareUpdateInstall();
  await new Promise((resolve) => setImmediate(resolve));
  main.lifecycle.quitRequestedDuringUpdate = true;
  releaseClose();
  await assert.rejects(preparation, /cancelled while quitting/);
  assert.equal(main.lifecycle.shutdownComplete, true);
  assert.equal(main.lifecycle.preparingUpdate, false);
});

test('preload removes IPC transport prefixes and does not expose events to listeners', async () => {
  let bridge, listener, removed;
  const context = {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: {
        invoke: async () => { throw new Error("Error invoking remote method 'dashboard:create-backup': Error: Disk is full."); },
        on: (_channel, callback) => { listener = callback; },
        removeListener: (_channel, callback) => { removed = callback; },
      },
    }),
  };
  vm.runInNewContext(readRepoFile('electron', 'preload.cjs'), context);
  await assert.rejects(bridge.createBackup(), { message: 'Disk is full.' });
  let args;
  const off = bridge.onUpdated((...values) => { args = values; });
  listener({ secret: true }, { generatedAt: 'today' });
  assert.deepEqual(args, [{ generatedAt: 'today' }]);
  off();
  assert.equal(removed, listener);
});

test('helper mutation returns immediately even if its background collection fails', async () => {
  const handlers = new Map(), logs = [];
  let changed = 0, reject;
  const refresh = new Promise((_resolve, fail) => { reject = fail; });
  registerIpc({ handleIpc: (name, fn) => handlers.set(name, fn), installClaudeHelper: () => ++changed,
    getInboxPath: () => 'inbox', refreshClaudeOnly: () => refresh, log: (line) => logs.push(line) });
  const result = await handlers.get('dashboard:install-claude-helper')();
  assert.deepEqual(result, { result: 1 });
  reject(new Error('offline'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(changed, 1);
  assert.match(logs[0], /offline/);
});

test('read-only exports bypass the exclusive database lane, and cancelling does not build a snapshot', async () => {
  const handlers = new Map(), calls = [];
  registerIpc({ handleIpc: (name, fn) => handlers.set(name, fn),
    getWindow: () => undefined, app: { getPath: () => 'documents' },
    store: { backupDirectory: 'backups' },
    dialog: { showOpenDialog: async () => ({ canceled: true }), showSaveDialog: async () => ({ filePath: 'export.csv' }) },
    databaseJobs: { exclusive: () => assert.fail('read-only export must not block collectors') },
    snapshot: () => assert.fail('cancel must not rebuild'),
    maintenance: { request: async (...args) => { calls.push(args); return {}; } },
  });
  assert.deepEqual(await handlers.get('dashboard:restore-backup')(), { cancelled: true });
  await handlers.get('dashboard:export-csv')({}, 30);
  assert.equal(calls[0][0], 'export-csv');
});

test('scheduleLaunchRefresh stores and unrefs its timer and stopForShutdown clears it', () => {
  const timeouts = [];
  const clearedTimeouts = [];
  let unreffed = 0;
  const { main } = mainApplication({
    timers: {
      setTimeout: (fn, ms) => {
        const handle = { fn, ms, unref() { unreffed += 1; } };
        timeouts.push(handle);
        return handle;
      },
      clearTimeout: (handle) => { if (handle) clearedTimeouts.push(handle); },
    },
  });
  main.refresh.scheduleLaunchRefresh();
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 900);
  assert.equal(main.refresh.launchTimer, timeouts[0]);
  assert.equal(unreffed, 1);
  main.lifecycle.stopForShutdown();
  assert.ok(clearedTimeouts.includes(timeouts[0]));
  assert.equal(main.refresh.launchTimer, undefined);
});

test('failed safety backup recovery re-arms the tray snooze timer', async () => {
  const { main } = mainHarness();
  let snoozeArmed = 0;
  let collectorsRecreated = 0;
  let effectsApplied = 0;
  main.logs.updateLog = () => {};
  main.maintenance = { request: async () => { throw new Error('disk full'); } };
  main.refresh.createCollectors = () => { collectorsRecreated += 1; return { stop() {} }; };
  main.lifecycle.applySettingsEffects = () => { effectsApplied += 1; };
  main.tray.scheduleSnoozeEnd = () => { snoozeArmed += 1; };
  await assert.rejects(main.lifecycle.prepareUpdateInstall(), /safety backup failed/);
  assert.equal(collectorsRecreated, 1);
  assert.equal(effectsApplied, 1);
  assert.equal(snoozeArmed, 1);
});

test('loading the main application graph does not eagerly load collectors, and claude-collector re-exports helpers', () => {
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  const root = path.resolve(__dirname, '..', '..');
  const output = execFileSync(process.execPath, ['-e', `
    const path = require('node:path');
    require('./electron/app/application.cjs');
    const loaded = ['collector-service.cjs', 'claude-collector.cjs', 'codex-collector.cjs']
      .filter((name) => Boolean(require.cache[require.resolve(path.resolve('electron', name))]));
    console.log(JSON.stringify(loaded));
  `], { cwd: root, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output.trim()), []);
  const helper = require('../../electron/claude-helper.cjs');
  const collector = require('../../electron/claude-collector.cjs');
  for (const name of ['helperPaths', 'installClaudeHelper', 'isClaudeHelperInstalled', 'makeHelperScript', 'readClaudeSettings', 'uninstallClaudeHelper']) {
    assert.equal(collector[name], helper[name], name);
  }
});

test('collectorOutcome narrows fulfilled collector payloads to error and warning for the renderer', () => {
  const { main } = mainHarness();
  assert.deepEqual(main.refresh.collectorOutcome(undefined), { error: 'The collector did not report.' });
  assert.deepEqual(main.refresh.collectorOutcome({ status: 'rejected', reason: { message: 'boom' } }), { error: 'boom' });
  assert.deepEqual(main.refresh.collectorOutcome({
    status: 'fulfilled',
    value: { binary: 'codex.exe', appServer: { observations: 2 }, local: { files: 50 } },
  }), {});
  assert.deepEqual(main.refresh.collectorOutcome({
    status: 'fulfilled',
    value: { binary: 'claude.exe', fableTracking: { huge: true }, warning: 'Using fallback data.' },
  }), { warning: 'Using fallback data.' });
  assert.deepEqual(main.refresh.collectorOutcome({
    status: 'fulfilled',
    value: { error: 'Failed', warning: 'Fallback', extra: 123 },
  }), { error: 'Failed', warning: 'Fallback' });
});

test('dashboard reads and settings patches reject a snapshot from before a clock rollback', t => {
  const { main } = mainHarness();
  let now = Date.parse('2026-12-11T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  main.store = { getDashboardSnapshot: (_, at) => ({ at }), getSettings: () => ({}) };
  const original = main.snapshots.snapshot();
  now += 100;
  assert.equal(main.snapshots.snapshot(), original);
  now -= 3600000;
  assert.equal(main.snapshots.snapshot().at, now);
  now -= 3600000;
  assert.equal(main.snapshots.patchSnapshotSettings().at, now);
});

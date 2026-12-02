'use strict';
require('../setup.cjs');

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { mainApplication } = require('../helpers/main-application.cjs');

function launchSettings({ env, portable = false } = {}) {
  const { main, app } = mainApplication({ env });
  const launcher = path.join('rehearsal', 'AI Usage Portable.exe');
  if (portable) main.launchEnvironment = Object.freeze({ PORTABLE_EXECUTABLE_FILE: launcher });

  const writes = [];
  app.setLoginItemSettings = (options) => writes.push(options);
  let launchAtLogin = false;
  main.store = { getSettings: () => ({ launchAtLogin }) };
  main.dashboard.applyTheme = () => {};
  main.refresh.scheduleAutomaticRefresh = () => {};
  main.lifecycle.applySettingsEffects(); // Startup with a fresh profile.
  launchAtLogin = true;
  main.lifecycle.applySettingsEffects(); // Settings save or restore.
  return { writes, launcher };
}

test('a portable rehearsal must neither remove nor set the Windows login item', () => {
  const { writes } = launchSettings({ env: { AI_USAGE_TEST_ROOT: 'separate-test-root' }, portable: true });
  assert.deepEqual(writes, []);
});

test('regular installed and portable launches still reconcile their login items', () => {
  for (const portable of [false, true]) {
    const { writes, launcher } = launchSettings({ portable });
    assert.deepEqual(writes, [false, true].map((openAtLogin) => ({
      openAtLogin, path: portable ? launcher : process.execPath, args: ['--hidden'],
    })));
  }
});

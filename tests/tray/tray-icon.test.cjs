'use strict';
require('../setup.cjs');

const assert = require('node:assert/strict');
const test = require('node:test');
const { STATE_COLORS, paintStateDot } = require('../../electron/tray-icon.cjs');

function pixel(buffer, width, x, y) {
  const offset = (y * width + x) * 4;
  return { b: buffer[offset], g: buffer[offset + 1], r: buffer[offset + 2], a: buffer[offset + 3] };
}

test('paintStateDot draws a solid state-coloured dot in the bottom-right corner and leaves the rest alone', () => {
  const size = 32;
  const bitmap = Buffer.alloc(size * size * 4, 0);
  paintStateDot(bitmap, size, size, 'risk');
  const [r, g, b] = STATE_COLORS.risk;
  const centre = pixel(bitmap, size, size - 7, size - 7);
  assert.deepEqual({ r: centre.r, g: centre.g, b: centre.b }, { r, g, b });
  assert.equal(centre.a, 255);
  assert.deepEqual(pixel(bitmap, size, 2, 2), { b: 0, g: 0, r: 0, a: 0 });
});

test('unknown states fall back to the neutral colour and the outline keeps the dot readable', () => {
  const size = 16;
  const bitmap = Buffer.alloc(size * size * 4, 255);
  paintStateDot(bitmap, size, size, 'nonsense');
  const [r, g, b] = STATE_COLORS.unknown;
  const centre = pixel(bitmap, size, size - 4, size - 4);
  assert.deepEqual({ r: centre.r, g: centre.g, b: centre.b }, { r, g, b });
  // Just outside the dot, the dark outline has darkened the white background.
  const edge = pixel(bitmap, size, size - 4, size - 8);
  assert.ok(edge.r < 255 && edge.g < 255 && edge.b < 255);
});

test('loadAppIcon and trayIconFor cache decoded icons per state and retry after an empty load', () => {
  const { mainApplication } = require('../helpers/main-application.cjs');
  let createFromPathCalls = 0;
  let resizeCalls = 0;
  let toBitmapCalls = 0;
  let createFromBitmapCalls = 0;
  let available = false;
  const empty = { kind: 'empty' };

  const { main } = mainApplication({
    electron: {
      nativeImage: {
        createEmpty: () => empty,
        createFromPath: () => {
          createFromPathCalls += 1;
          if (!available) return { isEmpty: () => true };
          return {
            isEmpty: () => false,
            resize: ({ width, height }) => {
              resizeCalls += 1;
              return {
                width,
                height,
                toBitmap: () => {
                  toBitmapCalls += 1;
                  return Buffer.alloc(width * height * 4, 0);
                },
              };
            },
          };
        },
        createFromBitmap: (bitmap, opts) => {
          createFromBitmapCalls += 1;
          return { bitmap, ...opts };
        },
      },
    },
  });

  // A missing/empty icon is not cached and retries on subsequent calls.
  assert.equal(main.dashboard.loadAppIcon(), null);
  assert.equal(main.tray.trayIconFor('safe'), empty);
  assert.equal(createFromPathCalls, 2);

  // Once available, build/icon.png is decoded and resized once; states are cached.
  available = true;
  const appIcon1 = main.dashboard.loadAppIcon();
  const appIcon2 = main.dashboard.loadAppIcon();
  assert.equal(appIcon1, appIcon2);
  assert.equal(createFromPathCalls, 3);

  const safe1 = main.tray.trayIconFor('safe');
  const safe2 = main.tray.trayIconFor('safe');
  const risk = main.tray.trayIconFor('risk');
  const unknown = main.tray.trayIconFor('unknown');
  const unrecognised = main.tray.trayIconFor('bogus');
  assert.equal(safe1, safe2);
  assert.notEqual(safe1, risk);
  assert.equal(unrecognised, unknown);
  assert.equal(createFromPathCalls, 3);
  assert.equal(resizeCalls, 1);
  assert.equal(toBitmapCalls, 1);
  assert.equal(createFromBitmapCalls, 3);
});

test('a failed tray bitmap read is retried instead of caching an icon without its dot', () => {
  const { mainApplication } = require('../helpers/main-application.cjs');
  let failBitmap = true;
  let createFromBitmapCalls = 0;
  const resized = {
    toBitmap: () => {
      if (failBitmap) throw new Error('transient');
      return Buffer.alloc(32 * 32 * 4, 0);
    },
  };
  const { main } = mainApplication({
    electron: {
      nativeImage: {
        createEmpty: () => ({ kind: 'empty' }),
        createFromPath: () => ({ isEmpty: () => false, resize: () => resized }),
        createFromBitmap: (bitmap, opts) => { createFromBitmapCalls += 1; return { bitmap, ...opts }; },
      },
    },
  });
  // The failure falls back to the undotted base, uncached.
  assert.equal(main.tray.trayIconFor('risk'), resized);
  failBitmap = false;
  const dotted = main.tray.trayIconFor('risk');
  assert.notEqual(dotted, resized);
  assert.equal(main.tray.trayIconFor('risk'), dotted);
  assert.equal(createFromBitmapCalls, 1);
});

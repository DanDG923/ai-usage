'use strict';
const fs = require('node:fs');
const { crc32, gzipSync, gunzipSync, inflateRawSync } = require('node:zlib');
const MAX_RESTORE_BYTES = 64 * 1024 * 1024;
const SNAPSHOT_CHUNK_BYTES = 4 * 1024 * 1024;
// gzipSync writes a fixed header without optional fields, and a trailer of
// the CRC-32 and length of what it packed.
const GZIP_HEADER_BYTES = 10, GZIP_TRAILER_BYTES = 8;
// A chunk that does not compress is stored with a few bytes per block added.
const MAX_MEMBER_BYTES = SNAPSHOT_CHUNK_BYTES + 64 * 1024;
// A ledger unpacks to about ten times its compressed size: every record holds
// a key and figures of its own. A small file made to unpack to gigabytes is
// refused before it fills the disk, without capping how large a ledger can be.
const MAX_EXPANSION = 100, MIN_EXPANDED_LIMIT_BYTES = 64 * 1024 * 1024;

// Concatenated gzip members are a standard gzip stream. Keeping each member
// bounded avoids both V8's maximum string length and retaining the ledger.
// Past `maxBytes` of JSON the export stops with EXPORT_TOO_LARGE: a file
// readExport would refuse costs backup time and disk and restores nothing.
/**
 * @param {string} filePath
 * @param {import('node:sqlite').DatabaseSync} database
 * @param {import('./types').Settings} settings
 * @param {{ maxBytes?: number }} [options]
 */
function writeExport(filePath, database, settings, { maxBytes = Infinity } = {}) {
  const fd = fs.openSync(filePath, 'wx');
  let pending = '';
  let written = 0;
  const flush = () => {
    if (!pending) return;
    const text = Buffer.from(pending);
    written += text.length;
    if (written > maxBytes) throw Object.assign(new Error('The export exceeds the restore limit.'), { code: 'EXPORT_TOO_LARGE' });
    const bytes = gzipSync(text);
    let offset = 0;
    while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
    pending = '';
  };
  const write = (/** @type {string} */ text) => { pending += text; if (pending.length >= 256 * 1024) flush(); };
  try {
    write(`{"schemaVersion":1,"exportedAt":${JSON.stringify(new Date().toISOString())},"settings":${JSON.stringify(settings)}`);
    for (const [key, table] of Object.entries({ sources: 'sources', observations: 'quota_observations',
      usageEvents: 'usage_events', desktopEstimates: 'desktop_chat_estimates', dailyUsage: 'account_daily_usage', prices: 'price_catalog' })) {
      write(`,${JSON.stringify(key)}:[`);
      let first = true;
      for (const row of database.prepare(`SELECT * FROM ${table}`).iterate()) {
        write(`${first ? '' : ','}${JSON.stringify(row)}`);
        first = false;
      }
      write(']');
    }
    write('}'); flush(); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

/** @param {string | null | undefined} filePath */
function readExport(filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('That backup file could not be found.');
  if (fs.statSync(filePath).size > MAX_RESTORE_BYTES) throw new Error('This export exceeds the 64 MB restore limit. Restore its paired SQLite backup instead.');
  try {
    const bytes = fs.readFileSync(filePath);
    const decoded = bytes[0] === 0x1f && bytes[1] === 0x8b
      ? gunzipSync(bytes, { maxOutputLength: MAX_RESTORE_BYTES }) : bytes;
    return JSON.parse(decoded.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ERR_BUFFER_TOO_LARGE') throw new Error('This export exceeds the 64 MB restore limit. Restore its paired SQLite backup instead.');
    throw new Error('That file is not a readable AI Usage export.');
  }
}

/**
 * Fills the buffer from `position`, however few bytes each read returns.
 * @param {number} fd
 * @param {Buffer} buffer
 * @param {number} position
 * @returns {number} the bytes read, fewer than the buffer holds only at the end of the file
 */
function readFully(fd, buffer, position) {
  let length = 0;
  for (let read; length < buffer.length && (read = fs.readSync(fd, buffer, length, buffer.length - length, position + length)) > 0;) length += read;
  return length;
}

// The SQLite copy of a backup is stored compressed, about a tenth of its size.
// One gzip member per chunk, as in writeExport, so the ledger is never held in
// memory; any gzip tool unpacks the file to a plain database.
/**
 * @param {string} source
 * @param {string} target
 */
function compressSnapshot(source, target) {
  const input = fs.openSync(source, 'r');
  try {
    const output = fs.openSync(target, 'wx');
    try {
      const chunk = Buffer.allocUnsafe(SNAPSHOT_CHUNK_BYTES);
      for (let position = 0, length; (length = readFully(input, chunk, position)) > 0; position += length) {
        const bytes = gzipSync(chunk.subarray(0, length));
        for (let offset = 0; offset < bytes.length;) offset += fs.writeSync(output, bytes, offset);
      }
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(input); }
}

/**
 * Unpacks a copy written by compressSnapshot, checking each member against its
 * checksum and the total against MAX_EXPANSION. gunzipSync would run all
 * members together and hold the whole ledger, so each is inflated on its own,
 * which also tells where it ends.
 * @param {string} source
 * @param {string} target
 */
function expandSnapshot(source, target) {
  const damaged = () => new Error('The compressed backup is damaged.');
  const input = fs.openSync(source, 'r');
  try {
    const output = fs.openSync(target, 'wx');
    try {
      const size = fs.fstatSync(input).size;
      const window = Buffer.allocUnsafe(MAX_MEMBER_BYTES);
      const limit = Math.max(MIN_EXPANDED_LIMIT_BYTES, size * MAX_EXPANSION);
      let expanded = 0;
      if (!size) throw damaged();
      for (let position = 0; position < size;) {
        const length = readFully(input, window, position);
        if (length < GZIP_HEADER_BYTES || window.readUInt32BE(0) !== 0x1f8b0800) throw damaged();
        // With `info` the call also returns its engine, which counts the input it used.
        const { buffer, engine } = /** @type {{ buffer: Buffer, engine: import('node:zlib').InflateRaw }} */ (/** @type {unknown} */ (
          inflateRawSync(window.subarray(GZIP_HEADER_BYTES, length), { info: true, maxOutputLength: SNAPSHOT_CHUNK_BYTES })));
        const trailer = GZIP_HEADER_BYTES + engine.bytesWritten;
        if (trailer + GZIP_TRAILER_BYTES > length || window.readUInt32LE(trailer) !== crc32(buffer)
          || window.readUInt32LE(trailer + 4) !== buffer.length) throw damaged();
        expanded += buffer.length;
        if (expanded > limit) throw new Error('The compressed backup unpacks to far more than a ledger would.');
        for (let offset = 0; offset < buffer.length;) offset += fs.writeSync(output, buffer, offset);
        position += trailer + GZIP_TRAILER_BYTES;
        // compressSnapshot fills every chunk but the last. Without this, a file
        // of tiny members would cost a full read for each of them.
        if (buffer.length < SNAPSHOT_CHUNK_BYTES && position < size) throw damaged();
      }
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(input); }
}
module.exports = { writeExport, readExport, compressSnapshot, expandSnapshot, MAX_RESTORE_BYTES };

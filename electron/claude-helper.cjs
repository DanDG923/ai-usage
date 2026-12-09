'use strict';

// Claude Code's optional status-line helper and user settings file: finding
// where they live, reading settings safely, installing, updating, and removing
// the helper without pulling the full Claude collector into the main process.

const fs = require('node:fs');
const path = require('node:path');
const { providerHome } = require('./provider-executable.cjs');
const { writeFileAtomically } = require('./atomic-write.cjs');

const MAX_INBOX_BYTES = 2 * 1024 * 1024;

// Bumped whenever the script changes, so installed copies are rewritten.
// The inbox keeps only what the app reads: the capture time, the model, the
// limits, and the session id and API time that date them (a random id and a
// duration; no path, prompt or cost).
const HELPER_VERSION = 'AI_USAGE_HELPER_VERSION=1.0.5';

/** @param {string} inboxPath */
function makeHelperScript(inboxPath) {
  // PowerShell ends a single-quoted string at any of its four typographic
  // single quotes as well as at ', so a profile folder such as O’Brien needs
  // every one doubled, not only the ASCII quote.
  const target = inboxPath.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&');
  return `# ${HELPER_VERSION}\n$ErrorActionPreference = 'SilentlyContinue'\n$raw = [Console]::In.ReadToEnd()\nif ([string]::IsNullOrWhiteSpace($raw)) { exit 0 }\ntry {\n  $data = $raw | ConvertFrom-Json\n  $safeModel = [ordered]@{}\n  if ($null -ne $data.model.id) { $safeModel.id = $data.model.id }\n  if ($null -ne $data.model.display_name) { $safeModel.display_name = $data.model.display_name }\n  $safe = [ordered]@{\n    ai_usage_captured_at = [DateTime]::UtcNow.ToString('o')\n    session_id = $data.session_id\n    api_ms = $data.cost.total_api_duration_ms\n    model = $safeModel\n    rate_limits = $data.rate_limits\n  }\n  $line = $safe | ConvertTo-Json -Depth 30 -Compress\n  $target = '${target}'\n  $parent = Split-Path -Parent $target\n  New-Item -ItemType Directory -Force -Path $parent | Out-Null\n  if ((Test-Path -LiteralPath $target) -and ((Get-Item -LiteralPath $target).Length -ge ${MAX_INBOX_BYTES})) {\n    $rotated = $target + '.rotated-' + ([DateTime]::UtcNow.ToString('yyyyMMddHHmmssffff')) + '-' + $PID\n    Move-Item -LiteralPath $target -Destination $rotated -ErrorAction SilentlyContinue\n  }\n  $utf8 = New-Object System.Text.UTF8Encoding($false)\n  [System.IO.File]::AppendAllText($target, $line + [Environment]::NewLine, $utf8)\n  $parts = @()\n  if ($null -ne $data.rate_limits.five_hour.used_percentage) { $parts += ('5h: {0:N0}%' -f $data.rate_limits.five_hour.used_percentage) }\n  if ($null -ne $data.rate_limits.seven_day.used_percentage) { $parts += ('7d: {0:N0}%' -f $data.rate_limits.seven_day.used_percentage) }\n  $fable = $data.rate_limits.PSObject.Properties | Where-Object { $_.Name -match 'fable' } | Select-Object -First 1\n  if ($fable) { $parts += ('Fable: {0:N0}%' -f $fable.Value.used_percentage) }\n  $modelLabel = if ($data.model.display_name) { $data.model.display_name } else { 'Claude' }\n  if ($parts.Count -gt 0) { Write-Output ('[{0}] | {1}' -f $modelLabel, ($parts -join ' ')) } else { Write-Output ('[{0}]' -f $modelLabel) }\n} catch {\n  Write-Output '[Claude]'\n}\n`;
}

// Claude Code runs the helper with Windows PowerShell 5.1, which reads a
// script without a byte-order mark in the ANSI code page: a profile folder
// with any non-ASCII character (José, or O’Brien with a typographic
// apostrophe) became a different path. With the mark it reads UTF-8.
/**
 * @param {string} helperPath
 * @param {string} inboxPath
 */
function writeHelperScript(helperPath, inboxPath) {
  fs.writeFileSync(helperPath, `\uFEFF${makeHelperScript(inboxPath)}`, 'utf8');
}

/**
 * @param {string} helperPath
 * @param {string} inboxPath
 */
function updateManagedHelper(helperPath, inboxPath) {
  if (!fs.existsSync(helperPath)) return false;
  try {
    const current = fs.readFileSync(helperPath, 'utf8');
    if (current.includes(HELPER_VERSION)) return false;
    if (!current.includes('ai_usage_captured_at') || !current.includes('ai-usage')) return false;
    writeHelperScript(helperPath, inboxPath);
    return true;
  } catch {
    return false;
  }
}

// The configuration folder the transcript scan reads, so the helper is
// installed, found and removed in the settings Claude Code actually uses when
// CLAUDE_CONFIG_DIR relocates them.
function helperPaths() {
  const claudeDirectory = providerHome('CLAUDE_CONFIG_DIR', '.claude');
  if (!claudeDirectory) throw new Error('Windows user profile was not found.');
  return {
    claudeDirectory,
    settingsPath: path.join(claudeDirectory, 'settings.json'),
    helperPath: path.join(claudeDirectory, 'ai-usage-statusline.ps1'),
    previousStatusLinePath: path.join(claudeDirectory, 'ai-usage-previous-statusline.json'),
  };
}

/**
 * @param {any} statusLine The `statusLine` of Claude Code's settings, whatever it holds.
 * @param {string | null | undefined} helperPath
 */
function isManagedStatusLine(statusLine, helperPath) {
  if (statusLine?.type !== 'command' || typeof helperPath !== 'string' || !helperPath) return false;
  const command = String(statusLine.command || '');
  const match = command.match(/(?:^|\s)-File\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  const target = match?.[1] || match?.[2] || match?.[3];
  if (!target) return false;
  // Windows paths are case-insensitive. Exact target ownership matters: a
  // user's unrelated script may legitimately have the same basename.
  return path.resolve(target).toLowerCase() === path.resolve(helperPath).toLowerCase();
}

function isClaudeHelperInstalled() {
  const { settingsPath, helperPath } = helperPaths();
  return fs.existsSync(helperPath) && isManagedStatusLine(readClaudeSettings(settingsPath).statusLine, helperPath);
}

// Enabling and disabling the helper both back up Claude's settings first, but
// an unchanged file needs no second copy: without this, every click left
// another timestamped backup in .claude for ever. The comparison and the copy
// are both byte-exact — decoding as UTF-8 would mangle a settings file written
// in another encoding and destroy the only pristine copy at the same time.
/** @param {string} settingsPath */
function backupClaudeSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) return null;
  const current = fs.readFileSync(settingsPath);
  const directory = path.dirname(settingsPath);
  const prefix = `${path.basename(settingsPath)}.ai-usage-backup-`;
  /** @type {string[]} */
  let existing = [];
  try {
    existing = fs.readdirSync(directory).filter((name) => name.startsWith(prefix));
  } catch { /* The directory is created moments earlier; a new backup is fine. */ }
  for (const name of existing) {
    try {
      if (fs.readFileSync(path.join(directory, name)).equals(current)) return path.join(directory, name);
    } catch { /* An unreadable old backup must not block a new one. */ }
  }
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  // Two changes inside one millisecond must not overwrite each other's backup.
  let backupPath = `${settingsPath}.ai-usage-backup-${stamp}`;
  for (let suffix = 2; fs.existsSync(backupPath); suffix += 1) {
    backupPath = `${settingsPath}.ai-usage-backup-${stamp}-${suffix}`;
  }
  fs.copyFileSync(settingsPath, backupPath);
  return backupPath;
}

// Claude's settings.json is written by other tools too. A UTF-8 BOM is legal
// there and common from PowerShell, but JSON.parse rejects it — and an
// unreadable settings file must never be silently replaced with an empty one.
/**
 * @param {string} settingsPath
 * @returns {Record<string, any>} Claude Code's settings, which belong to it and to the user.
 */
function readClaudeSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) return {};
  const raw = fs.readFileSync(settingsPath);
  const bytes = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  const text = bytes.toString('utf8');
  const unreadable = new Error(`Claude's settings file could not be read: ${settingsPath}. Fix or move that file, then try again.`);
  // Decoding a file that is not valid UTF-8 substitutes U+FFFD, which is a
  // legal JSON string character — so the parse would succeed and we would
  // write the damage back. Round-tripping the bytes catches that first.
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw unreadable;
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw unreadable;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw unreadable;
  return parsed;
}

/**
 * @param {string} previousStatusLinePath
 * @param {string} helperPath
 * @returns {Record<string, any> | null}
 */
function readPreviousStatusLine(previousStatusLinePath, helperPath) {
  if (!fs.existsSync(previousStatusLinePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(previousStatusLinePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // Never hand back our own command as though it were the user's.
    return isManagedStatusLine(parsed, helperPath) ? null : parsed;
  } catch {
    return null;
  }
}

/** @param {string} inboxPath */
function installClaudeHelper(inboxPath) {
  const { claudeDirectory, settingsPath, helperPath, previousStatusLinePath } = helperPaths();
  fs.mkdirSync(claudeDirectory, { recursive: true });
  // Back up before reading, so a file we then refuse to touch is preserved too.
  backupClaudeSettings(settingsPath);
  const settings = readClaudeSettings(settingsPath);
  if (settings.statusLine && !isManagedStatusLine(settings.statusLine, helperPath)) {
    fs.writeFileSync(previousStatusLinePath, `${JSON.stringify(settings.statusLine, null, 2)}\n`, 'utf8');
  } else if (!settings.statusLine && fs.existsSync(previousStatusLinePath)) {
    // Nothing to preserve now means the preserved copy is stale: the user
    // removed their status line by hand since it was taken. Keeping it would
    // let a later disable resurrect a command they deliberately deleted.
    fs.unlinkSync(previousStatusLinePath);
  }
  delete settings.aiUsagePreviousStatusLine;
  writeHelperScript(helperPath, inboxPath);
  settings.statusLine = {
    type: 'command',
    command: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${helperPath}"`,
    padding: 1,
    refreshInterval: 60,
  };
  writeFileAtomically(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return { helperPath, settingsPath, previousStatusLinePreserved: fs.existsSync(previousStatusLinePath), restartRequired: true };
}

// The helper takes over a global Claude Code setting, so there has to be a way
// back out. A status line the user has since pointed elsewhere is left alone —
// and so is the helper script, because some other scope may still invoke it:
// only what this app installed is ours to remove. Settings are restored before
// the script is deleted, so a failure can never leave Claude pointing at a file
// that is gone, and a script that cannot be deleted is reported, not thrown.
function uninstallClaudeHelper() {
  const { settingsPath, helperPath, previousStatusLinePath } = helperPaths();
  const settings = readClaudeSettings(settingsPath);
  const managed = isManagedStatusLine(settings.statusLine, helperPath);
  let restoredPreviousStatusLine = false;
  let statusLineRemoved = false;
  let helperScriptRemoved = false;
  if (!managed) {
    return { helperPath, settingsPath, managed, restoredPreviousStatusLine, statusLineRemoved, helperScriptRemoved, restartRequired: false };
  }
  backupClaudeSettings(settingsPath);
  const previous = readPreviousStatusLine(previousStatusLinePath, helperPath);
  if (previous) {
    settings.statusLine = previous;
    restoredPreviousStatusLine = true;
  } else {
    delete settings.statusLine;
    statusLineRemoved = true;
  }
  writeFileAtomically(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  // The preserved copy is only discarded once it has been handed back.
  if (restoredPreviousStatusLine && fs.existsSync(previousStatusLinePath)) fs.unlinkSync(previousStatusLinePath);
  try {
    if (fs.existsSync(helperPath)) fs.unlinkSync(helperPath);
    helperScriptRemoved = true;
  } catch { /* Locked by a running status line or a scanner; settings are already safe. */ }
  return { helperPath, settingsPath, managed, restoredPreviousStatusLine, statusLineRemoved, helperScriptRemoved, restartRequired: true };
}

module.exports = {
  helperPaths,
  installClaudeHelper,
  isClaudeHelperInstalled,
  makeHelperScript,
  readClaudeSettings,
  uninstallClaudeHelper,
  updateManagedHelper,
};

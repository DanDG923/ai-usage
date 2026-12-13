import { FABLE, PROVIDERS, allowanceHost, visibilitySettingFor } from './providers.mjs';
import { selectDisplayedWindows } from './quota-selection.mjs';

export { ordinaryInputTokens, promptTokenCount } from './providers.mjs';

export function subscriptionVisible(settings, providerId) {
  return settings?.[visibilitySettingFor(providerId)] !== false;
}

// The subscriptions the dashboard, tray and notifications all reason about,
// in display order: snapshot quota key, source-health id, and label. A view
// of the provider registry in the shape this module has always exported.
export const SOURCES = PROVIDERS.map((provider) => ({ id: provider.snapshotKey, healthId: provider.id, label: provider.label }));

const ACTIONABLE_STATES = ['critical', 'risk', 'watch'];
const KNOWN_STATES = new Set([...ACTIONABLE_STATES, 'safe', 'unknown']);
const SEVERITY = { unknown: 0, safe: 1, watch: 2, risk: 3, critical: 4 };

// Fable's limit sits inside the Claude weekly pool. When that pool, not the
// Fable limit, is what makes Fable's forecast worse than its own would be,
// the cause is the Claude weekly window: one event, reported once, on Claude,
// with Fable named as included. A Fable state from its own limit or its own
// pace stays a Fable entry.
export function poolDrivenBucket(window) {
  const pool = window?.sharedPool;
  if (pool?.status !== 'applied' || (pool.bindingAtReset !== 'pool' && !pool.heavyBindsAtReset)) return null;
  const own = KNOWN_STATES.has(pool.cap?.state) ? pool.cap.state : 'unknown';
  return SEVERITY[windowState(window)] > SEVERITY[own] ? pool.pool?.bucketId || null : null;
}

function quotaWindows(quota) {
  if (!quota) return [];
  const windows = Array.isArray(quota.windows) && quota.windows.length ? quota.windows : [quota];
  // Historical buckets remain useful in Details, but only currently active
  // allowance windows can affect burn-rate safety. If every bucket is expired,
  // keep the one the card headlines so the provider stays explicitly unknown.
  const selection = selectDisplayedWindows(windows);
  return selection.active.length ? selection.active : selection.primary ? [selection.primary] : [];
}

function windowState(window) {
  if (!window || window.forecast?.expired) return 'unknown';
  const state = window.forecast?.state;
  return KNOWN_STATES.has(state) ? state : 'unknown';
}

function windowLabel(sourceLabel, window) {
  const bucket = window?.bucketName || window?.bucketId;
  return bucket ? `${sourceLabel} · ${bucket}` : sourceLabel;
}

function unique(values) {
  return [...new Set(values)];
}

function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function providerNames(labels) {
  return unique(labels.map((label) => String(label).split(' · ')[0].trim()));
}

function forecastReasons(state, forecast = {}, paceRiskThreshold = 1.2) {
  if (state === 'critical') return ['expected-exhaustion'];
  if (state === 'watch') return ['watch'];
  if (state !== 'risk') return [];
  const reasons = [];
  const heavyExhausts = Boolean(forecast.heavyExhaustsAt)
    || (Number.isFinite(forecast.heavyRemaining) && forecast.heavyRemaining <= 0);
  if (heavyExhausts) reasons.push('heavy-exhaustion');
  if ((Number.isFinite(forecast.paceRatio) && forecast.paceRatio > paceRiskThreshold) || !reasons.length) reasons.push('pace');
  return reasons;
}

function actionableLabel(state, affected, reason, details, assessed) {
  if (reason === 'mixed') return `${details.length} ${details.length === 1 ? 'allowance needs' : 'allowances need'} attention`;
  const only = details.length === 1 ? details[0] : null;
  const sameSourceWindows = only ? assessed.filter((entry) => entry.sourceId === only.sourceId).length : 0;
  const names = only && sameSourceWindows > 1
    ? [`${only.sourceLabel} ${only.bucketName || only.bucketId}`]
    : providerNames(affected);
  const subject = joinNames(names);
  const plural = names.length > 1;
  if (state === 'critical') {
    return `${subject} ${plural ? 'will reach their limits' : 'will reach its limit'} before reset`;
  }
  if (reason === 'heavy-exhaustion') {
    return `${subject} could reach ${plural ? 'their limits' : 'its limit'} under heavier usage`;
  }
  if (state === 'risk') {
    return `${subject} ${plural ? 'are' : 'is'} above ${plural ? 'their' : 'its'} safe pace`;
  }
  return `${subject} ${plural ? 'are' : 'is'} running warm`;
}

export function freshnessLimitHours(window) {
  const minutes = Number(window?.windowMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return 24;
  // Short windows need proportionally recent evidence. Weekly windows can
  // tolerate an overnight gap, but never a multi-day silent collector.
  return Math.min(24, Math.max(0.5, (minutes / 60) * 0.2));
}

export function evidenceNeedsRefresh(window) {
  const staleHours = Number(window?.forecast?.staleHours);
  return Number.isFinite(staleHours) && staleHours > freshnessLimitHours(window);
}

// Whether a pool-driven Fable window folds into this Claude window: the same
// weekly bucket, at least as severe. Shared with the Overview's attention list.
export function foldsInto(fableWindow, claudeWindow) {
  const bucket = poolDrivenBucket(fableWindow);
  return Boolean(bucket && claudeWindow?.bucketId === bucket
    && SEVERITY[windowState(claudeWindow)] >= SEVERITY[windowState(fableWindow)]);
}

// Whether a Fable figure depends on the Claude weekly limit: the week caps it
// now, on the expected path to the reset, or on the heavier one.
export function dependsOnClaudeWeekly(fableWindow) {
  const pool = fableWindow?.sharedPool;
  return pool?.status === 'applied'
    && (pool.binding === 'pool' || pool.bindingAtReset === 'pool' || Boolean(pool.heavyBindsAtReset));
}

// The Claude weekly window a Fable figure follows, when Fable depends on it
// and its own reading needs a Refresh: Fable's figure is then no fresher.
export function stalePoolWindow(fableWindow, claudeQuota) {
  const pool = fableWindow?.sharedPool;
  if (!dependsOnClaudeWeekly(fableWindow)) return null;
  const window = quotaWindows(claudeQuota).find((entry) => entry.bucketId === pool.pool?.bucketId);
  return window && !window.forecast?.expired && evidenceNeedsRefresh(window) ? window : null;
}

export function buildDashboardVerdict(snapshot = {}) {
  const quotas = snapshot.quotas || {};
  const sourceHealth = new Map((snapshot.sources || []).map((source) => [source.id, source]));
  const assessed = [];
  const missing = [];
  const staleSources = [];

  for (const provider of PROVIDERS) {
    const sourceId = provider.snapshotKey;
    if (!subscriptionVisible(snapshot.settings, sourceId)) continue;
    const windows = quotaWindows(quotas[sourceId]);
    if (!windows.length) {
      // A plan without a Fable allowance has no Fable window to wait for.
      if (provider === FABLE && snapshot.fableApplies === false) continue;
      missing.push(provider.label);
      continue;
    }
    // The provider whose weekly pool this one sits inside: Claude, for Fable.
    const poolHost = allowanceHost(provider)?.snapshotKey ?? null;
    for (const window of windows) {
      assessed.push({
        sourceId,
        sourceLabel: provider.label,
        bucketId: window.bucketId || '',
        bucketName: window.bucketName || window.bucketId || '',
        state: windowState(window),
        label: windowLabel(provider.label, window),
        forecast: window.forecast,
        poolHost,
        poolBucket: poolHost ? poolDrivenBucket(window) : null,
      });
      const health = sourceHealth.get(provider.id);
      if (['error', 'stale', 'degraded'].includes(health?.status) || evidenceNeedsRefresh(window)
        || (poolHost && stalePoolWindow(window, quotas[poolHost]))) {
        staleSources.push(provider.label);
      }
    }
  }

  if (!assessed.length && !missing.length) {
    return { state: 'unknown', reason: null, label: 'No subscriptions shown', windowsChecked: 0, affected: [], details: [] };
  }

  // A pool-driven Fable entry folds into the Claude weekly entry it follows,
  // which is always at least as severe: Fable then has twice Claude's room,
  // and runs out at the same instant.
  const includes = new Map();
  const considered = assessed.filter((entry) => {
    if (!entry.poolBucket) return true;
    const host = assessed.find((other) => other.sourceId === entry.poolHost && other.bucketId === entry.poolBucket);
    if (!host || SEVERITY[host.state] < SEVERITY[entry.state]) return true;
    includes.set(host, [...(includes.get(host) || []), entry.sourceLabel]);
    return false;
  });

  const actionable = ACTIONABLE_STATES.find((state) => considered.some((entry) => entry.state === state));
  if (actionable) {
    const affectedEntries = considered.filter((entry) => entry.state === actionable);
    const affected = unique(affectedEntries.map((entry) => entry.label));
    const details = affectedEntries.map((entry) => ({
      sourceId: entry.sourceId,
      sourceLabel: entry.sourceLabel,
      bucketId: entry.bucketId,
      bucketName: entry.bucketName,
      state: entry.state,
      reasons: forecastReasons(entry.state, entry.forecast, snapshot.settings?.paceRiskThreshold ?? 1.2),
      expectedRemaining: Number.isFinite(entry.forecast?.expectedRemaining) ? entry.forecast.expectedRemaining : null,
      heavyRemaining: Number.isFinite(entry.forecast?.heavyRemaining) ? entry.forecast.heavyRemaining : null,
      exhaustsAt: entry.forecast?.exhaustsAt || null,
      heavyExhaustsAt: entry.forecast?.heavyExhaustsAt || null,
      paceRatio: Number.isFinite(entry.forecast?.paceRatio) ? entry.forecast.paceRatio : 0,
      ...(includes.has(entry) ? { includes: unique(includes.get(entry)) } : {}),
    }));
    const reasons = unique(details.flatMap((entry) => entry.reasons));
    const reason = reasons.length === 1 || details.length === 1 ? reasons[0] : 'mixed';
    const included = unique(details.flatMap((entry) => entry.includes || []));
    return {
      state: actionable,
      reason,
      label: `${actionableLabel(actionable, affected, reason, details, considered)}${included.length ? `, ${joinNames(included)} included` : ''}`,
      windowsChecked: assessed.length,
      affected,
      details,
    };
  }

  const unknown = unique([
    ...missing,
    ...assessed.filter((entry) => entry.state === 'unknown').map((entry) => entry.label),
  ]);
  if (unknown.length) {
    return {
      state: 'unknown',
      reason: null,
      label: `Usage status needs data: ${unknown.join(', ')}`,
      windowsChecked: assessed.length,
      affected: unknown,
      details: [],
    };
  }

  const needsCurrentData = unique(staleSources);
  if (needsCurrentData.length) {
    return {
      state: 'unknown',
      reason: null,
      label: `Allowance check needs current data: ${needsCurrentData.join(', ')}`,
      windowsChecked: assessed.length,
      affected: needsCurrentData,
      details: [],
    };
  }

  return {
    state: 'safe',
    reason: null,
    label: 'All allowances on track',
    windowsChecked: assessed.length,
    affected: [],
    details: [],
  };
}

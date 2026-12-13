'use strict';

// API-equivalent cost analytics over the usage ledger: period totals,
// session and task pages, the CSV export and the Fable version split.

/** @typedef {import('../../src/types').CostAnalytics} CostAnalytics */
/** @typedef {{ sessions: import('../../src/types').SessionCost[], tasks: import('../../src/types').TaskCost[], costs: CostAnalytics }} Analytics One period's ledger, as cached. */
/** @typedef {import('../../src/types').DailyUsage} DailyUsage */
/** @typedef {import('../../src/types').FableActivity} FableActivity */
/** @typedef {import('../../src/types').SessionPage} SessionPage */
/** @typedef {import('../../src/types').TaskPage} TaskPage */
/** @typedef {import('../../src/types').Settings} Settings */
/** @typedef {import('../../src/types').SessionPageOptions} SessionPageOptions */
/** @typedef {CostAnalytics['byModel'][number]} ModelCost */
/** @typedef {import('../types').UsageEventRow} UsageEventRow */
/** @typedef {import('../types').IsoTime} IsoTime */
/** @typedef {import('../types').Ms} Ms */
/**
 * What analytics reads from the ledger: one session's requests of one model
 * within a quarter hour and a long-context tier, summed, with the metadata
 * that attributes them to a task or agent.
 * @typedef {object} UsageGroup
 * @property {string} event_key The first of the group's event keys.
 * @property {string} source_id
 * @property {string | null} session_id
 * @property {string | null} model
 * @property {string | null} project
 * @property {string} metadata_json
 * @property {IsoTime} first_occurred_at
 * @property {IsoTime} occurred_at The latest request of the group.
 * @property {number} event_count
 * @property {number} contextTier
 * @property {number} input_tokens
 * @property {number} cached_input_tokens
 * @property {number} cache_write_input_tokens
 * @property {number} cache_write_5m_input_tokens
 * @property {number} cache_write_1h_input_tokens
 * @property {number} output_tokens
 * @property {number} reasoning_output_tokens
 */
/**
 * One model's totals while a period is added up, in US dollars.
 * @typedef {object} ModelTotals
 * @property {string} sourceId
 * @property {string} model
 * @property {number} inputTokens
 * @property {number} cachedInputTokens
 * @property {number} cacheWriteInputTokens
 * @property {number} cacheWrite5mInputTokens
 * @property {number} cacheWrite1hInputTokens
 * @property {number} outputTokens
 * @property {number} reasoningOutputTokens
 * @property {number} [correction]
 * @property {number} costUsd
 * @property {{ input: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number, output: number }} breakdownUsd
 * @property {number} coveredTokens
 * @property {number} totalTokens
 */
/**
 * One Fable version's requests and tokens in the current Fable window.
 * @typedef {{
 *   model: string | null, requests: number, input_tokens: number, cached_input_tokens: number,
 *   cache_write_input_tokens: number, cache_write_5m_input_tokens: number, cache_write_1h_input_tokens: number,
 *   output_tokens: number,
 * }} FableModelUsage
 */
/**
 * @typedef {{ project: string | null, costUsd: number, totalTokens: number, coveredTokens: number, sessions: Set<string>, sources: Set<string>, lastActivity: IsoTime }} ProjectTotals
 */
/**
 * @typedef {{ sourceId: string, sessionId: string, model: string, project: string | null, occurredAt: IsoTime, totalTokens: number, costUsd: number, correction?: number, coveredTokens: number }} SessionTotals
 */

const { periodStart } = require('../time.cjs');
const { TaskUsage } = require('../task-usage.cjs');
const { CLAUDE, CODEX, promptTokenCount, providerById } = require('../providers.mjs');
const { DAY_MS, iso, round, money, addUsd, dateKey, createLocalPartsLookup, WEEKDAY_INDEX } = require('./shared.cjs');
const { CONTEXT_TIER_SQL } = require('./pricing.cjs');

// About a megabyte of ledger CSV is written at a time.
const CSV_BATCH_CHARS = 1 << 20;

// Analytics groups usage by the metadata that attributes it to a task or
// agent. Per-request fields such as Claude's requestId are unique to every
// event, so grouping on them would keep one aggregate row per request.
const ATTRIBUTION_METADATA = `CASE WHEN json_valid(metadata_json)
  THEN json_remove(metadata_json, '$.requestId', '$.entrypoint', '$.sidechain', '$.effort')
  ELSE metadata_json END`;

/**
 * @param {import('../store.cjs').Store} store
 * @param {number} [days]
 * @param {Settings} [settings]
 * @param {Ms} [nowMs]
 * @returns {CostAnalytics}
 */
function getCostAnalytics(store, days = 30, settings = store.getSettings(), nowMs = Date.now()) {
  return store.getAnalytics(days, settings, nowMs).costs;
}

/**
 * @param {import('../store.cjs').Store} store
 * @returns {number}
 */
function analyticsRevision(store) {
  return /** @type {{ revision: number }} */ (store.prepare("SELECT COALESCE(SUM(revision), 0) AS revision FROM analytics_revisions WHERE domain IN ('usage', 'price')")
    .get()).revision;
}

/**
 * @param {import('../store.cjs').Store} store
 * @param {number} days
 * @param {Settings} settings
 * @param {Ms} nowMs
 * @returns {Analytics}
 */
function getAnalytics(store, days, settings, nowMs) {
  // Cache the ledger separately from the time-sensitive forecast snapshot.
  // SQLite tracks both writes on this connection and collector-process commits.
  // Never cache transactional reads: a rollback must not preserve their totals.
  // On the two casts below: withPriceCache returns what its callback returns.
  if (store.db.isTransaction) return /** @type {Analytics} */ (store.withPriceCache(() => store.buildAnalytics(days, settings, nowMs)));
  const revision = store.analyticsRevision();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const key = JSON.stringify([days, settings.currency, settings.usdToCurrency, timeZone]);
  const cached = store.costAnalyticsCache.get(key);
  if (cached && cached.revision === revision && nowMs >= cached.at && nowMs < cached.expiresAt) {
    store.costAnalyticsCache.delete(key);
    store.costAnalyticsCache.set(key, cached);
    return cached.value;
  }
  const nextEvent = /** @type {{ occurred_at: IsoTime } | undefined} */ (
    store.prepare('SELECT occurred_at FROM usage_events WHERE occurred_at > ? ORDER BY occurred_at ASC LIMIT 1')
    .get(iso(nowMs)));
  const value = /** @type {Analytics} */ (store.withPriceCache(() => store.buildAnalytics(days, settings, nowMs)));
  // The period starts at a local midnight, so it moves only when the day
  // changes; a future-dated record enters at its timestamp. Clock rollback
  // also forces a read.
  const expiresAt = Math.min(periodStart(0, nowMs), nextEvent ? Date.parse(nextEvent.occurred_at) : Infinity);
  store.costAnalyticsCache.delete(key);
  store.costAnalyticsCache.set(key, { at: nowMs, expiresAt, revision, value });
  if (store.costAnalyticsCache.size > 4) store.costAnalyticsCache.delete(store.costAnalyticsCache.keys().next().value);
  return value;
}

/**
 * @param {import('../store.cjs').Store} store
 * @param {number} days
 * @param {Settings} settings
 * @param {Ms} nowMs
 * @returns {CostAnalytics}
 */
function buildCostAnalytics(store, days, settings, nowMs) {
  return store.buildAnalytics(days, settings, nowMs).costs;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
const boundedInteger = (value, fallback, min, max) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
};

/** @param {number} days @param {number} pageSize @param {string} query */
function pageOptions(days, pageSize, query) {
  const period = boundedInteger(days, 30, 1, 365);
  const size = boundedInteger(pageSize, 20, 1, 100);
  const needle = typeof query === 'string' ? query.trim().slice(0, 500).toLowerCase() : '';
  return { period, size, needle };
}

// All session aggregates stay in the same bounded, privately held cache as
// their period's costs. Snapshots expose only eight highlights; paginated
// requests search the complete ledger without re-costing it for each page.
/**
 * @param {import('../store.cjs').Store} store
 * @param {Partial<SessionPageOptions>} [options]
 * @param {Ms} [nowMs]
 * @returns {SessionPage}
 */
function getSessionPage(store, { days = 30, query = '', page = 1, pageSize = 20 } = {}, nowMs = Date.now()) {
  const { period, size, needle } = pageOptions(days, pageSize, query);
  const sessions = store.getAnalytics(period, store.getSettings(), nowMs).sessions;
  const matches = needle ? sessions.filter((row) => [row.sourceId,
    providerById(row.sourceId)?.label, row.project, row.sessionId, row.model]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))) : sessions;
  const total = matches.length;
  const totalPages = Math.ceil(total / size);
  const selectedPage = boundedInteger(page, 1, 1, Math.max(1, totalPages));
  return { rows: matches.slice((selectedPage - 1) * size, selectedPage * size), total,
    page: selectedPage, pageSize: size, totalPages };
}

/**
 * @param {import('../store.cjs').Store} store
 * @param {Partial<SessionPageOptions>} [options]
 * @param {Ms} [nowMs]
 * @returns {TaskPage}
 */
function getTaskPage(store, { days = 30, query = '', page = 1, pageSize = 20 } = {}, nowMs = Date.now()) {
  const { period, size, needle } = pageOptions(days, pageSize, query);
  const sessions = store.getAnalytics(period, store.getSettings(), nowMs).tasks;
  const matches = needle ? sessions.filter((row) => [row.sourceId,
    providerById(row.sourceId)?.label, row.project, row.sessionId, row.taskId,
    ...row.agents.flatMap((agent) => [agent.agentId, agent.agentName, agent.agentRole, agent.model])]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))) : sessions;
  const total = matches.length;
  const totalPages = Math.ceil(total / size);
  const selectedPage = boundedInteger(page, 1, 1, Math.max(1, totalPages));
  return { rows: matches.slice((selectedPage - 1) * size, selectedPage * size), total,
    page: selectedPage, pageSize: size, totalPages };
}

/** @typedef {Pick<UsageGroup, 'source_id' | 'model' | 'contextTier' | 'input_tokens' | 'cached_input_tokens' | 'cache_write_input_tokens' | 'cache_write_5m_input_tokens' | 'cache_write_1h_input_tokens' | 'output_tokens' | 'reasoning_output_tokens'>} Tier */

const TOKEN_SUMS = `SUM(input_tokens) AS input_tokens, SUM(cached_input_tokens) AS cached_input_tokens,
          SUM(cache_write_input_tokens) AS cache_write_input_tokens,
          SUM(CASE WHEN cache_write_5m_input_tokens + cache_write_1h_input_tokens = 0 THEN cache_write_input_tokens ELSE cache_write_5m_input_tokens END) AS cache_write_5m_input_tokens,
          SUM(cache_write_1h_input_tokens) AS cache_write_1h_input_tokens,
          SUM(output_tokens) AS output_tokens, SUM(reasoning_output_tokens) AS reasoning_output_tokens`;

/** @param {Tier} event */
function tokensOf(event) {
  return promptTokenCount(event.source_id, event.input_tokens, event.cached_input_tokens, event.cache_write_input_tokens)
    + event.output_tokens;
}

// Keep integer token counts until the final pricing step. Neither session
// boundaries nor the number of days should change rounding at half a cent.
/** @param {Map<string, Tier>} tiers @param {Tier} row */
function addTier(tiers, row) {
  const key = row.source_id + '|' + row.contextTier + '|' + (row.model == null ? '-' : '+' + row.model);
  const prev = tiers.get(key);
  if (!prev) {
    tiers.set(key, {
      source_id: row.source_id, model: row.model, contextTier: row.contextTier,
      input_tokens: row.input_tokens, cached_input_tokens: row.cached_input_tokens,
      cache_write_input_tokens: row.cache_write_input_tokens,
      cache_write_5m_input_tokens: row.cache_write_5m_input_tokens,
      cache_write_1h_input_tokens: row.cache_write_1h_input_tokens,
      output_tokens: row.output_tokens, reasoning_output_tokens: row.reasoning_output_tokens,
    });
    return;
  }
  prev.input_tokens += row.input_tokens;
  prev.cached_input_tokens += row.cached_input_tokens;
  prev.cache_write_input_tokens += row.cache_write_input_tokens;
  prev.cache_write_5m_input_tokens += row.cache_write_5m_input_tokens;
  prev.cache_write_1h_input_tokens += row.cache_write_1h_input_tokens;
  prev.output_tokens += row.output_tokens;
  prev.reasoning_output_tokens += row.reasoning_output_tokens;
}

/** @param {import('../store.cjs').Store} store @param {Map<string, Tier>} tiers */
function priceTiers(store, tiers) {
  // Fixed order for the dashboard and the smaller clipboard query.
  return [...tiers.keys()].sort().map((key) => {
    const event = /** @type {Tier} */ (tiers.get(key));
    return { event, cost: store.calculateCost(event), eventTokens: tokensOf(event) };
  });
}

/** @param {import('../store.cjs').Store} store @param {number} days @param {Settings} settings @param {Ms} nowMs */
function summaryCosts(store, days, settings, nowMs) {
  const tiers = new Map();
  for (const event of /** @type {Iterable<Tier>} */ (store.prepare(`SELECT source_id, model,
      ${CONTEXT_TIER_SQL} AS contextTier, ${TOKEN_SUMS}
      FROM usage_events WHERE occurred_at >= ? AND occurred_at <= ?
      GROUP BY source_id, model, contextTier`).iterate(iso(periodStart(days, nowMs)), iso(nowMs)))) {
    addTier(tiers, event);
  }
  const total = { costUsd: 0 };
  let isLowerBound = false;
  store.withPriceCache(() => {
    for (const { cost, eventTokens } of priceTiers(store, tiers)) {
      addUsd(total, cost.actualUsd);
      if (!cost.covered && eventTokens > 0) isLowerBound = true;
    }
  });
  return { periodDays: days, currency: settings.currency, actual: money(total.costUsd, settings.usdToCurrency || 1), isLowerBound };
}

/** @param {import('../store.cjs').Store} store @param {IsoTime} since @param {IsoTime} until @param {string} timeZone
 * @returns {Generator<ReturnType<typeof aggregateDay>>} */
function* analyticsDays(store, since, until, timeZone) {
  const revisions = new Map(/** @type {{ day: string, revision: number }[]} */ (
    store.prepare('SELECT day, revision FROM analytics_day_revisions WHERE day >= ? AND day <= ?')
    .all(since.slice(0, 10), until.slice(0, 10))).map((row) => [row.day, row.revision]));
  const price = /** @type {{ revision: number } | undefined} */ (
    store.prepare("SELECT revision FROM analytics_revisions WHERE domain = 'price'").get())?.revision;
  const end = Date.parse(until);
  const start = Date.parse(`${since.slice(0, 10)}T00:00:00.000Z`);
  for (let cursor = start; cursor <= end; cursor += DAY_MS) {
    const day = iso(cursor).slice(0, 10);
    const lower = cursor === start ? since : iso(cursor);
    const upper = iso(Math.min(cursor + DAY_MS - 1, end));
    const revision = revisions.get(day) ?? 0;
    const cached = !store.db.isTransaction ? store.analyticsDayCache.get(day) : null;
    if (cached?.revision === revision && cached.lower === lower && cached.upper === upper
      && cached.price === price && cached.timeZone === timeZone) {
      yield cached.summary;
      continue;
    }
    // Preserve per-request context tiers and legacy cache durations before
    // aggregation. Task metadata stays distinct so parent/agent attribution
    // cannot merge. Counts remain request counts, not aggregate row counts.
    const rows = /** @type {Iterable<UsageGroup>} */ (store.prepare(`SELECT MIN(event_key) AS event_key, source_id, session_id, model, project,
        ${ATTRIBUTION_METADATA} AS metadata_json,
        MIN(occurred_at) AS first_occurred_at, MAX(occurred_at) AS occurred_at, COUNT(*) AS event_count,
        ${CONTEXT_TIER_SQL} AS contextTier,
        ${TOKEN_SUMS}
        FROM usage_events WHERE occurred_at >= ? AND occurred_at <= ?
        GROUP BY source_id, session_id, CASE WHEN session_id IS NULL OR session_id = '' THEN event_key END,
          model, project, ${ATTRIBUTION_METADATA}, substr(occurred_at, 1, 13), CAST(substr(occurred_at, 15, 2) AS INTEGER) / 15, contextTier
        ORDER BY first_occurred_at, occurred_at`).iterate(lower, upper));
    const summary = aggregateDay(store, rows, timeZone);
    if (!store.db.isTransaction) {
      store.analyticsDayCache.set(day, { revision, lower, upper, price, timeZone, summary });
      if (store.analyticsDayCache.size > 367) store.analyticsDayCache.delete(store.analyticsDayCache.keys().next().value);
    }
    yield summary;
  }
}

/** @param {import('../store.cjs').Store} store @param {Iterable<UsageGroup>} events @param {string} timeZone */
function aggregateDay(store, events, timeZone) {
  /** @type {Map<string, Tier>} */
  const tiers = new Map();
  /** @type {Map<string, { date: string, codexUsd: { costUsd: number }, claudeUsd: { costUsd: number } }>} */
  const byDayMap = new Map();
  /** @type {Map<string, ProjectTotals>} */
  const byProjectMap = new Map();
  /** @type {Map<string, SessionTotals>} */
  const sessionMap = new Map();
  const taskUsage = new TaskUsage();
  const activityUsd = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ costUsd: 0 })));
  const localPartsOf = createLocalPartsLookup(timeZone);
  let requestCount = 0;

  for (const event of events) {
    requestCount += event.event_count;
    const cost = store.calculateCost(event);
    addTier(tiers, event);
    const eventTokens = tokensOf(event);
    taskUsage.add(event, cost, eventTokens);

    // The chart and activity grid share one local-time conversion per row.
    const parts = localPartsOf(event.occurred_at);
    const day = `${parts.year}-${parts.month}-${parts.day}`;
    const dayRow = byDayMap.get(day) || { date: day, codexUsd: { costUsd: 0 }, claudeUsd: { costUsd: 0 } };
    addUsd(event.source_id === CODEX.ledgerSource ? dayRow.codexUsd : dayRow.claudeUsd, cost.actualUsd);
    byDayMap.set(day, dayRow);
    addUsd(activityUsd[WEEKDAY_INDEX[parts.weekday] ?? 0][Number(parts.hour) % 24], cost.actualUsd);

    const projectKey = event.project || '';
    const projectRow = byProjectMap.get(projectKey) || {
      project: event.project || null,
      costUsd: 0,
      totalTokens: 0,
      coveredTokens: 0,
      sessions: new Set(),
      sources: new Set(),
      lastActivity: event.occurred_at,
    };
    addUsd(projectRow, cost.actualUsd);
    projectRow.totalTokens += eventTokens;
    if (cost.covered) projectRow.coveredTokens += eventTokens;
    projectRow.sessions.add(`${event.source_id}|${event.session_id || event.event_key}`);
    projectRow.sources.add(event.source_id);
    if (event.occurred_at > projectRow.lastActivity) projectRow.lastActivity = event.occurred_at;
    byProjectMap.set(projectKey, projectRow);

    const sessionKey = `${event.source_id}|${event.session_id || event.event_key}|${event.model || 'Unknown'}`;
    const session = sessionMap.get(sessionKey) || {
      sourceId: event.source_id,
      sessionId: event.session_id || event.event_key,
      model: event.model || 'Unknown',
      project: event.project || null,
      occurredAt: event.occurred_at,
      totalTokens: 0,
      costUsd: 0,
      coveredTokens: 0,
    };
    session.totalTokens += eventTokens;
    addUsd(session, cost.actualUsd);
    if (cost.covered) session.coveredTokens += eventTokens;
    if (event.occurred_at > session.occurredAt) session.occurredAt = event.occurred_at;
    if (!session.project && event.project) session.project = event.project;
    sessionMap.set(sessionKey, session);
  }

  return { tiers, byDayMap, byProjectMap, sessionMap, taskUsage, activityUsd, requestCount };
}

/**
 * @param {import('../store.cjs').Store} store
 * @param {number} days
 * @param {Settings} settings
 * @param {Ms} nowMs
 * @returns {Analytics}
 */
function buildAnalytics(store, days, settings, nowMs) {
  const since = iso(periodStart(days, nowMs));
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { tiers, byDayMap, byProjectMap, sessionMap, taskUsage, activityUsd } = aggregateDay(store, [], timeZone);
  let requestCount = 0;
  for (const day of analyticsDays(store, since, iso(nowMs), timeZone)) {
    requestCount += day.requestCount;
    taskUsage.merge(day.taskUsage);
    for (const row of day.tiers.values()) addTier(tiers, row);
    // A UTC day can overlap two local dates. Merge by the rendered date.
    for (const [date, row] of day.byDayMap) {
      const prev = byDayMap.get(date);
      if (!prev) byDayMap.set(date, { date, codexUsd: { ...row.codexUsd }, claudeUsd: { ...row.claudeUsd } });
      else {
        addUsd(prev.codexUsd, row.codexUsd.costUsd);
        addUsd(prev.claudeUsd, row.claudeUsd.costUsd);
      }
    }
    for (let d = 0; d < 7; d += 1) {
      for (let h = 0; h < 24; h += 1) addUsd(activityUsd[d][h], day.activityUsd[d][h].costUsd);
    }
    for (const [key, row] of day.sessionMap) {
      const prev = sessionMap.get(key);
      if (!prev) sessionMap.set(key, { ...row });
      else {
        addUsd(prev, row.costUsd);
        prev.totalTokens += row.totalTokens;
        prev.coveredTokens += row.coveredTokens;
        prev.occurredAt = row.occurredAt;
        if (!prev.project && row.project) prev.project = row.project;
      }
    }
    for (const [key, row] of day.byProjectMap) {
      const prev = byProjectMap.get(key);
      if (!prev) byProjectMap.set(key, { ...row, sessions: new Set(row.sessions), sources: new Set(row.sources) });
      else {
        addUsd(prev, row.costUsd);
        prev.totalTokens += row.totalTokens;
        prev.coveredTokens += row.coveredTokens;
        prev.lastActivity = row.lastActivity;
        for (const session of row.sessions) prev.sessions.add(session);
        for (const source of row.sources) prev.sources.add(source);
      }
    }
  }
  /** @type {Map<string, ModelTotals>} */
  const byModelMap = new Map();
  /** @type {Map<string, CostAnalytics['unpricedModels'][number]>} */
  const unpricedModelsMap = new Map();
  const actual = { costUsd: 0 };
  const withoutCache = { costUsd: 0 };
  let coveredTokens = 0;
  let totalTokens = 0;
  for (const { event, cost, eventTokens } of priceTiers(store, tiers)) {
    totalTokens += eventTokens;
    if (cost.covered) coveredTokens += eventTokens;
    else if (eventTokens > 0) {
      // Keyed apart from any model actually named "Unknown", which can be priced.
      const unpricedKey = event.model ? `${event.source_id}|${event.model}` : `${event.source_id}|`;
      const unpriced = unpricedModelsMap.get(unpricedKey) || {
        sourceId: event.source_id,
        model: event.model || 'Unknown',
        tokens: 0,
        // Records without a model name: no catalogue price can apply to them.
        ...(event.model ? {} : { unnamed: true }),
      };
      unpriced.tokens += eventTokens;
      unpricedModelsMap.set(unpricedKey, unpriced);
    }
    addUsd(actual, cost.actualUsd);
    addUsd(withoutCache, cost.withoutCacheUsd);
    const key = `${event.source_id}|${event.model || 'Unknown'}`;
    const model = byModelMap.get(key) || {
      sourceId: event.source_id,
      model: event.model || 'Unknown',
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      cacheWrite5mInputTokens: 0,
      cacheWrite1hInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      costUsd: 0,
      breakdownUsd: { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 },
      coveredTokens: 0,
      totalTokens: 0,
    };
    model.inputTokens += Number(event.input_tokens);
    model.cachedInputTokens += Number(event.cached_input_tokens);
    model.cacheWriteInputTokens += Number(event.cache_write_input_tokens);
    // Apply the same legacy TTL fallback as pricing before grouping records.
    const write5m = Number(event.cache_write_5m_input_tokens);
    const write1h = Number(event.cache_write_1h_input_tokens);
    model.cacheWrite5mInputTokens += write5m + write1h === 0 ? Number(event.cache_write_input_tokens) : write5m;
    model.cacheWrite1hInputTokens += Number(event.cache_write_1h_input_tokens);
    model.outputTokens += Number(event.output_tokens);
    model.reasoningOutputTokens += Number(event.reasoning_output_tokens);
    addUsd(model, cost.actualUsd);
    if (cost.breakdownUsd) {
      model.breakdownUsd.input += cost.breakdownUsd.input;
      model.breakdownUsd.cacheRead += cost.breakdownUsd.cacheRead;
      model.breakdownUsd.cacheWrite5m += cost.breakdownUsd.cacheWrite5m;
      model.breakdownUsd.cacheWrite1h += cost.breakdownUsd.cacheWrite1h;
      model.breakdownUsd.output += cost.breakdownUsd.output;
    }
    model.totalTokens += eventTokens;
    if (cost.covered) model.coveredTokens += eventTokens;
    byModelMap.set(key, model);
  }

  const actualUsd = actual.costUsd;
  const withoutCacheUsd = withoutCache.costUsd;
  const rate = Number(settings.usdToCurrency || 1);
  /** @param {number} value */
  const toCurrency = (value) => money(value, rate);
  const byModel = [...byModelMap.values()].map(({ correction: _correction, ...row }) => ({
    ...row,
    totalTokens: row.totalTokens,
    cost: toCurrency(row.costUsd),
    // Keep category precision until display; rounding each event would erase
    // small charges. Price per event before grouping to preserve context tiers.
    // The same five categories as breakdownUsd, each converted.
    costBreakdown: /** @type {NonNullable<ModelCost['costBreakdown']>} */ (
      Object.fromEntries(Object.entries(row.breakdownUsd).map(([key, value]) => [key, value * rate]))),
    costShare: actualUsd > 0 && row.coveredTokens > 0 ? row.costUsd / actualUsd : null,
    coverage: row.totalTokens ? row.coveredTokens / row.totalTokens : 0,
  })).sort((a, b) => b.cost - a.cost);
  const chart = [...byDayMap.values()].map((row) => ({
    date: row.date,
    codex: toCurrency(row.codexUsd.costUsd),
    claude: toCurrency(row.claudeUsd.costUsd),
    // Weekly comparisons must sum before rounding to currency precision.
    unroundedTotal: (row.codexUsd.costUsd + row.claudeUsd.costUsd) * rate,
  }));
  const sessions = [...sessionMap.values()]
    .sort((a, b) => round(b.costUsd - a.costUsd, 8) || b.occurredAt.localeCompare(a.occurredAt)
      || a.sourceId.localeCompare(b.sourceId) || a.sessionId.localeCompare(b.sessionId) || a.model.localeCompare(b.model))
    .map(({ correction: _correction, ...row }) => ({ ...row, cost: toCurrency(row.costUsd), coverage: row.totalTokens ? row.coveredTokens / row.totalTokens : 0 }));
  const byProject = [...byProjectMap.values()]
    .sort((a, b) => round(b.costUsd - a.costUsd, 8) || String(a.project || '').localeCompare(String(b.project || '')))
    .map((row) => ({
      project: row.project,
      cost: toCurrency(row.costUsd),
      totalTokens: row.totalTokens,
      coverage: row.totalTokens ? row.coveredTokens / row.totalTokens : 0,
      sessionCount: row.sessions.size,
      sources: [...row.sources].sort(),
      lastActivity: row.lastActivity,
    }));
  const unpricedModels = [...unpricedModelsMap.values()]
    .sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.model.localeCompare(b.model));
  const isComplete = coveredTokens === totalTokens;

  return {
    sessions,
    tasks: taskUsage.finish(rate),
    costs: {
      periodDays: days,
      currency: settings.currency,
      actual: toCurrency(actualUsd),
      withoutCache: toCurrency(withoutCacheUsd),
      cacheSavings: toCurrency(Math.max(0, withoutCacheUsd - actualUsd)),
      cacheSavingsPercent: withoutCacheUsd > 0 ? Math.max(0, (withoutCacheUsd - actualUsd) / withoutCacheUsd) : 0,
      totalTokens,
      coverage: totalTokens ? coveredTokens / totalTokens : 0,
      isComplete,
      isLowerBound: !isComplete,
      unpricedModels,
      requestCount,
      byModel,
      byProject,
      chart,
      sessions: sessions.slice(0, 8),
      activityGrid: activityUsd.map((row) => row.map((value) => toCurrency(value.costUsd))),
    },
  };
}

// Everything the Details ledger shows, as one CSV a spreadsheet can open.
// Token counts and the current-catalogue equivalent in USD; no prompts. The
// period is the dashboard's: the last N local calendar days. Given `write`,
// text is handed over in batches as the ledger is read, so a long, busy
// period is never held in memory as one string; otherwise it is returned.
/**
 * @param {import('../store.cjs').Store} store
 * @param {number} [days]
 * @param {Ms} [nowMs]
 * @param {((chunk: string) => void) | null} [write]
 */
function exportLedgerCsv(store, days = 90, nowMs = Date.now(), write = /** @type {((chunk: string) => void) | null} */ (null)) {
  const since = iso(periodStart(days, nowMs));
  /** @param {string | number | null} value */
  const escape = (value) => {
    const text = value == null ? '' : String(value);
    // CSV quoting alone does not stop spreadsheet formulas. Guard text at
    // this sink, including prefixes hidden by whitespace/control characters
    // and full-width formula markers, while leaving numeric cells numeric.
    if (typeof value === 'string'
      && (/^[\s\p{Cc}\p{Cf}]*[=+\-@\uff1d\uff0b\uff0d\uff20]/u.test(text)
        || /^\s*[\p{Cc}\p{Cf}]/u.test(text))) {
      return `"'${text.replaceAll('"', '""')}"`;
    }
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const header = ['occurred_at', 'source', 'model', 'project', 'session_id', 'input_tokens', 'cached_input_tokens',
    'cache_write_5m_input_tokens', 'cache_write_1h_input_tokens', 'output_tokens', 'reasoning_output_tokens',
    'api_equivalent_usd', 'priced'];
  /** @type {string[]} */
  const chunks = [];
  const emit = write || ((text) => chunks.push(text));
  let batch = `${header.join(',')}\r\n`;
  let rows = 0;
  store.withPriceCache(() => {
    const events = /** @type {IterableIterator<UsageEventRow>} */ (
      store.prepare('SELECT * FROM usage_events WHERE occurred_at >= ? AND occurred_at <= ? ORDER BY occurred_at ASC')
      .iterate(since, iso(nowMs)));
    for (const event of events) {
      const cost = store.calculateCost(event);
      let cacheWrite5m = Number(event.cache_write_5m_input_tokens || 0);
      const cacheWrite1h = Number(event.cache_write_1h_input_tokens || 0);
      if (cacheWrite5m + cacheWrite1h === 0) cacheWrite5m = Number(event.cache_write_input_tokens || 0);
      batch += `${[
          event.occurred_at, event.source_id, event.model, event.project, event.session_id,
          event.input_tokens, event.cached_input_tokens, cacheWrite5m, cacheWrite1h,
          event.output_tokens, event.reasoning_output_tokens,
          round(cost.actualUsd, 6), cost.covered ? 'yes' : 'no',
        ].map(escape).join(',')}\r\n`;
      rows += 1;
      if (batch.length >= CSV_BATCH_CHARS) {
        emit(batch);
        batch = '';
      }
    }
  });
  emit(batch);
  return write ? { rows, since } : { csv: chunks.join(''), rows, since };
}

/**
 * @param {import('../store.cjs').Store} store
 * @param {number} [days]
 * @param {Ms} [nowMs]
 * @returns {DailyUsage[]}
 */
function getDailyUsage(store, days = 90, nowMs = Date.now()) {
  const since = dateKey(nowMs - days * 24 * 60 * 60 * 1000);
  return /** @type {DailyUsage[]} */ (store.prepare(`
      SELECT source_id AS sourceId, usage_date AS date, tokens
      FROM account_daily_usage
      WHERE usage_date >= ?
      ORDER BY usage_date ASC, source_id ASC
    `).all(since));
}

// Every Fable version draws on one allowance; this splits this device's
// Fable activity in the current Fable window by version, with what those
// tokens are worth at today's API prices. Only tokens and money are split:
// the provider reports one percentage for both.
/**
 * @param {import('../store.cjs').Store} store
 * @param {Pick<import('../../src/types').Quota, 'resetsAt'> | null | undefined} fableQuota The Fable headline window; only its reset is read.
 * @param {Settings} [settings]
 * @param {Ms} [nowMs]
 * @returns {FableActivity}
 */
function getFableActivity(store, fableQuota, settings = store.getSettings(), nowMs = Date.now()) {
  const resetMs = Date.parse(fableQuota?.resetsAt ?? '');
  const throughMs = nowMs;
  const sinceMs = Number.isFinite(resetMs) && resetMs > nowMs ? resetMs - 7 * DAY_MS : nowMs - 7 * DAY_MS;
  const rate = Number(settings.usdToCurrency || 1);
  const since = iso(sinceMs);
  const through = iso(throughMs);
  // Only a provider-defined window has a fixed lower bound. A trailing
  // seven-day fallback may lose events between reads without a write.
  const cacheable = !store.db.isTransaction && resetMs > nowMs;
  const revision = cacheable && /** @type {{ revision: number }} */ (store.prepare(
    "SELECT COALESCE(SUM(revision), 0) AS revision FROM analytics_revisions WHERE domain = 'price' OR (domain = 'usage' AND source_id = 'claude')").get()).revision;
  const key = JSON.stringify([since, revision, rate, settings.currency]);
  const cached = store.fableActivityCache;
  if (cacheable && cached?.key === key && nowMs >= cached.at && nowMs < cached.until) {
    return { ...cached.value, through };
  }
  const rows = /** @type {FableModelUsage[]} */ (store.prepare(`
      SELECT model, COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
        -- A row from before the five-minute/one-hour split counts as five-minute
        -- writes, row by row, as Costs does; summing first would lose it.
        COALESCE(SUM(CASE WHEN cache_write_5m_input_tokens + cache_write_1h_input_tokens = 0
          THEN cache_write_input_tokens ELSE cache_write_5m_input_tokens END), 0) AS cache_write_5m_input_tokens,
        COALESCE(SUM(cache_write_1h_input_tokens), 0) AS cache_write_1h_input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens
      FROM usage_events
      WHERE source_id = 'claude' AND occurred_at >= ? AND occurred_at <= ?
        AND LOWER(COALESCE(model, '')) LIKE '%fable%'
      GROUP BY model
    `).all(since, through));
  const models = rows.map((row) => {
    const cost = store.calculateCost({ ...row, source_id: CLAUDE.ledgerSource });
    return {
      model: String(row.model),
      requests: Number(row.requests || 0),
      totalTokens: Number(row.input_tokens || 0) + Number(row.cached_input_tokens || 0)
        + Number(row.cache_write_input_tokens || 0) + Number(row.output_tokens || 0),
      cacheReadTokens: Number(row.cached_input_tokens || 0),
      cost: round(cost.actualUsd * rate, 4),
      covered: cost.covered,
    };
  }).sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));
  const value = { since, through, currency: settings.currency, models };
  if (cacheable) {
    const next = /** @type {{ occurred_at: string } | undefined} */ (store.prepare(
      "SELECT occurred_at FROM usage_events WHERE source_id = 'claude' AND occurred_at > ? ORDER BY occurred_at LIMIT 1").get(through));
    store.fableActivityCache = { key, at: nowMs, until: next ? Date.parse(next.occurred_at) : resetMs, value };
  }
  return value;
}

module.exports = {
  getCostAnalytics, analyticsRevision, getAnalytics, buildCostAnalytics, getSessionPage, getTaskPage, summaryCosts,
  buildAnalytics, exportLedgerCsv, getDailyUsage, getFableActivity,
};

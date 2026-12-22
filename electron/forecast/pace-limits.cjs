'use strict';

// A burst can enter the forecast through the window average, recent momentum
// and several matching hours at once. Bound the resulting pace, once, using
// independent days of actual spending. The readings and their deltas stay intact.

const { DAY_MS, HOUR_MS, MINUTE_MS, activeHoursBetween } = require('./calendar.cjs');
const { clamp, percentile } = require('./maths.cjs');
const {
  COVERAGE_GAP_MS, MIN_PACE_HISTORY_DAYS, PACE_CONFIRMATION_DAYS, PACE_DEVIATION_MULTIPLE,
  PACE_HISTORY_DAYS, PACE_MIN_EXTRA_POINTS, PACE_RELATIVE_MARGIN,
} = require('./tuning.cjs');

/** @typedef {import('../types').Schedule} Schedule */
/** @typedef {import('./samples.cjs').LearningSample} LearningSample */
/** @typedef {import('./windows.cjs').WindowView} WindowView */
/** @typedef {{ used: number, currentUsed: number, hours: number, fastest: number, lastAt: number, lastStart: number }} DayPart */
/** @typedef {{ end: number, active: DayPart, offSchedule: DayPart }} UsageDay */
/** @typedef {{ rate: number, repeatRate: number, repeatHours: number }} PaceLimit */
/** @typedef {{ active?: PaceLimit, offSchedule?: PaceLimit }} PaceLimits */

// A night belongs to the workday it follows. In particular, a single session
// from 22:00 to 02:00 must not corroborate itself when the date changes.
/** @param {number} at @param {Schedule} schedule */
function workdayStart(at, schedule) {
  const date = new Date(at);
  if (date.getHours() < schedule.startHour) date.setDate(date.getDate() - 1);
  return date.setHours(schedule.startHour, 0, 0, 0);
}

/** @param {number} at @param {number} count */
function daysLater(at, count) {
  const date = new Date(at);
  return date.setDate(date.getDate() + count);
}

/** @param {number} hours */
function dayPart(hours) {
  return { hours, used: 0, currentUsed: 0, fastest: 0, lastAt: -Infinity, lastStart: -Infinity };
}

/**
 * @param {LearningSample[]} samples
 * @param {Schedule} schedule
 * @param {WindowView} view
 * @param {string[]} resetDates Days already handled by the early-reset rule.
 */
function spendingDays(samples, schedule, { evidenceMs, currentCluster }, resetDates) {
  /** @type {Map<number, UsageDay>} */
  const days = new Map();
  const earliest = daysLater(workdayStart(evidenceMs, schedule), -PACE_HISTORY_DAYS);
  const windowStart = currentCluster.rows[0].observedAt;
  for (const sample of samples) {
    if (!sample.changed || !sample.confirmed || sample.observedAt > evidenceMs || sample.observedAt <= earliest) continue;
    if (resetDates.length && sample.dailyDeltas.some(({ day }) => resetDates.includes(day))) continue;
    // Noon to noon also describes one day. A longer gap cannot tell us
    // whether a single burst or several days of use occurred.
    const dayBefore = daysLater(sample.observedAt, -1);
    if (sample.startedAt < dayBefore) continue;
    // A whole day of observed use is complete wherever the poll falls.
    // Otherwise a rise ending on the boundary closes the previous workday.
    let start = sample.startedAt === dayBefore ? dayBefore : workdayStart(sample.observedAt - 1, schedule);
    const key = sample.phase === 'active' ? 'active' : 'offSchedule';
    // On a 24-hour schedule even the workday boundary can fall in the
    // middle of a session. Keep linked rises together across that boundary.
    if (sample.observedAt - start <= COVERAGE_GAP_MS) {
      const previous = daysLater(start, -1);
      const prior = days.get(previous)?.[key];
      if (prior && start - prior.lastStart <= COVERAGE_GAP_MS && sample.observedAt - prior.lastAt <= COVERAGE_GAP_MS
        && (prior.lastAt > windowStart) === (sample.observedAt > windowStart)) start = previous;
    }
    let entry = days.get(start);
    if (!entry) {
      const end = daysLater(start, 1);
      const active = activeHoursBetween(start, end, schedule);
      entry = { end, active: dayPart(active), offSchedule: dayPart((end - start) / HOUR_MS - active) };
      days.set(start, entry);
    }
    const part = entry[key];
    part.used += sample.delta;
    part.lastStart = sample.startedAt;
    part.lastAt = sample.observedAt;
    if (sample.observedAt > windowStart) part.currentUsed += sample.delta;
    if (sample.rateEligible) part.fastest = Math.max(part.fastest, sample.rate);
  }
  return [...days.values()];
}

// The heavier path allows a repeat in this window. Give it full strength
// for one day, then let fresh readings without another burst phase it out.
// An idle refresh supplies no new evidence and cannot clear a warning.
/**
 * @param {DayPart[]} parts
 * @param {number} usualUpper
 * @param {number} evidenceMs
 */
function repeatOf(parts, usualUpper, evidenceMs) {
  let repeatRate = 0, repeatHours = 0;
  for (const { currentUsed, hours, lastAt } of parts) {
    if (currentUsed <= usualUpper * hours) continue;
    const fullUntil = daysLater(lastAt, 1);
    const expires = daysLater(lastAt, PACE_CONFIRMATION_DAYS);
    const points = currentUsed * clamp((expires - evidenceMs) / (expires - fullUntil), 0, 1);
    if (points > repeatRate * repeatHours) {
      repeatRate = points / hours;
      repeatHours = hours;
    }
  }
  return { repeatRate, repeatHours };
}

/**
 * @param {UsageDay[]} days
 * @param {'active' | 'offSchedule'} phase
 * @param {number} evidenceMs
 * @param {number} windowUsed
 * @param {number} windowHours
 * @returns {PaceLimit | undefined}
 */
function phaseLimit(days, phase, evidenceMs, windowUsed, windowHours) {
  const comparable = days.filter((day) => day[phase].hours > 0);
  if (comparable.length <= MIN_PACE_HISTORY_DAYS) return;
  /** @param {UsageDay} day */
  const rate = (day) => day[phase].used / day[phase].hours;
  // The candidate cannot set its own baseline. A day in progress can show
  // high consumption already, but cannot establish how quiet a full day is.
  const candidates = comparable.slice(MIN_PACE_HISTORY_DAYS);
  const peak = candidates.reduce((best, day) => rate(day) >= rate(best) ? day : best);
  const history = comparable.filter((day) => day !== peak && day.end <= evidenceMs);
  if (history.length < MIN_PACE_HISTORY_DAYS) return;
  const rates = history.map(rate);
  const typical = percentile(rates, 0.5);
  const typicalHours = percentile(history.map((day) => day[phase].hours), 0.5);
  const deviation = percentile(rates.map((value) => Math.abs(value - typical)), 0.5);
  const margin = Math.max(PACE_MIN_EXTRA_POINTS / typicalHours,
    typical * PACE_RELATIVE_MARGIN, deviation * PACE_DEVIATION_MULTIPLE);
  const usualUpper = typical + margin;
  // A sharp rise can already be projected across the week before its day
  // has spent the full upper amount. Waiting for that much spending would
  // make the balance jump *up* the moment the next point was spent.
  if (!candidates.some((day) => Math.max(rate(day), day[phase].fastest) > usualUpper)) return;

  // The second-highest recent rate is supported by two different workdays.
  // A 30-point day followed by a 7-point day supports 7, never 30.
  const since = daysLater(evidenceMs, -PACE_CONFIRMATION_DAYS);
  const recent = comparable.filter((day) => day[phase].lastAt > since).map(rate).sort((a, b) => b - a);
  // The first reading and long gaps can hide several busy days. Preserve
  // the pace they support on their own. Use at least a day's hours here so
  // one point already used at the first poll is not a sustained high rate.
  // Count points, not the window's pace: it has none until an hour has passed.
  const located = comparable.reduce((sum, day) => sum + day[phase].currentUsed, 0);
  const unlocated = Math.max(0, windowUsed - located);
  const limit = Math.max(usualUpper, recent[1] ?? 0, unlocated / Math.max(windowHours, typicalHours));
  return { rate: limit, ...repeatOf(candidates.map((day) => day[phase]), usualUpper, evidenceMs) };
}

/**
 * @param {LearningSample[]} samples
 * @param {WindowView} view
 * @param {Schedule} schedule
 * @param {import('./anchors.cjs').WindowAnchors} anchors
 * @param {string[]} resetDates
 * @returns {PaceLimits}
 */
function paceLimits(samples, view, schedule, anchors, resetDates) {
  const { current, readings, evidenceMs } = view;
  // Keep the ordinary forecast for estimates and short windows. A burst
  // can be the entire lifetime of a five-hour allowance.
  if (!current.resetEvidence || !current.windowMinutes || current.windowMinutes * MINUTE_MS <= DAY_MS
    || readings.some((row) => row.windowMinutes !== current.windowMinutes
      || row.sourceId !== current.sourceId || row.bucketId !== current.bucketId)) return {};
  const days = spendingDays(samples, schedule, view, resetDates);
  return {
    active: phaseLimit(days, 'active', evidenceMs, anchors.activeUsed, anchors.activeHours),
    offSchedule: phaseLimit(days, 'offSchedule', evidenceMs, anchors.offUsed, anchors.offHours),
  };
}

module.exports = { paceLimits };

// When each platform's post goes out (SOCIAL-19).
//
// Every platform has a rule in PLATFORMS (./platforms.mjs): how long after the
// blog post went live it may post, and, optionally, a window of weekdays and
// local hours to post in. A platform is due once its delay has passed AND the
// run falls inside its window; until then it is "scheduled", which is not an
// error. A late run still posts only inside the window, so a post approved or
// deployed at night waits for the next good slot instead of going out at once.
//
// A draft can override a platform with `not_before:` (an ISO 8601 timestamp),
// which replaces both the delay and the window.
//
// Times are computed in SCHEDULE_TZ with Intl, so daylight-saving changes need
// no special handling. Runs happen every 30 minutes, so a post goes out up to
// half an hour after its slot opens; windows are kept at least an hour wide.
import { PLATFORMS } from './platforms.mjs';

/** The author's time zone; posting windows are in its local time. */
export const SCHEDULE_TZ = 'America/Indiana/Indianapolis';

const STEP_MS = 5 * 60 * 1000;
const HORIZON_MS = 15 * 24 * 60 * 60 * 1000;
const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map();

/** Weekday (1 = Monday) and minutes since local midnight of `date` in `tz`. */
export function localTime(date, tz = SCHEDULE_TZ) {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  }
  const parts = Object.fromEntries(formatters.get(tz).formatToParts(date).map((p) => [p.type, p.value]));
  return { weekday: WEEKDAYS[parts.weekday], minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** Is `date` inside the rule's window (any time, if it has none)? */
export function inWindow(rule, date, tz = SCHEDULE_TZ) {
  if (!rule.days && !rule.hours) return true;
  const { weekday, minutes } = localTime(date, tz);
  if (rule.days && !rule.days.includes(weekday)) return false;
  if (rule.hours) {
    const [from, to] = rule.hours.map(toMinutes);
    if (minutes < from || minutes >= to) return false;
  }
  return true;
}

/** The first moment at or after `from` inside the rule's window. */
export function nextSlot(rule, from, tz = SCHEDULE_TZ) {
  if (inWindow(rule, from, tz)) return from;
  // Walk forward in 5-minute steps; windows open on whole 5 minutes.
  let t = new Date(Math.ceil(from.getTime() / STEP_MS) * STEP_MS);
  const end = from.getTime() + HORIZON_MS;
  while (t.getTime() <= end) {
    if (inWindow(rule, t, tz)) return t;
    t = new Date(t.getTime() + STEP_MS);
  }
  throw new Error('a posting window never opens; check the days and hours in PLATFORMS');
}

/**
 * Is `platform` due now, and if not, when?
 * @param {{ platform: string, liveSince: Date, now: Date, notBefore?: Date | null,
 *           rules?: typeof PLATFORMS, tz?: string }} opts
 * @returns {{ due: boolean, at: Date }} `at`: when it posts (now, if due).
 */
export function whenDue({ platform, liveSince, now, notBefore = null, rules = PLATFORMS, tz = SCHEDULE_TZ }) {
  if (notBefore) return notBefore <= now ? { due: true, at: now } : { due: false, at: notBefore };
  const rule = rules[platform]?.when ?? {};
  const earliest = new Date(liveSince.getTime() + (rule.afterMinutes ?? 0) * 60 * 1000);
  if (now >= earliest && inWindow(rule, now, tz)) return { due: true, at: now };
  return { due: false, at: nextSlot(rule, earliest > now ? earliest : now, tz) };
}

/** "Tue 9 Dec, 08:30 EST" in SCHEDULE_TZ, for logs and summaries. */
export function describeTime(date, tz = SCHEDULE_TZ) {
  const when = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  // en-US names US zones (EST, EDT); en-GB would say GMT-5.
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName')?.value;
  return zone ? `${when} ${zone}` : when;
}

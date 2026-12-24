// Every-15-minutes booking housekeeping (wrangler.toml cron "*/15 * * * *").

import { expireHolds, forgetBirthdays, loadSettings, nowIso, saveSettingValues, tulumToday } from "./booking-core.js";
import { checkSyncHealth, isAirbnbReservation, syncAirbnb } from "./booking-sync.js";
import { sweepUnfinishedCheckouts } from "./booking-api.js";
import { notifyOwnerConflict } from "./booking-emails.js";

/** Warn the owner (once per booking) if a confirmed direct stay overlaps an Airbnb reservation. */
export async function alertConflicts(env, now = new Date()) {
  const today = tulumToday(now);
  const { results } = await env.DB.prepare(
    `SELECT b.*, c.start AS a_start, c.end AS a_end, c.summary AS a_summary
     FROM bookings b JOIN calendar_blocks c
       ON c.source = 'airbnb' AND c.start < b.check_out AND c.end > b.check_in
     WHERE b.status = 'confirmed' AND b.check_out >= ?`,
  ).bind(today).all();
  const clashes = results.filter((r) => isAirbnbReservation(r.a_summary));
  if (!clashes.length) return 0;
  const settings = await loadSettings(env);
  let sent = 0;
  for (const r of clashes) {
    const key = `conflict_alert_${r.id}`;
    if (settings[key]) continue;
    await notifyOwnerConflict(env, r, [{ start: r.a_start, end: r.a_end, summary: r.a_summary }]);
    await saveSettingValues(env, { [key]: nowIso(now) }, now);
    settings[key] = true;
    sent++;
  }
  return sent;
}

export async function runBookingCron(env, now = new Date()) {
  const steps = [
    ["expire holds", () => expireHolds(env, now)],
    ["airbnb sync", () => (env.AIRBNB_ICAL_URL ? syncAirbnb(env, now) : null)],
    ["sync health", () => checkSyncHealth(env, now)],
    ["unfinished checkouts", () => sweepUnfinishedCheckouts(env, now)],
    ["conflict alerts", () => alertConflicts(env, now)],
    ["forget birthdays", () => forgetBirthdays(env, now)],
  ];
  for (const [name, fn] of steps) {
    try {
      await fn();
    } catch (err) {
      console.error(`booking cron: ${name} failed:`, err && err.message);
    }
  }
}

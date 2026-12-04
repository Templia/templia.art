// Calendar sync with Airbnb, both directions.
//
//  Airbnb -> us:  every 15 minutes (cron) we read Airbnb's calendar export
//                 (secret AIRBNB_ICAL_URL) and replace the 'airbnb' rows in
//                 calendar_blocks. Checkout and payment confirmation also
//                 read it live, so a stale copy can't cause a double booking.
//
//  us -> Airbnb:  GET /api/book/calendar/<BOOKING_EXPORT_TOKEN>.ics lists
//                 confirmed direct bookings and manual blocks. Paste that URL
//                 into Airbnb › Calendar › Availability › Import calendar.
//                 Short-lived holds are left out on purpose: Airbnb re-exports
//                 imported dates as "Not available", so a hold would echo back
//                 and look like a conflict with itself.

import { escapeIcalText, foldIcalLine, looksLikeIcal, parseIcalEvents } from "./ical.js";
import { addDaysIso, loadSettings, nowIso, overlaps, saveSettingValues, tulumToday } from "./booking-core.js";
import { notifyOwnerSyncProblem } from "./booking-emails.js";

const SYNC_STALE_MINUTES = 120; // alert the owner after this long without a good sync
const ALERT_REPEAT_HOURS = 12;

function isoFromDate(d) {
  return d.toISOString().slice(0, 10);
}

/**
 * Fetch and parse Airbnb's calendar. Throws on network errors, non-200, or a
 * body that isn't a calendar. Returns [{ uid, start, end, summary }].
 */
export async function fetchAirbnbEvents(env, { fresh = false } = {}) {
  const url = env.AIRBNB_ICAL_URL;
  if (!url) throw new Error("AIRBNB_ICAL_URL is not set");
  const res = await fetch(url, {
    headers: { Accept: "text/calendar", "User-Agent": "templia.art booking sync" },
    cf: fresh ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: 60, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`Airbnb calendar answered HTTP ${res.status}`);
  const text = await res.text();
  if (!looksLikeIcal(text)) throw new Error("Airbnb calendar response is not an iCal document");
  return parseIcalEvents(text).map((e, i) => ({
    uid: e.uid || `${isoFromDate(e.start)}-${isoFromDate(e.end)}-${i}`,
    start: isoFromDate(e.start),
    end: isoFromDate(e.end),
    summary: e.summary || null,
  }));
}

/** Airbnb events overlapping [checkIn, checkOut). */
export function conflictingEvents(events, checkIn, checkOut) {
  return events.filter((e) => overlaps(e.start, e.end, checkIn, checkOut));
}

/** A real Airbnb reservation (as opposed to a "Not available" block, which may be our own echo). */
export function isAirbnbReservation(summary) {
  return /^reserved$/i.test(String(summary || "").trim());
}

/**
 * Replace the stored Airbnb blocks with `events` — one DELETE and one INSERT
 * (via json_each) in a single batch, so it stays within the Free plan's
 * per-invocation query limit however long Airbnb's calendar is.
 */
export async function storeAirbnbEvents(env, events, now = new Date()) {
  const stamp = nowIso(now);
  const keepFrom = addDaysIso(tulumToday(now), -60); // keep a little history for the admin page
  const seen = new Set();
  const rows = [];
  for (const e of events) {
    if (!(e.end >= keepFrom && e.end > e.start)) continue;
    let id = `airbnb:${e.uid}`;
    if (seen.has(id)) id = `${id}:${e.start}`;
    seen.add(id);
    rows.push({ id, start: e.start, end: e.end, summary: e.summary });
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM calendar_blocks WHERE source = 'airbnb'`),
    env.DB.prepare(
      `INSERT OR REPLACE INTO calendar_blocks (id, source, start, end, summary, note, created_at)
       SELECT json_extract(value, '$.id'), 'airbnb', json_extract(value, '$.start'), json_extract(value, '$.end'),
              json_extract(value, '$.summary'), NULL, ?
       FROM json_each(?)`,
    ).bind(stamp, JSON.stringify(rows)),
  ]); // one transaction: never a moment with no Airbnb blocks
  return rows.length;
}

/** Cron + "Sync now": pull Airbnb, store, record health. Never throws. */
export async function syncAirbnb(env, now = new Date()) {
  try {
    const events = await fetchAirbnbEvents(env, { fresh: true });
    const count = await storeAirbnbEvents(env, events, now);
    await saveSettingValues(env, { airbnb_last_ok_at: nowIso(now), airbnb_event_count: count, airbnb_last_error: null }, now);
    return { ok: true, count };
  } catch (err) {
    const message = String(err && err.message ? err.message : err).slice(0, 300);
    console.error("airbnb sync failed:", message);
    await saveSettingValues(env, { airbnb_last_error: message, airbnb_last_error_at: nowIso(now) }, now).catch(() => {});
    return { ok: false, error: message };
  }
}

/** Email the owner when the Airbnb copy has been stale for too long (at most twice a day). */
export async function checkSyncHealth(env, now = new Date()) {
  if (!env.AIRBNB_ICAL_URL) return;
  const s = await loadSettings(env);
  const lastOk = s.airbnb_last_ok_at ? new Date(s.airbnb_last_ok_at) : null;
  const staleMinutes = lastOk ? (now - lastOk) / 60e3 : Infinity;
  if (staleMinutes < SYNC_STALE_MINUTES) return;
  const lastAlert = s.airbnb_alert_sent_at ? new Date(s.airbnb_alert_sent_at) : null;
  if (lastAlert && (now - lastAlert) / 3600e3 < ALERT_REPEAT_HOURS) return;
  await notifyOwnerSyncProblem(env, { lastOk: s.airbnb_last_ok_at, error: s.airbnb_last_error, bookingOn: s.enabled });
  await saveSettingValues(env, { airbnb_alert_sent_at: nowIso(now) }, now);
}

// ---------------------------------------------------------------------------
// Export feed for Airbnb
// ---------------------------------------------------------------------------

function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function buildExportIcs(bookings, blocks, now = new Date()) {
  const stamp = nowIso(now).replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Templia Art//Direct bookings//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:Templia direct"];
  const add = (uid, start, end, summary) => {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${start.replace(/-/g, "")}`,
      `DTEND;VALUE=DATE:${end.replace(/-/g, "")}`,
      `SUMMARY:${escapeIcalText(summary)}`,
      "END:VEVENT",
    );
  };
  // No guest names: Airbnb (and anyone holding the URL) only needs the dates.
  for (const b of bookings) add(`${b.id}@templia.art`, b.check_in, b.check_out, "Templia direct booking");
  for (const b of blocks) add(`${b.id.replace(/[^A-Za-z0-9:-]/g, "")}@templia.art`, b.start, b.end, "Blocked");
  lines.push("END:VCALENDAR");
  return lines.map(foldIcalLine).join("\r\n") + "\r\n";
}

export async function handleExportFeed(request, env) {
  const { pathname } = new URL(request.url);
  const m = pathname.match(/^\/api\/book\/calendar\/([A-Za-z0-9_-]+)\.ics$/);
  if (!m || !env.BOOKING_EXPORT_TOKEN || !timingSafeEqual(m[1], env.BOOKING_EXPORT_TOKEN)) {
    return new Response("Not found", { status: 404 });
  }
  const from = addDaysIso(tulumToday(), -30);
  const bookings = await env.DB.prepare(
    // 'processing' (a few seconds while we re-check Airbnb) is left out so it can't echo back as a conflict.
    `SELECT id, check_in, check_out FROM bookings
     WHERE status IN ('review','confirmed') AND check_out >= ? ORDER BY check_in`,
  ).bind(from).all();
  const blocks = await env.DB.prepare(
    `SELECT id, start, end FROM calendar_blocks WHERE source = 'manual' AND end >= ? ORDER BY start`,
  ).bind(from).all();
  const body = buildExportIcs(bookings.results, blocks.results);
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}

// Direct booking — shared core: settings, dates, prices, availability.
//
// Vocabulary:
//   - A "night" is named by its date (the evening you sleep there).
//   - A stay [checkIn, checkOut) covers checkOut - checkIn nights.
//   - Blocks and bookings use the same [start, end) ranges, so two ranges
//     conflict when a.start < b.end && b.start < a.end.
//
// Every date is a YYYY-MM-DD string, compared lexically. "Today" is Tulum's
// date (UTC-5 all year).

import { tulumToday, addDaysIso } from "./subscriptions.js";

export { tulumToday, addDaysIso };

// Statuses that keep the dates taken. A 'hold' only counts until it expires.
export const BLOCKING_STATUSES = ["processing", "review", "confirmed"];

export const SETTING_DEFAULTS = {
  enabled: false,              // turned on in the admin page once prices are set
  currency: "usd",
  base_nightly_cents: null,    // required before booking can be enabled
  weekend_nightly_cents: null, // Friday + Saturday nights; null = base price
  cleaning_fee_cents: 0,
  taxes: [],                   // [{ name: "ISH (lodging tax)", pct: 5 }] — applied to nights + cleaning
  min_nights: 3,
  max_nights: 28,
  max_guests: 4,
  lead_days: 2,                // earliest check-in = today + lead_days
  max_advance_days: 365,
  hold_minutes: 35,            // Stripe's checkout page must stay open at least 30 min
  policy_en:
    "Full refund if you cancel at least 30 days before check-in. 50% refund if you cancel 14–29 days before. No refund within 14 days of check-in.",
  policy_es:
    "Reembolso total si cancelas al menos 30 días antes de la llegada. Reembolso del 50% si cancelas entre 14 y 29 días antes. Sin reembolso a menos de 14 días de la llegada.",
};

// Keys the admin form may change, with their validators.
const SETTING_TYPES = {
  enabled: "bool",
  currency: "currency",
  base_nightly_cents: "cents?",
  weekend_nightly_cents: "cents?",
  cleaning_fee_cents: "cents",
  taxes: "taxes",
  min_nights: "int",
  max_nights: "int",
  max_guests: "int",
  lead_days: "int",
  max_advance_days: "int",
  hold_minutes: "int",
  policy_en: "text",
  policy_es: "text",
};

// Internal status keys (not editable): Airbnb sync health.
export const STATUS_KEYS = ["airbnb_last_ok_at", "airbnb_last_error", "airbnb_last_error_at", "airbnb_event_count", "airbnb_alert_sent_at"];

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s) {
  if (typeof s !== "string" || !ISO_RE.test(s)) return false;
  const d = new Date(s + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function nightsBetween(a, b) {
  return Math.round((new Date(b + "T12:00:00Z") - new Date(a + "T12:00:00Z")) / 86400e3);
}

export function eachNight(checkIn, checkOut) {
  const out = [];
  for (let d = checkIn; d < checkOut; d = addDaysIso(d, 1)) out.push(d);
  return out;
}

export function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

export function nowIso(now = new Date()) {
  return now.toISOString();
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function loadSettings(env) {
  const { results } = await env.DB.prepare(`SELECT key, value FROM booking_settings`).all();
  const s = { ...SETTING_DEFAULTS };
  for (const row of results) {
    try {
      s[row.key] = JSON.parse(row.value);
    } catch {
      // ignore a corrupt row; default stays
    }
  }
  return s;
}

export async function saveSettingValues(env, values, now = new Date()) {
  const stamp = nowIso(now);
  const stmts = Object.entries(values).map(([key, value]) =>
    env.DB.prepare(
      `INSERT INTO booking_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(key, JSON.stringify(value), stamp),
  );
  if (stmts.length) await env.DB.batch(stmts);
}

/** "1,250.00" / "1250" / "" -> cents (or null when blank). Throws on junk. */
export function parseMoney(input, { optional = false } = {}) {
  const s = String(input ?? "").replace(/[,$\s]/g, "");
  if (s === "") {
    if (optional) return null;
    throw new Error("amount required");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`"${input}" is not an amount`);
  return Math.round(Number(s) * 100);
}

/** Validate + coerce admin form input (strings) into typed setting values. */
export function coerceSettings(form) {
  const out = {};
  const errors = [];
  for (const [key, type] of Object.entries(SETTING_TYPES)) {
    if (!(key in form)) continue;
    const raw = form[key];
    try {
      switch (type) {
        case "bool":
          out[key] = raw === true || raw === "on" || raw === "true" || raw === "1";
          break;
        case "currency":
          if (!/^[a-zA-Z]{3}$/.test(String(raw).trim())) throw new Error("use a 3-letter code like usd or mxn");
          out[key] = String(raw).trim().toLowerCase();
          break;
        case "cents":
          out[key] = parseMoney(raw);
          break;
        case "cents?":
          out[key] = parseMoney(raw, { optional: true });
          break;
        case "int": {
          const n = Number(String(raw).trim());
          if (!Number.isInteger(n) || n < 0 || n > 3650) throw new Error("whole number expected");
          out[key] = n;
          break;
        }
        case "taxes":
          out[key] = parseTaxes(raw);
          break;
        case "text":
          out[key] = String(raw).trim().slice(0, 2000);
          break;
      }
    } catch (e) {
      errors.push(`${key}: ${e.message}`);
    }
  }
  return { values: out, errors };
}

/** "ISH (lodging tax) = 5\nIVA = 16" -> [{name, pct}] */
export function parseTaxes(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const m = t.match(/^(.+?)\s*[=:]\s*(\d+(?:\.\d+)?)\s*%?$/);
    if (!m) throw new Error(`can't read tax line "${t}" (use: Name = 5)`);
    const pct = Number(m[2]);
    if (pct < 0 || pct > 50) throw new Error(`tax ${m[1]} must be 0–50%`);
    out.push({ name: m[1].slice(0, 60), pct });
  }
  return out;
}

export function formatTaxes(taxes) {
  return (taxes || []).map((t) => `${t.name} = ${t.pct}`).join("\n");
}

/** Why booking can't be turned on yet (empty array = ready). */
export function readinessProblems(settings, env) {
  const p = [];
  if (!settings.base_nightly_cents) p.push("Set a base nightly price.");
  if (!env.STRIPE_SECRET_KEY) p.push("Add the STRIPE_SECRET_KEY Worker secret.");
  if (!env.STRIPE_WEBHOOK_SECRET) p.push("Add the STRIPE_WEBHOOK_SECRET Worker secret.");
  if (!env.AIRBNB_ICAL_URL) p.push("Add the AIRBNB_ICAL_URL Worker secret (Airbnb › Calendar › Availability › Export calendar).");
  return p;
}

export function bookingOpen(settings, env) {
  return Boolean(settings.enabled) && readinessProblems(settings, env).length === 0;
}

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

export function formatMoney(cents, currency = "usd", locale = "en") {
  const value = (cents || 0) / 100;
  try {
    return new Intl.NumberFormat(locale === "es" ? "es-MX" : "en-US", {
      style: "currency",
      currency: currency.toUpperCase(),
      minimumFractionDigits: value % 1 ? 2 : 0,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${currency.toUpperCase()} ${value.toFixed(2)}`;
  }
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

function isWeekendNight(iso) {
  const day = new Date(iso + "T12:00:00Z").getUTCDay();
  return day === 5 || day === 6; // Friday, Saturday nights
}

/** Price for one night, given settings and rate overrides (latest override wins). */
export function nightlyPrice(date, settings, overrides) {
  let match = null;
  for (const o of overrides) {
    if (o.start <= date && date < o.end && (!match || o.id > match.id)) match = o;
  }
  if (match) return { cents: match.nightly_cents, label: match.label || null };
  if (isWeekendNight(date) && settings.weekend_nightly_cents) {
    return { cents: settings.weekend_nightly_cents, label: null };
  }
  return { cents: settings.base_nightly_cents, label: null };
}

export function minNightsFor(checkIn, settings, overrides) {
  let match = null;
  for (const o of overrides) {
    if (o.min_nights && o.start <= checkIn && checkIn < o.end && (!match || o.id > match.id)) match = o;
  }
  return match ? match.min_nights : settings.min_nights;
}

/**
 * Pure price calculation. Returns
 * { nights, nightly: [{date, cents}], nightsCents, cleaningCents, taxes: [{name, pct, cents}], totalCents, currency }
 */
export function computeQuote(checkIn, checkOut, settings, overrides) {
  const nightly = eachNight(checkIn, checkOut).map((date) => ({ date, ...nightlyPrice(date, settings, overrides) }));
  if (nightly.some((n) => !n.cents)) throw new Error("price missing for some nights");
  const nightsCents = nightly.reduce((s, n) => s + n.cents, 0);
  const cleaningCents = settings.cleaning_fee_cents || 0;
  const taxable = nightsCents + cleaningCents;
  const taxes = (settings.taxes || []).map((t) => ({ name: t.name, pct: t.pct, cents: Math.round((taxable * t.pct) / 100) }));
  const totalCents = taxable + taxes.reduce((s, t) => s + t.cents, 0);
  return {
    checkIn,
    checkOut,
    nights: nightly.length,
    nightly: nightly.map(({ date, cents }) => ({ date, cents })),
    nightsCents,
    cleaningCents,
    taxes,
    totalCents,
    currency: settings.currency,
  };
}

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

export async function loadOverrides(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, start, end, nightly_cents, min_nights, label FROM rate_overrides ORDER BY start`,
  ).all();
  return results;
}

/** Everything that blocks dates in [from, to): Airbnb/manual blocks + live bookings. */
export async function loadBusy(env, from, to, { now = new Date(), excludeBookingId = null } = {}) {
  const stamp = nowIso(now);
  const blocks = await env.DB.prepare(
    `SELECT id, source, start, end, summary, note FROM calendar_blocks WHERE start < ? AND end > ?`,
  ).bind(to, from).all();
  const bookings = await env.DB.prepare(
    `SELECT id, status, check_in AS start, check_out AS end FROM bookings
     WHERE check_in < ? AND check_out > ?
       AND (status IN ('processing','review','confirmed') OR (status = 'hold' AND hold_expires_at > ?))
       AND id != ?`,
  ).bind(to, from, stamp, excludeBookingId || "").all();
  return [
    ...blocks.results.map((b) => ({ kind: b.source, ...b })),
    ...bookings.results.map((b) => ({ kind: "booking", ...b })),
  ];
}

/**
 * Direct stays and owner blocks in [from, to) for the public availability API,
 * as bare { start, end } ranges (no guest data). The Airbnb feed only shows
 * them once Airbnb has imported ours, often hours later.
 */
export async function loadDirectBusy(env, from, to, now = new Date()) {
  let busy;
  try {
    busy = await loadBusy(env, from, to, { now });
  } catch (err) {
    // Migration 0004 not applied yet: there can't be any direct bookings.
    if (/no such table/i.test(String(err?.message || err))) return [];
    throw err;
  }
  return busy.filter((b) => b.kind !== "airbnb").map(({ start, end }) => ({ start, end }));
}

/**
 * Check a requested stay against the rules (not against the calendar).
 * Returns null when fine, otherwise { code, message, ... }.
 */
export function ruleProblem({ checkIn, checkOut, guests }, settings, overrides, now = new Date()) {
  if (!isIsoDate(checkIn) || !isIsoDate(checkOut)) return { code: "invalid_dates", message: "Dates must be YYYY-MM-DD." };
  const nights = nightsBetween(checkIn, checkOut);
  if (nights <= 0) return { code: "invalid_range", message: "Check-out must be after check-in." };
  const today = tulumToday(now);
  const earliest = addDaysIso(today, settings.lead_days);
  if (checkIn < earliest) return { code: "too_soon", message: `The earliest check-in is ${earliest}.`, earliest };
  const latest = addDaysIso(today, settings.max_advance_days);
  if (checkIn > latest) return { code: "too_far", message: `Bookings open ${settings.max_advance_days} days ahead.` };
  const minNights = minNightsFor(checkIn, settings, overrides);
  if (nights < minNights) return { code: "min_nights", message: `Minimum stay is ${minNights} nights for these dates.`, minNights };
  if (nights > settings.max_nights) return { code: "max_nights", message: `Maximum stay is ${settings.max_nights} nights.` };
  if (guests !== undefined) {
    const g = Number(guests);
    if (!Number.isInteger(g) || g < 1 || g > settings.max_guests) {
      return { code: "invalid_guests", message: `Guests must be 1–${settings.max_guests}.` };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O/1/I/L

export function newBookingId() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return "TPL-" + Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export async function getBooking(env, id) {
  return env.DB.prepare(`SELECT * FROM bookings WHERE id = ?`).bind(id).first();
}

/** Mark expired holds as released. */
export async function expireHolds(env, now = new Date()) {
  const stamp = nowIso(now);
  return env.DB.prepare(
    `UPDATE bookings SET status = 'released', status_reason = 'checkout not completed in time', updated_at = ?
     WHERE status = 'hold' AND hold_expires_at <= ?`,
  ).bind(stamp, stamp).run();
}

// The Privacy page promises birth dates are gone within 30 days of checkout.
// Database backups keep a copy for up to 21 days more (ops/backup-d1.sh), so
// 7 days here keeps the whole trail under 30. Change them together.
export const BIRTHDAY_KEEP_DAYS = 7;

/** Forget birth dates a week after checkout, or a day after a booking falls through. */
export async function forgetBirthdays(env, now = new Date()) {
  return env.DB.prepare(
    `UPDATE bookings SET birthday = NULL
     WHERE birthday IS NOT NULL
       AND (check_out <= ? OR (status IN ('released','cancelled') AND updated_at <= ?))`,
  ).bind(addDaysIso(tulumToday(now), -BIRTHDAY_KEEP_DAYS), nowIso(new Date(now.getTime() - 86400e3))).run();
}

/**
 * Atomically create a hold — the INSERT only happens if nothing overlaps.
 * Returns true when the hold was created.
 */
export async function insertHoldIfFree(env, b, now = new Date()) {
  const stamp = nowIso(now);
  const res = await env.DB.prepare(
    `INSERT INTO bookings (id, status, check_in, check_out, guests, name, email, phone, birthday, notes, locale,
                           currency, total_cents, quote_json, hold_expires_at, client_hash, created_at, updated_at)
     SELECT ?, 'hold', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM bookings
       WHERE check_in < ? AND check_out > ?
         AND (status IN ('processing','review','confirmed') OR (status = 'hold' AND hold_expires_at > ?))
     )
     AND NOT EXISTS (SELECT 1 FROM calendar_blocks WHERE start < ? AND end > ?)`,
  ).bind(
    b.id, b.checkIn, b.checkOut, b.guests, b.name, b.email, b.phone || null, b.birthday || null, b.notes || null,
    b.locale, b.currency, b.totalCents, JSON.stringify(b.quote), b.holdExpiresAt, b.clientHash || null, stamp, stamp,
    b.checkOut, b.checkIn, stamp,
    b.checkOut, b.checkIn,
  ).run();
  return (res.meta?.changes ?? 0) === 1;
}

export async function setBookingStatus(env, id, status, fields = {}, { from = null, now = new Date() } = {}) {
  const sets = ["status = ?", "updated_at = ?"];
  const vals = [status, nowIso(now)];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    vals.push(v);
  }
  let sql = `UPDATE bookings SET ${sets.join(", ")} WHERE id = ?`;
  vals.push(id);
  if (from) {
    const list = Array.isArray(from) ? from : [from];
    sql += ` AND status IN (${list.map(() => "?").join(",")})`;
    vals.push(...list);
  }
  const res = await env.DB.prepare(sql).bind(...vals).run();
  return (res.meta?.changes ?? 0) === 1;
}

/** Salted, day-rotating hash of the caller's IP (never stored raw). */
export async function clientHash(request, env, now = new Date()) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const salt = (env.HOLD_SALT || "templia") + tulumToday(now);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ip));
  return Array.from(new Uint8Array(digest).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

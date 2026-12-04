// GET/POST /visits/bookings — the owner's direct-booking admin.
//
// Lives under /visits so the existing Cloudflare Access application (and its
// ACCESS_AUD) already protects it, and verifyAccess() checks the token again
// here. POSTs must also come from the site's own origin.

import { escapeHtml } from "./subscriptions.js";
import { tulumStamp } from "./owner-summary.js";
import { verifyAccess } from "./visits-page.js";
import {
  addDaysIso,
  coerceSettings,
  formatMoney,
  formatTaxes,
  getBooking,
  isIsoDate,
  loadOverrides,
  loadSettings,
  nightsBetween,
  nowIso,
  overlaps,
  parseMoney,
  readinessProblems,
  saveSettingValues,
  setBookingStatus,
  tulumToday,
} from "./booking-core.js";
import { isAirbnbReservation, syncAirbnb } from "./booking-sync.js";
import { cancelPaymentIntent, capturePaymentIntent, createRefund, retrievePaymentIntent } from "./booking-stripe.js";
import { confirmBooking, releaseBooking } from "./booking-api.js";
import { notifyWebhook } from "./booking-emails.js";

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

const PATH = "/visits/bookings";

function siteBase(env) {
  return (env.SITE_URL || "https://templia.art").replace(/\/$/, "");
}

function money(cents, cur) {
  return cents === null || cents === undefined ? "" : (cents / 100).toFixed(2).replace(/\.00$/, "");
}

function shortDate(iso) {
  return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

function redirect(msg, isError = false) {
  const q = new URLSearchParams({ [isError ? "err" : "msg"]: msg });
  return new Response(null, { status: 303, headers: { ...PRIVATE_HEADERS, Location: `${PATH}?${q}` } });
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function loadAdminData(env, today) {
  const settings = await loadSettings(env);
  const overrides = await loadOverrides(env);
  const bookings = (
    await env.DB.prepare(`SELECT * FROM bookings ORDER BY check_in ASC`).all()
  ).results;
  const blocks = (
    await env.DB.prepare(`SELECT * FROM calendar_blocks WHERE end >= ? ORDER BY start`).bind(addDaysIso(today, -1)).all()
  ).results;
  return { settings, overrides, bookings, blocks };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function calendarStrip({ bookings, blocks }, today) {
  const days = 120;
  const live = bookings.filter((b) => ["confirmed", "review", "processing"].includes(b.status));
  const months = [];
  for (let i = 0; i < days; i++) {
    const d = addDaysIso(today, i);
    const key = d.slice(0, 7);
    if (!months.length || months[months.length - 1].key !== key) months.push({ key, cells: [] });
    let cls = "free";
    let title = "free";
    const direct = live.find((b) => b.check_in <= d && d < b.check_out);
    const air = blocks.find((b) => b.source === "airbnb" && b.start <= d && d < b.end);
    const manual = blocks.find((b) => b.source === "manual" && b.start <= d && d < b.end);
    if (direct) { cls = direct.status === "confirmed" ? "direct" : "warn"; title = `direct: ${direct.name} (${direct.id})`; }
    else if (air) { cls = isAirbnbReservation(air.summary) ? "airbnb" : "airbnb-block"; title = `Airbnb: ${air.summary || "blocked"}`; }
    else if (manual) { cls = "manual"; title = `blocked: ${manual.note || "manual"}`; }
    if (direct && air && isAirbnbReservation(air.summary)) { cls = "clash"; title = `DOUBLE: direct ${direct.id} + Airbnb`; }
    months[months.length - 1].cells.push({ d, cls, title });
  }
  const html = months
    .map((m) => {
      const first = new Date(m.cells[0].d + "T12:00:00Z");
      const label = first.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
      const pad = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1)).getUTCDay();
      const offset = Number(m.cells[0].d.slice(8, 10)) - 1;
      const blanks = '<i class="blank"></i>'.repeat((pad + offset) % 7);
      return `<div class="month"><h3>${label}</h3><div class="dow"><b>S</b><b>M</b><b>T</b><b>W</b><b>T</b><b>F</b><b>S</b></div><div class="days">${blanks}${m.cells
        .map((c) => `<i class="${c.cls}${c.d === today ? " today" : ""}" title="${escapeHtml(shortDate(c.d) + " — " + c.title)}">${Number(c.d.slice(8))}</i>`)
        .join("")}</div></div>`;
    })
    .join("");
  return `<div class="months">${html}</div>
<p class="legend"><span class="k direct"></span>Direct <span class="k airbnb"></span>Airbnb reservation <span class="k airbnb-block"></span>Blocked on Airbnb <span class="k manual"></span>Blocked here <span class="k warn"></span>Needs review <span class="k clash"></span>Double booking</p>`;
}

function bookingRow(b, { actions = "" } = {}) {
  const q = JSON.parse(b.quote_json);
  const nights = nightsBetween(b.check_in, b.check_out);
  return `<tr>
<td><strong>${escapeHtml(b.name)}</strong><br><span class="meta">${escapeHtml(b.email)}${b.phone ? " · " + escapeHtml(b.phone) : ""}</span>
${b.birthday ? `<br><span class="meta">Birthday ${escapeHtml(b.birthday)}</span>` : ""}${b.notes ? `<br><span class="meta">“${escapeHtml(b.notes)}”</span>` : ""}</td>
<td>${shortDate(b.check_in)} → ${shortDate(b.check_out)}<br><span class="meta">${nights} nights · ${b.guests} guests</span></td>
<td class="num">${escapeHtml(formatMoney(q.totalCents, q.currency))}${b.refunded_cents ? `<br><span class="meta">refunded ${escapeHtml(formatMoney(b.refunded_cents, q.currency))}</span>` : ""}</td>
<td><code>${escapeHtml(b.id)}</code><br><span class="pill ${escapeHtml(b.status)}">${escapeHtml(b.status)}</span>${b.status_reason ? `<br><span class="meta">${escapeHtml(b.status_reason)}</span>` : ""}</td>
<td>${actions}</td></tr>`;
}

function actionForm(action, id, label, cls = "", extra = "") {
  return `<form method="post" class="inline">${extra}<input type="hidden" name="action" value="${action}"><input type="hidden" name="id" value="${escapeHtml(id)}"><button class="${cls}">${label}</button></form>`;
}

function cancelForm(b) {
  const q = JSON.parse(b.quote_json);
  const max = q.totalCents - (b.refunded_cents || 0);
  return `<details class="cancel"><summary>Cancel / refund</summary>
<form method="post"><input type="hidden" name="action" value="cancel_booking"><input type="hidden" name="id" value="${escapeHtml(b.id)}">
<label>Refund (${escapeHtml(q.currency.toUpperCase())}) <input name="refund" inputmode="decimal" value="${money(max)}" size="8"></label>
<label class="check"><input type="checkbox" name="sure" value="yes" required> Cancel ${escapeHtml(b.id)} and refund this amount</label>
<button class="danger">Cancel booking</button>
<p class="meta">Frees the dates (they also leave the Airbnb feed). The guest isn't emailed automatically.</p></form></details>`;
}

export function renderAdminPage(data, env, today, now, { msg, err } = {}) {
  const { settings, overrides, bookings, blocks } = data;
  const problems = readinessProblems(settings, env);
  const open = settings.enabled && problems.length === 0;
  const review = bookings.filter((b) => b.status === "review" || b.status === "processing");
  const upcoming = bookings.filter((b) => b.status === "confirmed" && b.check_out >= today);
  const other = bookings
    .filter((b) => !review.includes(b) && !upcoming.includes(b))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    .slice(0, 40);
  const manual = blocks.filter((b) => b.source === "manual");
  const cur = settings.currency;
  const exportUrl = env.BOOKING_EXPORT_TOKEN ? `${siteBase(env)}/api/book/calendar/${env.BOOKING_EXPORT_TOKEN}.ics` : null;
  const lastOk = settings.airbnb_last_ok_at;
  const staleMin = lastOk ? Math.round((now - new Date(lastOk)) / 60e3) : null;
  const syncCls = staleMin === null ? "none" : staleMin > 60 ? "warn" : "ok";

  const clashes = upcoming
    .map((b) => ({ b, air: blocks.filter((x) => x.source === "airbnb" && isAirbnbReservation(x.summary) && overlaps(x.start, x.end, b.check_in, b.check_out)) }))
    .filter((c) => c.air.length);

  const flash = msg ? `<p class="flash ok">${escapeHtml(msg)}</p>` : err ? `<p class="flash bad">${escapeHtml(err)}</p>` : "";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Direct bookings · Templia</title>
<style>
:root{--bg:#0a0a0a;--card:#141414;--line:#262626;--fg:#ededed;--muted:#9a9a9a;--gold:#c9a84c;--ok:#7fb77e;--warn:#d9a441;--bad:#e06c5f;--air:#e0607e;--air2:#7a3a4a;--man:#6f7f9a}
@media (prefers-color-scheme: light){:root{--bg:#f7f4ee;--card:#fff;--line:#e4ddd0;--fg:#1d1a16;--muted:#6b645a;--gold:#9a7a22;--ok:#3f7d3e;--warn:#a46f0e;--bad:#b23a2e;--air:#d0456a;--air2:#e9b4c2;--man:#9fb0cc}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 16px 64px}
h1{font:400 28px/1.2 Georgia,serif;color:var(--gold);margin:0}h2{font:400 21px/1.3 Georgia,serif;margin:0 0 12px}h3{font-size:13px;font-weight:600;margin:0 0 6px;color:var(--muted)}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:18px}
nav a{color:var(--gold);font-size:13px;margin-left:12px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:16px}
.pill{display:inline-block;font-size:12px;padding:2px 10px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
.pill.ok,.pill.confirmed{color:var(--ok)}.pill.warn,.pill.review,.pill.processing,.pill.hold{color:var(--warn)}.pill.none,.pill.released{color:var(--muted)}.pill.bad,.pill.cancelled{color:var(--bad)}
.meta{color:var(--muted);font-size:13px}code{font-size:13px}
.flash{padding:10px 14px;border-radius:8px;margin:0 0 16px}.flash.ok{border:1px solid var(--ok)}.flash.bad{border:1px solid var(--bad)}
ul.problems{margin:8px 0 0;padding-left:20px;color:var(--warn)}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;vertical-align:top;padding:8px 6px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:500}.num{text-align:right}
form.inline{display:inline-block;margin:0 6px 6px 0}
button{background:transparent;color:var(--gold);border:1px solid var(--gold);border-radius:999px;padding:6px 14px;font:inherit;font-size:13px;cursor:pointer}
button.primary{background:var(--gold);color:#111}button.danger{color:var(--bad);border-color:var(--bad)}
input,textarea,select{background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:6px 8px;font:inherit;font-size:14px}
textarea{width:100%}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px 16px;margin-bottom:12px}
.grid label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--muted)}
label.check{display:flex;flex-direction:row;align-items:center;gap:8px;color:var(--fg);font-size:14px;margin:8px 0}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end}.row label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--muted)}
.months{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px}
.dow,.days{display:grid;grid-template-columns:repeat(7,1fr);gap:3px}.dow b{font-size:10px;color:var(--muted);text-align:center;font-weight:400}
.days i{font-style:normal;font-size:11px;text-align:center;padding:4px 0;border-radius:4px;border:1px solid var(--line)}
.days i.blank{border:0}.days i.today{outline:2px solid var(--fg)}
.direct{background:var(--gold);color:#111}.airbnb{background:var(--air);color:#fff}.airbnb-block{background:var(--air2)}.manual{background:var(--man);color:#111}.warn{background:var(--warn);color:#111}.clash{background:var(--bad);color:#fff;font-weight:700}
.legend{font-size:12px;color:var(--muted);margin:12px 0 0}.legend .k{display:inline-block;width:12px;height:12px;border-radius:3px;vertical-align:-2px;margin:0 4px 0 10px}
.copy{width:100%;font-family:ui-monospace,monospace;font-size:12px}
details.cancel summary{cursor:pointer;color:var(--bad);font-size:13px}details.cancel form{margin-top:8px}
details > summary{cursor:pointer;color:var(--gold)}
section.alert{border-color:var(--bad)}section.alert h2{color:var(--bad)}
</style></head>
<body><main>
<div class="top"><h1>Direct bookings</h1>
<div><span class="pill ${open ? "ok" : "none"}">${open ? "Open for booking" : "Closed"}</span><nav><a href="/visits">Journey visits</a><a href="/book/" target="_blank" rel="noopener">Guest page</a></nav></div></div>
${flash}
${clashes.length ? `<section class="alert"><h2>Double booking</h2>
<p class="meta">These direct stays overlap a reservation on Airbnb. Sort it out with one of the guests now.</p>
<ul>${clashes
    .map((c) => `<li><strong>${escapeHtml(c.b.name)}</strong> (${escapeHtml(c.b.id)}) ${shortDate(c.b.check_in)} → ${shortDate(c.b.check_out)} — Airbnb: ${c.air
      .map((a) => `${shortDate(a.start)} → ${shortDate(a.end)}`)
      .join(", ")}</li>`)
    .join("")}</ul></section>` : ""}
${problems.length ? `<section><h2>Before you can open bookings</h2><ul class="problems">${problems.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul></section>` : ""}

${review.length ? `<section><h2>Needs your decision</h2>
<p class="meta">The guest's card is authorized but not charged. Check the Airbnb calendar, then confirm (charges the card) or release (no charge, guest is emailed).</p>
<table><tbody>${review
    .map((b) => bookingRow(b, { actions: actionForm("confirm_review", b.id, "Confirm &amp; charge", "primary") + actionForm("release_review", b.id, "Release", "danger") }))
    .join("")}</tbody></table></section>` : ""}

<section><h2>Next 4 months</h2>${calendarStrip(data, today)}</section>

<section><h2>Upcoming direct stays</h2>
${upcoming.length ? `<table><thead><tr><th>Guest</th><th>Dates</th><th class="num">Total</th><th>Code</th><th></th></tr></thead><tbody>${upcoming.map((b) => bookingRow(b, { actions: cancelForm(b) })).join("")}</tbody></table>` : `<p class="meta">No upcoming direct bookings yet.</p>`}
</section>

<section><h2>Airbnb calendar sync</h2>
<p><span class="pill ${syncCls}">${lastOk ? `Last read ${staleMin} min ago` : "Never read"}</span>
<span class="meta">${lastOk ? escapeHtml(tulumStamp(lastOk)) + " Tulum · " + escapeHtml(String(settings.airbnb_event_count ?? 0)) + " Airbnb entries" : ""}</span></p>
${settings.airbnb_last_error ? `<p class="meta">Last error${settings.airbnb_last_error_at ? " (" + escapeHtml(tulumStamp(settings.airbnb_last_error_at)) + ")" : ""}: ${escapeHtml(settings.airbnb_last_error)}</p>` : ""}
${actionForm("sync_now", "", "Read Airbnb now")}
<h3 style="margin-top:14px">Feed for Airbnb to import</h3>
${exportUrl
    ? `<input class="copy" readonly value="${escapeHtml(exportUrl)}" onclick="this.select()"><p class="meta">Airbnb › Calendar › Availability › Connect another calendar › Import. Lists confirmed direct stays and the blocks below — no guest names. Keep this URL private.</p>`
    : `<p class="meta">Add a BOOKING_EXPORT_TOKEN Worker secret to get the feed URL.</p>`}
</section>

<section><h2>Prices &amp; rules</h2>
<form method="post"><input type="hidden" name="action" value="save_settings">
<label class="check"><input type="checkbox" name="enabled" value="on" ${settings.enabled ? "checked" : ""}> Open direct booking on templia.art/book</label>
<div class="grid">
<label>Currency <input name="currency" value="${escapeHtml(cur)}" maxlength="3"></label>
<label>Nightly price (${escapeHtml(cur.toUpperCase())}) <input name="base_nightly_cents" inputmode="decimal" value="${money(settings.base_nightly_cents)}" placeholder="e.g. 220"></label>
<label>Fri &amp; Sat nights (blank = same) <input name="weekend_nightly_cents" inputmode="decimal" value="${money(settings.weekend_nightly_cents)}"></label>
<label>Cleaning fee per stay <input name="cleaning_fee_cents" inputmode="decimal" value="${money(settings.cleaning_fee_cents)}"></label>
<label>Minimum nights <input name="min_nights" type="number" min="1" value="${settings.min_nights}"></label>
<label>Maximum nights <input name="max_nights" type="number" min="1" value="${settings.max_nights}"></label>
<label>Maximum guests <input name="max_guests" type="number" min="1" value="${settings.max_guests}"></label>
<label>Earliest check-in (days from today) <input name="lead_days" type="number" min="0" value="${settings.lead_days}"></label>
<label>Bookable up to (days ahead) <input name="max_advance_days" type="number" min="1" value="${settings.max_advance_days}"></label>
</div>
<label class="meta">Taxes, one per line as <code>Name = percent</code>, charged on nights + cleaning (confirm with your accountant)
<textarea name="taxes" rows="3" placeholder="ISH (lodging tax) = 5">${escapeHtml(formatTaxes(settings.taxes))}</textarea></label>
<div class="grid" style="grid-template-columns:1fr 1fr;margin-top:12px">
<label>Cancellation policy (English)<textarea name="policy_en" rows="3">${escapeHtml(settings.policy_en)}</textarea></label>
<label>Política de cancelación (español)<textarea name="policy_es" rows="3">${escapeHtml(settings.policy_es)}</textarea></label>
</div>
<button class="primary">Save</button></form>
</section>

<section><h2>Seasonal prices</h2>
<p class="meta">Overrides the nightly price for every night in the range (the end date is not included). The newest one wins where ranges overlap.</p>
${overrides.length ? `<table><thead><tr><th>Dates</th><th class="num">Per night</th><th>Min nights</th><th>Label</th><th></th></tr></thead><tbody>${overrides
    .map(
      (o) => `<tr><td>${shortDate(o.start)} → ${shortDate(o.end)}</td><td class="num">${escapeHtml(formatMoney(o.nightly_cents, cur))}</td><td>${o.min_nights ?? ""}</td><td>${escapeHtml(o.label || "")}</td><td>${actionForm("delete_rate", String(o.id), "Remove", "danger")}</td></tr>`,
    )
    .join("")}</tbody></table>` : ""}
<form method="post" class="row" style="margin-top:12px"><input type="hidden" name="action" value="add_rate">
<label>From <input type="date" name="start" required></label><label>Until (exclusive) <input type="date" name="end" required></label>
<label>Per night <input name="nightly" inputmode="decimal" required size="7"></label><label>Min nights <input name="min_nights" type="number" min="1" style="width:80px"></label>
<label>Label <input name="label" placeholder="Holidays" size="12"></label><button>Add</button></form>
</section>

<section><h2>Blocked dates</h2>
<p class="meta">For owner stays or maintenance. They're also sent to Airbnb through the feed above.</p>
${manual.length ? `<table><tbody>${manual
    .map((b) => `<tr><td>${shortDate(b.start)} → ${shortDate(b.end)}</td><td>${escapeHtml(b.note || "")}</td><td>${actionForm("delete_block", b.id, "Unblock", "danger")}</td></tr>`)
    .join("")}</tbody></table>` : ""}
<form method="post" class="row" style="margin-top:12px"><input type="hidden" name="action" value="add_block">
<label>From <input type="date" name="start" required></label><label>Until (exclusive) <input type="date" name="end" required></label>
<label>Note <input name="note" placeholder="Owner stay" size="16"></label><button>Block</button></form>
</section>

${other.length ? `<section><details><summary>Other attempts and past stays (${other.length})</summary>
<table><tbody>${other.map((b) => bookingRow(b)).join("")}</tbody></table></details></section>` : ""}

<p class="meta">Live · ${escapeHtml(tulumStamp(nowIso(now)))} Tulum time</p>
</main></body></html>`;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function handleAction(env, form, now) {
  const action = form.action;
  const id = form.id || "";

  if (action === "save_settings") {
    if (!("enabled" in form)) form.enabled = "false";
    const { values, errors } = coerceSettings(form);
    if (errors.length) return redirect(`Not saved — ${errors.join("; ")}`, true);
    const merged = { ...(await loadSettings(env)), ...values };
    if (values.enabled && readinessProblems(merged, env).length) {
      values.enabled = false;
      await saveSettingValues(env, values, now);
      return redirect("Saved, but booking stays closed until the items listed at the top are done.", true);
    }
    await saveSettingValues(env, values, now);
    return redirect("Saved.");
  }

  if (action === "sync_now") {
    const r = await syncAirbnb(env, now);
    return r.ok ? redirect(`Read ${r.count} entries from Airbnb.`) : redirect(`Airbnb read failed: ${r.error}`, true);
  }

  if (action === "add_rate") {
    const { start, end, label } = form;
    if (!isIsoDate(start) || !isIsoDate(end) || end <= start) return redirect("Pick a start and a later end date.", true);
    let nightly;
    try {
      nightly = parseMoney(form.nightly);
    } catch (e) {
      return redirect(`Price: ${e.message}`, true);
    }
    const minNights = form.min_nights ? Number(form.min_nights) : null;
    if (minNights !== null && (!Number.isInteger(minNights) || minNights < 1)) return redirect("Min nights must be a whole number.", true);
    await env.DB.prepare(`INSERT INTO rate_overrides (start, end, nightly_cents, min_nights, label, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(start, end, nightly, minNights, String(label || "").slice(0, 60) || null, nowIso(now))
      .run();
    return redirect("Seasonal price added.");
  }

  if (action === "delete_rate") {
    await env.DB.prepare(`DELETE FROM rate_overrides WHERE id = ?`).bind(Number(id)).run();
    return redirect("Seasonal price removed.");
  }

  if (action === "add_block") {
    const { start, end, note } = form;
    if (!isIsoDate(start) || !isIsoDate(end) || end <= start) return redirect("Pick a start and a later end date.", true);
    const clash = await env.DB.prepare(
      `SELECT id FROM bookings WHERE status IN ('processing','review','confirmed') AND check_in < ? AND check_out > ? LIMIT 1`,
    ).bind(end, start).first();
    const blockId = `manual:${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare(`INSERT INTO calendar_blocks (id, source, start, end, summary, note, created_at) VALUES (?, 'manual', ?, ?, NULL, ?, ?)`)
      .bind(blockId, start, end, String(note || "").slice(0, 100) || null, nowIso(now))
      .run();
    return clash ? redirect(`Blocked — note it overlaps direct booking ${clash.id}, which stays as is.`, true) : redirect("Dates blocked.");
  }

  if (action === "delete_block") {
    await env.DB.prepare(`DELETE FROM calendar_blocks WHERE id = ? AND source = 'manual'`).bind(id).run();
    return redirect("Dates unblocked.");
  }

  const b = id ? await getBooking(env, id) : null;

  if (action === "confirm_review") {
    if (!b || !["review", "processing"].includes(b.status)) return redirect("That booking isn't waiting for a decision.", true);
    const pi = await retrievePaymentIntent(env, b.stripe_payment_intent);
    if (pi.status === "requires_capture") await capturePaymentIntent(env, pi.id);
    else if (pi.status !== "succeeded") return redirect(`Can't charge: the payment is "${pi.status}". Release it instead.`, true);
    await confirmBooking(env, b, now, "confirmed by owner");
    return redirect(`${b.id} confirmed and charged. The guest got the confirmation email.`);
  }

  if (action === "release_review") {
    if (!b || !["review", "processing"].includes(b.status)) return redirect("That booking isn't waiting for a decision.", true);
    if (b.stripe_payment_intent) {
      const pi = await retrievePaymentIntent(env, b.stripe_payment_intent);
      if (pi.status === "requires_capture") await cancelPaymentIntent(env, pi.id);
      else if (pi.status === "succeeded") return redirect("That payment was already captured — use Cancel / refund instead.", true);
    }
    await releaseBooking(env, b, "released by the owner", now);
    return redirect(`${b.id} released. The guest was told they won't be charged.`);
  }

  if (action === "cancel_booking") {
    if (!b || b.status !== "confirmed") return redirect("Only confirmed bookings can be cancelled here.", true);
    if (form.sure !== "yes") return redirect("Tick the box to confirm the cancellation.", true);
    const q = JSON.parse(b.quote_json);
    let refund;
    try {
      refund = parseMoney(form.refund || "0");
    } catch (e) {
      return redirect(`Refund: ${e.message}`, true);
    }
    const max = q.totalCents - (b.refunded_cents || 0);
    if (refund > max) return redirect(`The most you can refund is ${formatMoney(max, q.currency)}.`, true);
    if (refund > 0) await createRefund(env, b.stripe_payment_intent, refund, `refund-${b.id}-${b.refunded_cents || 0}-${refund}`);
    await setBookingStatus(
      env,
      b.id,
      "cancelled",
      { cancelled_at: nowIso(now), refunded_cents: (b.refunded_cents || 0) + refund, status_reason: "cancelled by owner" },
      { from: "confirmed", now },
    );
    await notifyWebhook(env, "booking_cancelled", { ...b, status: "cancelled" });
    return redirect(`${b.id} cancelled${refund ? `, ${formatMoney(refund, q.currency)} refunded` : ""}. Remember to write to the guest.`);
  }

  return redirect("Unknown action.", true);
}

export async function handleBookingAdmin(request, env) {
  const local = env.VISITS_LOCAL_NO_AUTH === "1" && env.TEST_CLOCK === "1";
  if (!local && !(await verifyAccess(request, env))) {
    return new Response("Forbidden", { status: 403, headers: { ...PRIVATE_HEADERS, "Content-Type": "text/plain" } });
  }
  const now = new Date();
  const today = tulumToday(now);

  if (request.method === "POST") {
    const origin = request.headers.get("Origin");
    const allowed = new URL(siteBase(env)).origin;
    if (!local && origin !== allowed) return new Response("Bad origin", { status: 403, headers: PRIVATE_HEADERS });
    const form = Object.fromEntries((await request.formData()).entries());
    try {
      return await handleAction(env, form, now);
    } catch (err) {
      console.error("admin action failed:", err.message);
      return redirect(`Something went wrong: ${err.message}`, true);
    }
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: PRIVATE_HEADERS });
  }
  const url = new URL(request.url);
  const html = renderAdminPage(await loadAdminData(env, today), env, today, now, {
    msg: url.searchParams.get("msg"),
    err: url.searchParams.get("err"),
  });
  return new Response(request.method === "HEAD" ? null : html, {
    headers: { ...PRIVATE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}

export { overlaps };

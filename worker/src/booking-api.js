// Direct booking — public API on templia.art.
//
//   GET  /api/book/calendar?from=&to=          unavailable ranges, nightly prices, rules (for the /book page)
//   GET  /api/book/quote?checkin=&checkout=&guests=   price breakdown + availability for one stay
//   POST /api/book/checkout                    { checkIn, checkOut, guests, name, email, phone?, birthday?, notes?, locale, agree }
//                                              -> holds the dates, returns { url } of Stripe Checkout
//   POST /api/book/release                     { id, sessionId } guest came back from Stripe without paying
//   GET  /api/book/status?id=&session_id=      status for the confirmation page (no personal data)
//   POST /api/book/stripe-webhook              Stripe events (signature-checked)
//   GET  /api/book/calendar/<token>.ics        feed for Airbnb to import (booking-sync.js)
//
// The flow that prevents double bookings:
//   1. checkout: rules -> live Airbnb read -> atomic hold in D1 -> Stripe Checkout (card authorized only)
//   2. webhook / status poll / cron: finalizeBooking() re-reads Airbnb live and checks D1 again.
//        free     -> capture (guest charged), 'confirmed', emails
//        taken    -> cancel authorization (guest never charged), 'released', emails
//        unknown  -> 'review': owner decides in the admin page (card hold lasts ~7 days)

import {
  addDaysIso,
  bookingOpen,
  clientHash,
  computeQuote,
  eachNight,
  expireHolds,
  getBooking,
  insertHoldIfFree,
  isIsoDate,
  loadBusy,
  loadOverrides,
  loadSettings,
  minNightsFor,
  newBookingId,
  nightsBetween,
  nightlyPrice,
  nowIso,
  overlaps,
  ruleProblem,
  setBookingStatus,
  tulumToday,
} from "./booking-core.js";
import { conflictingEvents, fetchAirbnbEvents, storeAirbnbEvents } from "./booking-sync.js";
import {
  cancelPaymentIntent,
  capturePaymentIntent,
  createCheckoutSession,
  expireCheckoutSession,
  retrievePaymentIntent,
  stripeRequest,
  verifyStripeWebhook,
} from "./booking-stripe.js";
import {
  notifyOwnerConfirmed,
  notifyOwnerReleased,
  notifyOwnerReview,
  notifyWebhook,
  sendGuestConfirmation,
  sendGuestReleased,
} from "./booking-emails.js";

const ALLOWED_ORIGINS = ["https://templia.art", "http://localhost:3000"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_HOLDS_PER_CLIENT_PER_HOUR = 4;
const PROCESSING_STALE_MS = 2 * 60e3;

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function cors(request) {
  const origin = request.headers.get("Origin");
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function json(request, body, status = 200, { maxAge = 0 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store",
      ...cors(request),
    },
  });
}

function fail(request, code, message, status = 400, extra = {}) {
  return json(request, { error: code, message, ...extra }, status);
}

function siteBase(env) {
  return (env.SITE_URL || "https://templia.art").replace(/\/$/, "");
}

function requestNow(request, env) {
  const fake = env.TEST_CLOCK === "1" && request.headers.get("X-Test-Now");
  return fake ? new Date(fake) : new Date();
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/** Merge overlapping / touching [start, end) ranges. */
export function mergeRanges(ranges) {
  const sorted = ranges.map((r) => ({ start: r.start, end: r.end })).sort((a, b) => (a.start < b.start ? -1 : 1));
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) {
      if (r.end > last.end) last.end = r.end;
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// GET /api/book/calendar
// ---------------------------------------------------------------------------

export async function handleBookCalendar(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  if (request.method !== "GET") return fail(request, "method_not_allowed", "Use GET.", 405);
  const now = requestNow(request, env);
  const url = new URL(request.url);
  const today = tulumToday(now);
  const from = url.searchParams.get("from") || today;
  const to = url.searchParams.get("to") || addDaysIso(from, 120);
  if (!isIsoDate(from) || !isIsoDate(to) || to <= from) return fail(request, "invalid_range", "Use from/to as YYYY-MM-DD.");
  if (nightsBetween(from, to) > 400) return fail(request, "window_too_large", "Maximum window is 400 days.");

  const settings = await loadSettings(env);
  const open = bookingOpen(settings, env);
  const overrides = await loadOverrides(env);
  const busy = await loadBusy(env, from, to, { now });
  const prices = {};
  if (open) for (const d of eachNight(from, to)) prices[d] = nightlyPrice(d, settings, overrides).cents;

  return json(request, {
    open,
    from,
    to,
    currency: settings.currency,
    rules: {
      minNights: settings.min_nights,
      maxNights: settings.max_nights,
      maxGuests: settings.max_guests,
      earliestCheckIn: addDaysIso(today, settings.lead_days),
      latestCheckIn: addDaysIso(today, settings.max_advance_days),
      minNightsByRange: overrides.filter((o) => o.min_nights).map((o) => ({ start: o.start, end: o.end, minNights: o.min_nights })),
    },
    unavailable: mergeRanges(busy),
    prices,
    policy: { en: settings.policy_en, es: settings.policy_es },
    contact: "stay@templia.art",
  });
}

// ---------------------------------------------------------------------------
// GET /api/book/quote
// ---------------------------------------------------------------------------

export async function handleBookQuote(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  if (request.method !== "GET") return fail(request, "method_not_allowed", "Use GET.", 405);
  const now = requestNow(request, env);
  const url = new URL(request.url);
  const stay = {
    checkIn: url.searchParams.get("checkin") || "",
    checkOut: url.searchParams.get("checkout") || "",
    guests: url.searchParams.has("guests") ? Number(url.searchParams.get("guests")) : undefined,
  };
  const settings = await loadSettings(env);
  if (!bookingOpen(settings, env)) return fail(request, "closed", "Direct booking is not open yet.", 503);
  const overrides = await loadOverrides(env);
  const problem = ruleProblem(stay, settings, overrides, now);
  if (problem) return fail(request, problem.code, problem.message, 422, problem);
  const busy = await loadBusy(env, stay.checkIn, stay.checkOut, { now });
  const quote = computeQuote(stay.checkIn, stay.checkOut, settings, overrides);
  return json(request, { available: busy.length === 0, quote, minNights: minNightsFor(stay.checkIn, settings, overrides) });
}

// ---------------------------------------------------------------------------
// POST /api/book/checkout
// ---------------------------------------------------------------------------

function cleanText(v, max) {
  const s = String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return s.slice(0, max);
}

export function validateGuest(body) {
  const errors = {};
  const name = cleanText(body?.name, 100);
  const email = cleanText(body?.email, 200).toLowerCase();
  const phone = cleanText(body?.phone, 40);
  const birthday = cleanText(body?.birthday, 10);
  const notes = String(body?.notes ?? "").trim().slice(0, 1000);
  if (name.length < 2) errors.name = "required";
  if (!EMAIL_RE.test(email)) errors.email = "invalid";
  if (birthday && !isIsoDate(birthday)) errors.birthday = "invalid";
  if (body?.agree !== true) errors.agree = "required";
  return { errors, guest: { name, email, phone, birthday, notes, locale: body?.locale === "es" ? "es" : "en" } };
}

export async function handleBookCheckout(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  if (request.method !== "POST") return fail(request, "method_not_allowed", "Use POST.", 405);
  const now = requestNow(request, env);
  const body = await readJson(request);
  if (!body) return fail(request, "invalid_json", "Send a JSON body.");

  const settings = await loadSettings(env);
  if (!bookingOpen(settings, env)) return fail(request, "closed", "Direct booking is not open yet.", 503);

  const stay = { checkIn: body.checkIn, checkOut: body.checkOut, guests: Number(body.guests) };
  const overrides = await loadOverrides(env);
  const problem = ruleProblem(stay, settings, overrides, now);
  if (problem) return fail(request, problem.code, problem.message, 422, problem);
  const { errors, guest } = validateGuest(body);
  if (Object.keys(errors).length) return fail(request, "invalid_guest", "Please check the highlighted fields.", 422, { fields: errors });

  await expireHolds(env, now);

  // Throttle holds per visitor so nobody can tie up the calendar.
  const hash = await clientHash(request, env, now);
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM bookings WHERE client_hash = ? AND created_at > ?`,
  ).bind(hash, nowIso(new Date(now.getTime() - 3600e3))).first();
  if ((recent?.n ?? 0) >= MAX_HOLDS_PER_CLIENT_PER_HOUR) {
    return fail(request, "too_many_attempts", "Too many attempts. Please try again in an hour or write to stay@templia.art.", 429);
  }

  // Live read of Airbnb — never sell dates on a stale copy. Fail closed.
  let events;
  try {
    events = await fetchAirbnbEvents(env, { fresh: true });
  } catch (err) {
    console.error("checkout: airbnb read failed:", err.message);
    return fail(request, "calendar_unavailable", "We can't confirm availability right now. Please try again in a few minutes.", 503);
  }
  await storeAirbnbEvents(env, events, now).catch((err) => console.error("store airbnb events:", err.message));
  if (conflictingEvents(events, stay.checkIn, stay.checkOut).length) {
    return fail(request, "unavailable", "Sorry, those dates were just booked. Please pick other dates.", 409);
  }

  const quote = computeQuote(stay.checkIn, stay.checkOut, settings, overrides);
  const id = newBookingId();
  const holdMinutes = Math.max(32, settings.hold_minutes);
  const holdExpires = new Date(now.getTime() + holdMinutes * 60e3);
  const sessionExpires = new Date(now.getTime() + (holdMinutes - 2) * 60e3);
  const record = {
    id,
    ...stay,
    ...guest,
    currency: settings.currency,
    totalCents: quote.totalCents,
    quote,
    holdExpiresAt: nowIso(holdExpires),
    clientHash: hash,
  };

  if (!(await insertHoldIfFree(env, record, now))) {
    return fail(request, "unavailable", "Sorry, those dates are no longer available. Please pick other dates.", 409);
  }

  const nights = quote.nights;
  let session;
  try {
    session = await createCheckoutSession(env, record, {
      siteUrl: siteBase(env),
      productName: `Templia Tulum · ${nights} night${nights === 1 ? "" : "s"}`,
      description: `${stay.checkIn} → ${stay.checkOut} · ${stay.guests} guest${stay.guests === 1 ? "" : "s"} · ${id}`,
      expiresAt: sessionExpires,
    });
  } catch (err) {
    console.error("stripe checkout failed:", err.message);
    await setBookingStatus(env, id, "released", { status_reason: "payment page could not be created" }, { now });
    return fail(request, "payment_unavailable", "The payment page couldn't be opened. Please try again shortly.", 502);
  }
  await env.DB.prepare(`UPDATE bookings SET stripe_session_id = ?, updated_at = ? WHERE id = ?`)
    .bind(session.id, nowIso(now), id)
    .run();
  return json(request, { id, sessionId: session.id, url: session.url, holdExpiresAt: record.holdExpiresAt });
}

// ---------------------------------------------------------------------------
// POST /api/book/release — guest pressed "back" on Stripe's page
// ---------------------------------------------------------------------------

export async function handleBookRelease(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  if (request.method !== "POST") return fail(request, "method_not_allowed", "Use POST.", 405);
  const body = await readJson(request);
  const b = body?.id ? await getBooking(env, String(body.id)) : null;
  if (!b || !b.stripe_session_id || b.stripe_session_id !== body.sessionId) return fail(request, "not_found", "Unknown booking.", 404);
  if (b.status !== "hold") return json(request, { released: false, status: b.status });
  // Close the Stripe page first so it can't be paid after we free the dates.
  try {
    await expireCheckoutSession(env, b.stripe_session_id);
  } catch (err) {
    // Already completed? Then let the normal flow finish it.
    const session = await stripeRequest(env, "GET", `/checkout/sessions/${encodeURIComponent(b.stripe_session_id)}`).catch(() => null);
    if (session?.status === "complete") return json(request, { released: false, status: "pending" });
    if (session?.status !== "expired") return fail(request, "try_later", "Please try again in a moment.", 503);
  }
  await setBookingStatus(env, b.id, "released", { status_reason: "guest left the payment page" }, { from: "hold" });
  return json(request, { released: true });
}

// ---------------------------------------------------------------------------
// Finalize: capture or release after the card is authorized
// ---------------------------------------------------------------------------

async function claimForProcessing(env, id, now) {
  if (await setBookingStatus(env, id, "processing", {}, { from: ["hold", "released"], now })) return true;
  // Reclaim a run that died half-way (Stripe will retry the webhook).
  const res = await env.DB.prepare(
    `UPDATE bookings SET updated_at = ? WHERE id = ? AND status = 'processing' AND updated_at < ?`,
  ).bind(nowIso(now), id, nowIso(new Date(now.getTime() - PROCESSING_STALE_MS))).run();
  return (res.meta?.changes ?? 0) === 1;
}

export async function confirmBooking(env, b, now, ctxNote = null) {
  await setBookingStatus(env, b.id, "confirmed", { confirmed_at: nowIso(now), status_reason: ctxNote }, { now });
  const fresh = await getBooking(env, b.id);
  const settings = await loadSettings(env);
  const tasks = [
    sendGuestConfirmation(env, fresh, settings),
    notifyOwnerConfirmed(env, fresh),
    notifyWebhook(env, "booking_confirmed", fresh),
  ];
  for (const r of await Promise.allSettled(tasks)) {
    if (r.status === "rejected") console.error("confirmation side effect failed:", r.reason?.message);
  }
  return fresh;
}

export async function releaseBooking(env, b, reason, now) {
  await setBookingStatus(env, b.id, "released", { status_reason: reason }, { now });
  const fresh = await getBooking(env, b.id);
  for (const r of await Promise.allSettled([
    sendGuestReleased(env, fresh),
    notifyOwnerReleased(env, fresh, reason),
    notifyWebhook(env, "booking_released", fresh),
  ])) {
    if (r.status === "rejected") console.error("release side effect failed:", r.reason?.message);
  }
  return fresh;
}

async function sendToReview(env, b, reason, now) {
  await setBookingStatus(env, b.id, "review", { status_reason: reason }, { now });
  const fresh = await getBooking(env, b.id);
  await notifyOwnerReview(env, fresh, reason).catch((err) => console.error("review email failed:", err.message));
  await notifyWebhook(env, "booking_needs_review", fresh);
  return fresh;
}

/**
 * Called when Stripe says checkout completed (webhook, status poll or cron).
 * Idempotent: only one caller gets to process a booking.
 */
export async function finalizeBooking(env, bookingId, paymentIntentId, now = new Date()) {
  const before = await getBooking(env, bookingId);
  if (!before) return { status: "unknown" };
  if (["confirmed", "review", "cancelled"].includes(before.status)) return { status: before.status };
  if (paymentIntentId && !before.stripe_payment_intent) {
    await env.DB.prepare(`UPDATE bookings SET stripe_payment_intent = ? WHERE id = ?`).bind(paymentIntentId, bookingId).run();
  }
  if (!(await claimForProcessing(env, bookingId, now))) return { status: before.status };
  const b = await getBooking(env, bookingId);
  const piId = b.stripe_payment_intent || paymentIntentId;

  try {
    const pi = await retrievePaymentIntent(env, piId);
    if (pi.status === "succeeded") return { status: (await confirmBooking(env, b, now, "captured earlier")).status };
    if (pi.status === "canceled") return { status: (await releaseBooking(env, b, "the payment was cancelled", now)).status };
    if (pi.status !== "requires_capture") {
      return { status: (await sendToReview(env, b, `payment is in state "${pi.status}"`, now)).status };
    }

    // Anything else in D1 overlapping (another booking, a manual block)?
    // Stored Airbnb rows are skipped here in favour of the live read below.
    const busy = await loadBusy(env, b.check_in, b.check_out, { now, excludeBookingId: b.id });
    const otherBookings = busy.filter((x) => x.kind === "booking" || x.kind === "manual");
    // And Airbnb, read live.
    let airbnb;
    try {
      airbnb = await fetchAirbnbEvents(env, { fresh: true });
    } catch (err) {
      return { status: (await sendToReview(env, b, `Airbnb's calendar couldn't be read (${err.message})`, now)).status };
    }
    const airbnbConflicts = conflictingEvents(airbnb, b.check_in, b.check_out);

    if (otherBookings.length || airbnbConflicts.length) {
      await cancelPaymentIntent(env, piId);
      const what = airbnbConflicts.length ? "the dates were booked on Airbnb meanwhile" : "the dates were taken meanwhile";
      return { status: (await releaseBooking(env, b, what, now)).status };
    }

    await capturePaymentIntent(env, piId);
    return { status: (await confirmBooking(env, b, now)).status };
  } catch (err) {
    console.error(`finalize ${bookingId} failed:`, err.message);
    // Put it back so a retry can pick it up; the PI is still only authorized.
    await setBookingStatus(env, bookingId, "processing", { status_reason: `error: ${String(err.message).slice(0, 200)}` }, {
      now: new Date(now.getTime() - PROCESSING_STALE_MS - 1000),
    });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// GET /api/book/status — confirmation page polling
// ---------------------------------------------------------------------------

const PUBLIC_STATUS = { hold: "pending", processing: "pending", review: "review", confirmed: "confirmed", released: "released", cancelled: "cancelled" };

export async function handleBookStatus(request, env, ctx) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  const url = new URL(request.url);
  const id = url.searchParams.get("id") || "";
  const sessionId = url.searchParams.get("session_id") || "";
  let b = id ? await getBooking(env, id) : null;
  if (!b || !b.stripe_session_id || b.stripe_session_id !== sessionId) return fail(request, "not_found", "Unknown booking.", 404);

  // If the webhook hasn't arrived yet, ask Stripe directly and finish here.
  if (b.status === "hold" || (b.status === "released" && /not completed in time/.test(b.status_reason || ""))) {
    try {
      const session = await stripeRequest(env, "GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`);
      if (session.status === "complete" && session.payment_intent) {
        await finalizeBooking(env, b.id, session.payment_intent, requestNow(request, env));
        b = await getBooking(env, id);
      }
    } catch (err) {
      console.error("status: stripe check failed:", err.message);
    }
  }
  const quote = JSON.parse(b.quote_json);
  return json(request, {
    id: b.id,
    status: PUBLIC_STATUS[b.status] || "pending",
    checkIn: b.check_in,
    checkOut: b.check_out,
    guests: b.guests,
    totalCents: quote.totalCents,
    currency: quote.currency,
    locale: b.locale,
  });
}

// ---------------------------------------------------------------------------
// POST /api/book/stripe-webhook
// ---------------------------------------------------------------------------

export async function handleStripeWebhook(request, env) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const payload = await request.text();
  const event = await verifyStripeWebhook(payload, request.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET);
  if (!event) return new Response("Invalid signature", { status: 400 });
  const now = new Date();
  const obj = event.data?.object || {};
  const bookingId = obj.metadata?.booking_id || obj.client_reference_id;

  try {
    switch (event.type) {
      case "checkout.session.completed":
        if (bookingId && obj.payment_intent) await finalizeBooking(env, bookingId, obj.payment_intent, now);
        break;
      case "checkout.session.expired":
        if (bookingId) {
          await setBookingStatus(env, bookingId, "released", { status_reason: "checkout not completed in time" }, { from: "hold", now });
        }
        break;
      default:
        break; // other events are ignored
    }
  } catch (err) {
    console.error("webhook handling failed:", err.message);
    return new Response("Retry later", { status: 500 }); // Stripe retries with backoff
  }
  return new Response("ok", { status: 200 });
}

// ---------------------------------------------------------------------------
// Cron safety net: finish any paid checkout whose webhook never arrived.
// ---------------------------------------------------------------------------

export async function sweepUnfinishedCheckouts(env, now = new Date()) {
  if (!env.STRIPE_SECRET_KEY) return;
  const since = nowIso(new Date(now.getTime() - 24 * 3600e3));
  const { results } = await env.DB.prepare(
    `SELECT id, stripe_session_id FROM bookings
     WHERE stripe_session_id IS NOT NULL AND created_at > ?
       AND (status = 'processing' OR (status = 'hold' AND hold_expires_at <= ?)
            OR (status = 'released' AND status_reason = 'checkout not completed in time'))
     ORDER BY created_at DESC LIMIT 2`, // keeps a cron run within the D1 query limit
  ).bind(since, nowIso(now)).all();
  for (const row of results) {
    try {
      const session = await stripeRequest(env, "GET", `/checkout/sessions/${encodeURIComponent(row.stripe_session_id)}`);
      if (session.status === "complete" && session.payment_intent) {
        await finalizeBooking(env, row.id, session.payment_intent, now);
      }
    } catch (err) {
      console.error(`sweep ${row.id}:`, err.message);
    }
  }
}

export { overlaps };

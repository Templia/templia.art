// Booking emails (guest: EN/ES; owner: EN) and the optional Home Assistant
// webhook. All go through sendEmail(), which logs instead of sending when
// RESEND_API_KEY is missing (local development).

import { escapeHtml, layout, sendEmail } from "./subscriptions.js";
import { formatMoney, nightsBetween } from "./booking-core.js";

const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const CONTACT = "stay@templia.art";

function fromAddress(env) {
  return env.BOOKING_EMAIL_FROM || "Templia <stay@templia.art>";
}

function siteBase(env) {
  return (env.SITE_URL || "https://templia.art").replace(/\/$/, "");
}

function longDate(iso, locale = "en") {
  return new Date(iso + "T12:00:00Z").toLocaleDateString(locale === "es" ? "es-MX" : "en-US", {
    weekday: "short",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function para(text, style = "") {
  return `<tr><td style="padding:0 0 16px;font-size:18px;line-height:1.6;color:#ededed;${style}">${escapeHtml(text)}</td></tr>`;
}

function detailsTable(rows) {
  const tr = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 0;border-bottom:1px solid #262626;font-family:${SANS};font-size:13px;color:#9a9a9a;">${escapeHtml(k)}</td>` +
        `<td align="right" style="padding:8px 0;border-bottom:1px solid #262626;font-family:${SANS};font-size:15px;color:#ededed;">${escapeHtml(v)}</td></tr>`,
    )
    .join("");
  return `<tr><td style="padding:8px 0 20px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${tr}</table></td></tr>`;
}

function quoteRows(quote, locale) {
  const c = COPY[locale] ?? COPY.en;
  const cur = quote.currency;
  const rows = [[c.nightsLine(quote.nights), formatMoney(quote.nightsCents, cur, locale)]];
  if (quote.cleaningCents) rows.push([c.cleaning, formatMoney(quote.cleaningCents, cur, locale)]);
  for (const t of quote.taxes || []) rows.push([`${t.name} (${t.pct}%)`, formatMoney(t.cents, cur, locale)]);
  rows.push([c.total, formatMoney(quote.totalCents, cur, locale)]);
  return rows;
}

const COPY = {
  en: {
    confirmedSubject: (id) => `Your Templia stay is confirmed · ${id}`,
    hello: (name) => `Hello ${name},`,
    confirmedIntro: "Your stay at Templia is confirmed and your payment has gone through. We're glad you're coming.",
    code: "Booking code",
    checkIn: "Check-in",
    checkOut: "Check-out",
    guests: "Guests",
    nightsLine: (n) => `${n} night${n === 1 ? "" : "s"}`,
    cleaning: "Cleaning",
    total: "Total paid",
    times: "Check-in is from 4:00 PM and check-out is by 11:00 AM (Tulum time).",
    next: "A few days before you arrive we'll send the address, door instructions and your personal Tzolk'in journey — the Maya day signs of your dates.",
    policy: "Cancellation policy",
    questions: `Questions? Just reply to this email or write to ${CONTACT}.`,
    signoff: "See you in Tulum,",
    team: "Templia",
    releasedSubject: "We couldn't confirm your Templia dates — you were not charged",
    releasedIntro:
      "We're sorry — while your payment was being processed, those dates were booked through another channel. We've cancelled the payment hold, so you won't be charged. Depending on your bank, the hold disappears from your statement within a few days.",
    releasedNext: `If other dates work for you, you can check the calendar again at templia.art/book, or reply to this email and we'll help.`,
  },
  es: {
    confirmedSubject: (id) => `Tu estancia en Templia está confirmada · ${id}`,
    hello: (name) => `Hola ${name}:`,
    confirmedIntro: "Tu estancia en Templia está confirmada y el pago se realizó correctamente. Nos alegra mucho recibirte.",
    code: "Código de reserva",
    checkIn: "Llegada",
    checkOut: "Salida",
    guests: "Huéspedes",
    nightsLine: (n) => `${n} noche${n === 1 ? "" : "s"}`,
    cleaning: "Limpieza",
    total: "Total pagado",
    times: "La llegada es a partir de las 4:00 p. m. y la salida antes de las 11:00 a. m. (hora de Tulum).",
    next: "Unos días antes de tu llegada te enviaremos la dirección, las instrucciones de acceso y tu viaje Tzolk'in personal: los signos mayas de tus fechas.",
    policy: "Política de cancelación",
    questions: `¿Preguntas? Responde a este correo o escribe a ${CONTACT}.`,
    signoff: "Nos vemos en Tulum,",
    team: "Templia",
    releasedSubject: "No pudimos confirmar tus fechas en Templia — no se hizo ningún cargo",
    releasedIntro:
      "Lo sentimos: mientras se procesaba tu pago, esas fechas se reservaron por otro canal. Cancelamos la retención del pago, así que no se te cobrará. Según tu banco, la retención desaparece de tu estado de cuenta en unos días.",
    releasedNext: "Si otras fechas te funcionan, puedes revisar el calendario en templia.art/book o responder a este correo y te ayudamos.",
  },
};

export async function sendGuestConfirmation(env, booking, settings) {
  const locale = booking.locale === "es" ? "es" : "en";
  const c = COPY[locale];
  const quote = JSON.parse(booking.quote_json);
  const policy = locale === "es" ? settings.policy_es : settings.policy_en;
  const rows = [
    [c.code, booking.id],
    [c.checkIn, longDate(booking.check_in, locale)],
    [c.checkOut, longDate(booking.check_out, locale)],
    [c.guests, String(booking.guests)],
    ...quoteRows(quote, locale),
  ];
  const inner =
    para(c.hello(booking.name)) +
    para(c.confirmedIntro) +
    detailsTable(rows) +
    para(c.times, "font-size:16px;color:#d8d8d8;") +
    para(c.next, "font-size:16px;color:#d8d8d8;") +
    (policy ? para(`${c.policy}: ${policy}`, `font-family:${SANS};font-size:13px;color:#9a9a9a;`) : "") +
    para(c.questions, "font-size:16px;color:#d8d8d8;") +
    `<tr><td style="padding-top:16px;font-size:18px;font-style:italic;color:#d8d8d8;">${escapeHtml(c.signoff)}</td></tr>` +
    `<tr><td style="padding-top:6px;font-size:18px;color:#c9a84c;">${escapeHtml(c.team)}</td></tr>`;
  const text = [
    c.hello(booking.name),
    "",
    c.confirmedIntro,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    c.times,
    c.next,
    policy ? `\n${c.policy}: ${policy}` : "",
    "",
    c.questions,
    "",
    c.signoff,
    c.team,
  ].join("\n");
  return sendEmail(env, { to: booking.email, subject: c.confirmedSubject(booking.id), html: layout(inner), text, from: fromAddress(env), replyTo: CONTACT });
}

export async function sendGuestReleased(env, booking) {
  const locale = booking.locale === "es" ? "es" : "en";
  const c = COPY[locale];
  const inner = para(c.hello(booking.name)) + para(c.releasedIntro) + para(c.releasedNext) +
    `<tr><td style="padding-top:16px;font-size:18px;color:#c9a84c;">${escapeHtml(c.team)}</td></tr>`;
  const text = [c.hello(booking.name), "", c.releasedIntro, "", c.releasedNext, "", c.team].join("\n");
  return sendEmail(env, { to: booking.email, subject: c.releasedSubject, html: layout(inner), text, from: fromAddress(env), replyTo: CONTACT });
}

// ---------------------------------------------------------------------------
// Owner
// ---------------------------------------------------------------------------

async function sendOwner(env, subject, lines, linkLabel = "Open bookings admin") {
  if (!env.OWNER_EMAIL) {
    console.log(`[owner-email:skipped, no OWNER_EMAIL] ${subject}`);
    return null;
  }
  const admin = `${siteBase(env)}/visits/bookings`;
  const inner =
    lines.map((l) => para(l, `font-family:${SANS};font-size:15px;`)).join("") +
    `<tr><td style="padding:12px 0;"><a href="${escapeHtml(admin)}" style="color:#c9a84c;font-family:${SANS};font-size:14px;">${escapeHtml(linkLabel)}</a></td></tr>`;
  return sendEmail(env, { to: env.OWNER_EMAIL, subject, html: layout(inner), text: [...lines, "", admin].join("\n"), from: fromAddress(env) });
}

function bookingSummary(b) {
  const quote = JSON.parse(b.quote_json);
  const nights = nightsBetween(b.check_in, b.check_out);
  return [
    `${b.name} · ${b.guests} guest${b.guests === 1 ? "" : "s"} · ${b.email}${b.phone ? ` · ${b.phone}` : ""}`,
    `${longDate(b.check_in)} → ${longDate(b.check_out)} (${nights} nights)`,
    `Total ${formatMoney(quote.totalCents, quote.currency)} · code ${b.id}`,
    // Not the date itself: an inbox copy would outlive our 30-day deletion promise.
    b.birthday ? "Birthday given for the journey nawal: see the bookings admin page (deleted 7 days after checkout)." : null,
    b.notes ? `Notes: ${b.notes}` : null,
  ].filter(Boolean);
}

export function notifyOwnerConfirmed(env, b) {
  return sendOwner(env, `New direct booking: ${b.check_in} → ${b.check_out} · ${b.name}`, [
    "A direct booking was paid and confirmed.",
    ...bookingSummary(b),
    "Next: tell Mango Properties about the stay, and create the guest's journey page.",
  ]);
}

export function notifyOwnerReview(env, b, reason) {
  return sendOwner(
    env,
    `Action needed: confirm or release booking ${b.id}`,
    [
      `A guest's card is authorized but the booking couldn't be confirmed automatically: ${reason}`,
      ...bookingSummary(b),
      "Check the Airbnb calendar, then press Confirm (charges the card) or Release (cancels the hold, no charge). Card holds expire after about 7 days.",
    ],
    "Confirm or release it",
  );
}

export function notifyOwnerReleased(env, b, reason) {
  return sendOwner(env, `Direct booking released (no charge): ${b.id}`, [
    `The card hold was cancelled and the guest was told: ${reason}`,
    ...bookingSummary(b),
  ]);
}

export function notifyOwnerConflict(env, b, events) {
  return sendOwner(env, `Possible double booking: ${b.check_in} → ${b.check_out}`, [
    "A confirmed direct booking overlaps an Airbnb reservation:",
    ...bookingSummary(b),
    ...events.map((e) => `Airbnb: ${e.start} → ${e.end} (${e.summary || "no title"})`),
    "Check both calendars now.",
  ]);
}

export function notifyOwnerSyncProblem(env, { lastOk, error, bookingOn }) {
  return sendOwner(env, "Templia: Airbnb calendar sync is not working", [
    `The last good copy of the Airbnb calendar is from ${lastOk || "never"}.`,
    error ? `Last error: ${error}` : null,
    bookingOn
      ? "Direct bookings are still open. Each checkout re-reads Airbnb live and refuses to charge if it can't, so this is safe, but please check the AIRBNB_ICAL_URL secret."
      : "Direct bookings are switched off.",
  ].filter(Boolean));
}

// ---------------------------------------------------------------------------
// Optional webhook (e.g. a Home Assistant webhook trigger). Never throws.
// ---------------------------------------------------------------------------

export async function notifyWebhook(env, event, b) {
  if (!env.NOTIFY_WEBHOOK_URL) return;
  try {
    await fetch(env.NOTIFY_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event,
        booking: b && {
          id: b.id,
          status: b.status,
          check_in: b.check_in,
          check_out: b.check_out,
          guests: b.guests,
          name: b.name,
          total_cents: b.total_cents,
          currency: b.currency,
        },
      }),
    });
  } catch (err) {
    console.error("notify webhook failed:", err && err.message);
  }
}

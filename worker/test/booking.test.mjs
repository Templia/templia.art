// Offline tests for direct booking (no network, no D1).
// Run: node worker/test/booking.test.mjs
import assert from "node:assert/strict";
import {
  SETTING_DEFAULTS,
  coerceSettings,
  computeQuote,
  minNightsFor,
  newBookingId,
  parseMoney,
  parseTaxes,
  readinessProblems,
  ruleProblem,
} from "../src/booking-core.js";
import { mergeRanges, validateGuest } from "../src/booking-api.js";
import { buildExportIcs, conflictingEvents, isAirbnbReservation } from "../src/booking-sync.js";
import { formEncode, signPayload, verifyStripeWebhook } from "../src/booking-stripe.js";
import { parseIcalEvents } from "../src/ical.js";

let failures = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log("ok  ", name))
    .catch((e) => { failures++; console.log("FAIL", name, "\n    ", e.message); });
}

const settings = { ...SETTING_DEFAULTS, base_nightly_cents: 20000, weekend_nightly_cents: 25000, cleaning_fee_cents: 6000, taxes: [{ name: "ISH", pct: 5 }] };
// 2026-12-04 is a Friday.
const NOW = new Date("2026-12-04T15:00:00Z");

await test("quotes nights, weekend price, cleaning and tax", () => {
  const q = computeQuote("2026-12-10", "2026-12-14", settings, []); // Thu, Fri, Sat, Sun nights
  assert.deepEqual(q.nightly.map((n) => n.cents), [20000, 25000, 25000, 20000]);
  assert.equal(q.nightsCents, 90000);
  assert.equal(q.cleaningCents, 6000);
  assert.equal(q.taxes[0].cents, 4800); // 5% of 960.00
  assert.equal(q.totalCents, 100800);
  assert.equal(q.nights, 4);
});

await test("newest seasonal price wins and sets its own minimum", () => {
  const overrides = [
    { id: 1, start: "2026-12-20", end: "2027-01-05", nightly_cents: 40000, min_nights: 5, label: "Holidays" },
    { id: 2, start: "2026-12-30", end: "2027-01-02", nightly_cents: 60000, min_nights: null, label: "NYE" },
  ];
  const q = computeQuote("2026-12-29", "2027-01-03", settings, overrides);
  assert.deepEqual(q.nightly.map((n) => n.cents), [40000, 60000, 60000, 60000, 40000]);
  assert.equal(minNightsFor("2026-12-29", settings, overrides), 5);
  assert.equal(minNightsFor("2026-12-10", settings, overrides), 3);
});

await test("rules: lead time, minimum, maximum, guests", () => {
  assert.equal(ruleProblem({ checkIn: "2026-12-05", checkOut: "2026-12-09" }, settings, [], NOW).code, "too_soon");
  assert.equal(ruleProblem({ checkIn: "2026-12-10", checkOut: "2026-12-12" }, settings, [], NOW).code, "min_nights");
  assert.equal(ruleProblem({ checkIn: "2026-12-10", checkOut: "2027-02-10" }, settings, [], NOW).code, "max_nights");
  assert.equal(ruleProblem({ checkIn: "2026-12-10", checkOut: "2026-12-14", guests: 5 }, settings, [], NOW).code, "invalid_guests");
  assert.equal(ruleProblem({ checkIn: "2026-02-30", checkOut: "2026-03-04" }, settings, [], NOW).code, "invalid_dates");
  assert.equal(ruleProblem({ checkIn: "2026-12-14", checkOut: "2026-12-10" }, settings, [], NOW).code, "invalid_range");
  assert.equal(ruleProblem({ checkIn: "2026-12-10", checkOut: "2026-12-14", guests: 4 }, settings, [], NOW), null);
  // Tulum is UTC-5: at 03:00 UTC on Dec 5 it is still Dec 4 there.
  assert.equal(ruleProblem({ checkIn: "2026-12-06", checkOut: "2026-12-09" }, settings, [], new Date("2026-12-05T03:00:00Z")), null);
});

await test("money and tax parsing", () => {
  assert.equal(parseMoney("220"), 22000);
  assert.equal(parseMoney("$1,250.5"), 125050);
  assert.equal(parseMoney("", { optional: true }), null);
  assert.throws(() => parseMoney("12.345"));
  assert.throws(() => parseMoney("abc"));
  assert.deepEqual(parseTaxes("ISH (lodging tax) = 5\n\nIVA: 16%"), [{ name: "ISH (lodging tax)", pct: 5 }, { name: "IVA", pct: 16 }]);
  assert.throws(() => parseTaxes("ISH five"));
});

await test("admin settings form is validated", () => {
  const { values, errors } = coerceSettings({ enabled: "on", currency: "USD", base_nightly_cents: "220", weekend_nightly_cents: "", min_nights: "3", taxes: "ISH = 5" });
  assert.deepEqual(errors, []);
  assert.equal(values.enabled, true);
  assert.equal(values.currency, "usd");
  assert.equal(values.base_nightly_cents, 22000);
  assert.equal(values.weekend_nightly_cents, null);
  const bad = coerceSettings({ min_nights: "two", currency: "dollars" });
  assert.equal(bad.errors.length, 2);
});

await test("booking stays closed until prices and secrets exist", () => {
  assert.equal(readinessProblems(SETTING_DEFAULTS, {}).length, 4);
  assert.deepEqual(readinessProblems(settings, { STRIPE_SECRET_KEY: "x", STRIPE_WEBHOOK_SECRET: "y", AIRBNB_ICAL_URL: "z" }), []);
});

await test("guest form validation", () => {
  const ok = validateGuest({ name: "Ana López", email: "Ana@Example.com ", agree: true, locale: "es", birthday: "1990-05-01" });
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.guest.email, "ana@example.com");
  assert.equal(ok.guest.locale, "es");
  const bad = validateGuest({ name: "A", email: "nope", birthday: "1990-13-01" });
  assert.deepEqual(Object.keys(bad.errors).sort(), ["agree", "birthday", "email", "name"]);
});

await test("ranges merge for the public calendar", () => {
  assert.deepEqual(
    mergeRanges([{ start: "2026-12-10", end: "2026-12-12" }, { start: "2026-12-01", end: "2026-12-05" }, { start: "2026-12-12", end: "2026-12-15" }, { start: "2026-12-04", end: "2026-12-06" }]),
    [{ start: "2026-12-01", end: "2026-12-06" }, { start: "2026-12-10", end: "2026-12-15" }],
  );
});

await test("Airbnb events: conflicts and reservation vs block", () => {
  const ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261212\r\nDTEND;VALUE=DATE:20261215\r\nSUMMARY:Reserved\r\nUID:abc@airbnb.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  const ev = parseIcalEvents(ics).map((e) => ({ start: e.start.toISOString().slice(0, 10), end: e.end.toISOString().slice(0, 10), summary: e.summary }));
  assert.equal(conflictingEvents(ev, "2026-12-10", "2026-12-12").length, 0); // checkout on their arrival day is fine
  assert.equal(conflictingEvents(ev, "2026-12-15", "2026-12-18").length, 0);
  assert.equal(conflictingEvents(ev, "2026-12-14", "2026-12-18").length, 1);
  assert.equal(isAirbnbReservation("Reserved"), true);
  assert.equal(isAirbnbReservation("Airbnb (Not available)"), false);
});

await test("export feed has dates but no guest names, and round-trips", () => {
  const ics = buildExportIcs(
    [{ id: "TPL-ABC234", check_in: "2026-12-10", check_out: "2026-12-14", name: "Secret Guest" }],
    [{ id: "manual:1a2b3c4d", start: "2027-01-02", end: "2027-01-04" }],
  );
  assert.ok(!ics.includes("Secret Guest"));
  assert.ok(ics.includes("DTSTART;VALUE=DATE:20261210"));
  const parsed = parseIcalEvents(ics);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].uid, "TPL-ABC234@templia.art");
});

await test("Stripe form encoding", () => {
  const s = formEncode({ a: 1, line_items: [{ price_data: { currency: "usd", unit_amount: 5 } }], meta: { k: "v" }, skip: null }).toString();
  assert.equal(decodeURIComponent(s), "a=1&line_items[0][price_data][currency]=usd&line_items[0][price_data][unit_amount]=5&meta[k]=v");
});

await test("Stripe webhook signature: valid, tampered, stale", async () => {
  const secret = "whsec_test";
  const payload = JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "cs_1" } } });
  const t = 1_800_000_000;
  const sig = await signPayload(secret, t, payload);
  assert.equal((await verifyStripeWebhook(payload, `t=${t},v1=${sig}`, secret, t + 10)).type, "checkout.session.completed");
  assert.equal(await verifyStripeWebhook(payload + " ", `t=${t},v1=${sig}`, secret, t + 10), null);
  assert.equal(await verifyStripeWebhook(payload, `t=${t},v1=${sig}`, secret, t + 1000), null);
  assert.equal(await verifyStripeWebhook(payload, `t=${t},v1=${sig}`, "whsec_other", t + 10), null);
  assert.equal(await verifyStripeWebhook(payload, null, secret, t), null);
});

await test("booking codes are readable", () => {
  for (let i = 0; i < 50; i++) assert.match(newBookingId(), /^TPL-[2-9A-HJKMNP-Z]{6}$/);
});

if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}

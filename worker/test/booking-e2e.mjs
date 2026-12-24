// End-to-end test of direct booking against `wrangler dev` with a local D1
// database and stand-ins for Airbnb's calendar and Stripe (no network).
//
// Run from worker/:  npm run test:e2e
//
// It starts a stub server on :8790, applies migrations to the local D1,
// starts `wrangler dev` on :8787 and walks through the booking scenarios.

import assert from "node:assert/strict";
import http from "node:http";
import { spawn, execSync } from "node:child_process";
import { signPayload } from "../src/booking-stripe.js";

const STUB = 8790;
const WORKER = 8787;
const BASE = `http://localhost:${WORKER}`;
const WEBHOOK_SECRET = "whsec_e2e";

// ---------------------------------------------------------------------------
// Stub: Airbnb calendar + Stripe API
// ---------------------------------------------------------------------------

const airbnb = { down: false, events: [] };
const stripe = { sessions: new Map(), intents: new Map(), refunds: [], n: 0 };

function ics(events) {
  const ev = events
    .map((e, i) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${e.start.replace(/-/g, "")}\r\nDTEND;VALUE=DATE:${e.end.replace(/-/g, "")}\r\nUID:${i}-${e.start}@airbnb.com\r\nSUMMARY:${e.summary || "Reserved"}\r\nEND:VEVENT\r\n`)
    .join("");
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Airbnb Inc//Hosting Calendar//EN\r\n${ev}END:VCALENDAR\r\n`;
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}

const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${STUB}`);
  const body = await readBody(req);
  const send = (status, obj) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (url.pathname === "/airbnb.ics") {
    if (airbnb.down) return send(500, { error: "down" });
    res.writeHead(200, { "Content-Type": "text/calendar" });
    return res.end(ics(airbnb.events));
  }
  let m;
  if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
    const p = new URLSearchParams(body);
    const id = `cs_test_${++stripe.n}`;
    const s = {
      id,
      object: "checkout.session",
      status: "open",
      url: `http://localhost:${STUB}/pay/${id}`,
      payment_intent: null,
      client_reference_id: p.get("client_reference_id"),
      metadata: { booking_id: p.get("metadata[booking_id]") },
      amount_total: Number(p.get("line_items[0][price_data][unit_amount]")),
      capture_method: p.get("payment_intent_data[capture_method]"),
      expires_at: Number(p.get("expires_at")),
      success_url: p.get("success_url"),
    };
    stripe.sessions.set(id, s);
    return send(200, s);
  }
  if ((m = url.pathname.match(/^\/v1\/checkout\/sessions\/([^/]+)$/)) && req.method === "GET") {
    const s = stripe.sessions.get(m[1]);
    return s ? send(200, s) : send(404, { error: { message: "No such session" } });
  }
  if ((m = url.pathname.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/))) {
    const s = stripe.sessions.get(m[1]);
    if (!s || s.status !== "open") return send(400, { error: { message: "Session is not open" } });
    s.status = "expired";
    return send(200, s);
  }
  if ((m = url.pathname.match(/^\/v1\/payment_intents\/([^/]+)$/))) {
    const pi = stripe.intents.get(m[1]);
    return pi ? send(200, pi) : send(404, { error: { message: "No such payment_intent" } });
  }
  if ((m = url.pathname.match(/^\/v1\/payment_intents\/([^/]+)\/(capture|cancel)$/))) {
    const pi = stripe.intents.get(m[1]);
    if (!pi || pi.status !== "requires_capture") return send(400, { error: { message: `cannot ${m[2]} in ${pi?.status}` } });
    pi.status = m[2] === "capture" ? "succeeded" : "canceled";
    return send(200, pi);
  }
  if (req.method === "POST" && url.pathname === "/v1/refunds") {
    const p = new URLSearchParams(body);
    const r = { id: `re_${stripe.refunds.length + 1}`, payment_intent: p.get("payment_intent"), amount: Number(p.get("amount")) };
    stripe.refunds.push(r);
    return send(200, r);
  }
  send(404, { error: { message: `stub: no route ${req.method} ${url.pathname}` } });
});

/** The guest "pays": session completes and the card is authorized. */
function pay(sessionId) {
  const s = stripe.sessions.get(sessionId);
  assert.equal(s.status, "open", "session should be open before paying");
  const pi = { id: `pi_${sessionId}`, object: "payment_intent", status: "requires_capture", amount: s.amount_total };
  stripe.intents.set(pi.id, pi);
  s.status = "complete";
  s.payment_intent = pi.id;
  return { session: s, pi };
}

async function sendWebhook(type, object) {
  const payload = JSON.stringify({ id: `evt_${Date.now()}`, type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = await signPayload(WEBHOOK_SECRET, t, payload);
  return fetch(`${BASE}/api/book/stripe-webhook`, { method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${sig}`, "Content-Type": "application/json" }, body: payload });
}

// ---------------------------------------------------------------------------
// Worker helpers
// ---------------------------------------------------------------------------

let clock = new Date("2026-12-04T15:00:00Z"); // shifted between scenarios so the hold rate limit doesn't kick in
const advance = (hours) => (clock = new Date(clock.getTime() + hours * 3600e3));

async function api(path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Test-Now": clock.toISOString(), Origin: "https://templia.art", ...headers },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function admin(fields) {
  const res = await fetch(`${BASE}/visits/bookings`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  const loc = res.headers.get("location") || "";
  const q = new URL(loc, BASE).searchParams;
  return { status: res.status, msg: q.get("msg"), err: q.get("err") };
}

async function cron() {
  const r = await fetch(`${BASE}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("*/15 * * * *")}`, { signal: AbortSignal.timeout(30000) });
  assert.equal(r.status, 200);
  await new Promise((r) => setTimeout(r, 300)); // waitUntil work
}

function d1(sql) {
  const out = execSync(`npx wrangler d1 execute templia-subscriptions --local --json --command ${JSON.stringify(sql)}`, { stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out.toString())[0].results;
}

async function waitForLog(text, ms = 3000) {
  for (let t = 0; t < ms; t += 100) {
    if (log.includes(text)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

const guest = (o = {}) => ({ name: "Ana López", email: "ana@example.com", phone: "+52 984 000 0000", guests: 2, locale: "en", agree: true, ...o });

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failures++;
    console.log("FAIL", name, "\n    ", e.message);
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

await new Promise((r) => stub.listen(STUB, r));
execSync("rm -rf .wrangler/state/v3/d1");
execSync("npx wrangler d1 migrations apply templia-subscriptions --local", { stdio: "ignore" });

const vars = {
  TEST_CLOCK: "1",
  VISITS_LOCAL_NO_AUTH: "1",
  AIRBNB_ICAL_URL: `http://localhost:${STUB}/airbnb.ics`,
  STRIPE_SECRET_KEY: "sk_test_e2e",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_API_BASE: `http://localhost:${STUB}/v1`,
  BOOKING_EXPORT_TOKEN: "exporttoken123",
  OWNER_EMAIL: "owner@example.com",
  SITE_URL: "https://templia.art",
};
const wrangler = spawn(
  "npx",
  ["wrangler", "dev", "-c", "wrangler.toml", "-c", "test/availability-stub/wrangler.toml", "--local", "--port", String(WORKER), ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
  // Keep the Worker's calls to the local stub off any HTTP(S) proxy.
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1", HTTP_PROXY: "", HTTPS_PROXY: "", http_proxy: "", https_proxy: "" } },
);
let log = "";
wrangler.stdout.on("data", (d) => (log += d));
wrangler.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`${BASE}/api/book/calendar`);
    if (r.status) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 1000));
}

try {
  await test("closed until the owner sets prices", async () => {
    const r = await api("/api/book/calendar?from=2026-12-01&to=2027-01-31");
    assert.equal(r.status, 200);
    assert.equal(r.data.open, false);
    const q = await api("/api/book/quote?checkin=2026-12-10&checkout=2026-12-14&guests=2");
    assert.equal(q.status, 503);
  });

  await test("admin: save prices and open booking", async () => {
    const r = await admin({ action: "save_settings", enabled: "on", currency: "usd", base_nightly_cents: "200", weekend_nightly_cents: "250", cleaning_fee_cents: "60", taxes: "ISH = 5", min_nights: "3", max_nights: "28", max_guests: "4", lead_days: "2", max_advance_days: "365", policy_en: "Policy EN", policy_es: "Política ES" });
    assert.equal(r.status, 303);
    assert.equal(r.msg, "Saved.", r.err);
    const add = await admin({ action: "add_rate", start: "2026-12-24", end: "2027-01-02", nightly: "400", min_nights: "5", label: "Holidays" });
    assert.equal(add.msg, "Seasonal price added.", add.err);
  });

  await test("cron copies Airbnb's calendar", async () => {
    airbnb.events = [{ start: "2026-12-18", end: "2026-12-21", summary: "Reserved" }, { start: "2027-01-10", end: "2027-01-12", summary: "Airbnb (Not available)" }];
    await cron();
    const rows = d1("SELECT start, end FROM calendar_blocks WHERE source='airbnb' ORDER BY start");
    assert.deepEqual(rows.map((r) => r.start), ["2026-12-18", "2027-01-10"]);
    const cal = await api("/api/book/calendar?from=2026-12-01&to=2027-01-31");
    assert.equal(cal.data.open, true);
    assert.deepEqual(cal.data.unavailable, [{ start: "2026-12-18", end: "2026-12-21" }, { start: "2027-01-10", end: "2027-01-12" }]);
    assert.equal(cal.data.prices["2026-12-10"], 20000);
    assert.equal(cal.data.prices["2026-12-11"], 25000);
    assert.equal(cal.data.prices["2026-12-25"], 40000);
    assert.equal(cal.data.rules.earliestCheckIn, "2026-12-06");
  });

  await test("quote: breakdown, unavailable dates, seasonal minimum", async () => {
    const q = await api("/api/book/quote?checkin=2026-12-10&checkout=2026-12-14&guests=2");
    assert.equal(q.status, 200);
    assert.equal(q.data.available, true);
    assert.equal(q.data.quote.totalCents, 100800);
    const busy = await api("/api/book/quote?checkin=2026-12-17&checkout=2026-12-20&guests=2");
    assert.equal(busy.data.available, false);
    const short = await api("/api/book/quote?checkin=2026-12-26&checkout=2026-12-29&guests=2");
    assert.equal(short.status, 422);
    assert.equal(short.data.error, "min_nights");
  });

  let happy;
  await test("checkout holds the dates and opens Stripe with manual capture", async () => {
    const r = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2026-12-10", checkOut: "2026-12-14", ...guest({ birthday: "1990-05-01", notes: "Arriving late" }) } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.url, /\/pay\/cs_test_/);
    happy = r.data;
    const s = stripe.sessions.get(r.data.sessionId);
    assert.equal(s.capture_method, "manual");
    assert.equal(s.amount_total, 100800);
    assert.match(s.success_url, /\/book\/confirmed\/\?id=TPL-/);
    const again = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2026-12-12", checkOut: "2026-12-16", ...guest({ email: "other@example.com" }) } });
    assert.equal(again.status, 409, "overlapping hold must be refused");
  });

  await test("webhook: dates still free -> card captured, booking confirmed", async () => {
    const { session, pi } = pay(happy.sessionId);
    const w = await sendWebhook("checkout.session.completed", session);
    assert.equal(w.status, 200);
    assert.equal(stripe.intents.get(pi.id).status, "succeeded");
    const st = await api(`/api/book/status?id=${happy.id}&session_id=${happy.sessionId}`);
    assert.equal(st.data.status, "confirmed");
    assert.equal(st.data.name, undefined, "status must not leak personal data");
    const again = await sendWebhook("checkout.session.completed", session); // Stripe retries
    assert.equal(again.status, 200);
    assert.ok(await waitForLog("Your Templia stay is confirmed"), "guest email (dry run) should be logged");
    assert.ok(await waitForLog("New direct booking"), "owner email (dry run) should be logged");
  });

  await test("agents see a confirmed direct stay before Airbnb imports it", async () => {
    const r = await api("/api/availability?from=2026-12-09&to=2026-12-15");
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.available, false);
    assert.deepEqual(r.data.blockedRanges, [{ start: "2026-12-10", end: "2026-12-14", nights: 4, summary: "Not available" }]);
    const airbnbDates = await api("/api/availability?from=2026-12-18&to=2026-12-21");
    assert.equal(airbnbDates.data.blockedRanges[0].summary, "Reserved");
    const open = await api("/api/availability?from=2026-12-14&to=2026-12-18");
    assert.equal(open.data.available, true, "checkout day is free for the next guest");
  });

  await test("bad webhook signature is rejected", async () => {
    const r = await fetch(`${BASE}/api/book/stripe-webhook`, { method: "POST", headers: { "Stripe-Signature": "t=1,v1=deadbeef" }, body: "{}" });
    assert.equal(r.status, 400);
  });

  await test("export feed for Airbnb lists the booking without the name", async () => {
    const r = await fetch(`${BASE}/api/book/calendar/exporttoken123.ics`);
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.ok(text.includes(`UID:${happy.id}@templia.art`));
    assert.ok(text.includes("DTSTART;VALUE=DATE:20261210"));
    assert.ok(!text.includes("Ana"));
    assert.equal((await fetch(`${BASE}/api/book/calendar/wrong.ics`)).status, 404);
  });

  await test("Airbnb booking lands during payment -> authorization cancelled, never charged", async () => {
    advance(2);
    const r = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-01-20", checkOut: "2027-01-24", ...guest({ email: "late@example.com", locale: "es" }) } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    airbnb.events.push({ start: "2027-01-22", end: "2027-01-25", summary: "Reserved" });
    const { session, pi } = pay(r.data.sessionId);
    await sendWebhook("checkout.session.completed", session);
    assert.equal(stripe.intents.get(pi.id).status, "canceled");
    const st = await api(`/api/book/status?id=${r.data.id}&session_id=${r.data.sessionId}`);
    assert.equal(st.data.status, "released");
    assert.ok(await waitForLog("No pudimos confirmar tus fechas"), "Spanish release email should be logged");
  });

  await test("Airbnb unreachable at checkout -> refuse to sell (fail closed)", async () => {
    advance(2);
    airbnb.down = true;
    const r = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-02-01", checkOut: "2027-02-05", ...guest() } });
    assert.equal(r.status, 503);
    assert.equal(r.data.error, "calendar_unavailable");
    airbnb.down = false;
  });

  await test("Airbnb unreachable after payment -> review; owner confirms and card is charged", async () => {
    advance(2);
    const r = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-02-01", checkOut: "2027-02-05", ...guest({ email: "review@example.com" }) } });
    assert.equal(r.status, 200);
    airbnb.down = true;
    const { session, pi } = pay(r.data.sessionId);
    await sendWebhook("checkout.session.completed", session);
    airbnb.down = false;
    assert.equal(stripe.intents.get(pi.id).status, "requires_capture", "must not charge without checking Airbnb");
    assert.equal((await api(`/api/book/status?id=${r.data.id}&session_id=${r.data.sessionId}`)).data.status, "review");
    const page = await (await fetch(`${BASE}/visits/bookings`)).text();
    assert.ok(page.includes("Needs your decision"));
    const c = await admin({ action: "confirm_review", id: r.data.id });
    assert.ok(c.msg && c.msg.includes("confirmed and charged"), c.err);
    assert.equal(stripe.intents.get(pi.id).status, "succeeded");
  });

  await test("guest backs out of Stripe -> dates freed immediately", async () => {
    advance(2);
    const r = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-03-01", checkOut: "2027-03-05", ...guest() } });
    assert.equal(r.status, 200);
    const rel = await api("/api/book/release", { method: "POST", body: { id: r.data.id, sessionId: r.data.sessionId } });
    assert.equal(rel.data.released, true);
    assert.equal(stripe.sessions.get(r.data.sessionId).status, "expired");
    const wrong = await api("/api/book/release", { method: "POST", body: { id: r.data.id, sessionId: "cs_wrong" } });
    assert.equal(wrong.status, 404);
    const retry = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-03-01", checkOut: "2027-03-05", ...guest() } });
    assert.equal(retry.status, 200, "same dates bookable again");
  });

  await test("webhook never arrives -> the confirmation page finishes the booking", async () => {
    advance(2);
    const r = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-04-01", checkOut: "2027-04-05", ...guest() } });
    const { pi } = pay(r.data.sessionId);
    const st = await api(`/api/book/status?id=${r.data.id}&session_id=${r.data.sessionId}`);
    assert.equal(st.data.status, "confirmed");
    assert.equal(stripe.intents.get(pi.id).status, "succeeded");
  });

  await test("hold expires when the guest abandons checkout", async () => {
    advance(2);
    const r = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-05-01", checkOut: "2027-05-05", ...guest() } });
    assert.equal(r.status, 200);
    advance(1); // past the 35-minute hold
    const again = await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-05-02", checkOut: "2027-05-06", ...guest({ email: "next@example.com" }) } });
    assert.equal(again.status, 200, "expired hold must not block");
  });

  await test("too many holds from one visitor are throttled", async () => {
    advance(2);
    const dates = [["2027-06-01", "2027-06-04"], ["2027-06-05", "2027-06-08"], ["2027-06-09", "2027-06-12"], ["2027-06-13", "2027-06-16"], ["2027-06-17", "2027-06-20"]];
    const codes = [];
    for (const [a, b] of dates) codes.push((await api("/api/book/checkout", { method: "POST", body: { checkIn: a, checkOut: b, ...guest() } })).status);
    assert.deepEqual(codes, [200, 200, 200, 200, 429]);
  });

  await test("admin: block dates, then cancel + partial refund", async () => {
    const b = await admin({ action: "add_block", start: "2027-07-01", end: "2027-07-10", note: "Owner stay" });
    assert.equal(b.msg, "Dates blocked.", b.err);
    const cal = await api("/api/book/calendar?from=2027-07-01&to=2027-07-31");
    assert.deepEqual(cal.data.unavailable[0], { start: "2027-07-01", end: "2027-07-10" });
    const agents = await api("/api/availability?from=2027-07-08&to=2027-07-12");
    assert.equal(agents.data.reason, "2 of 4 night(s) are blocked");
    const feed = await (await fetch(`${BASE}/api/book/calendar/exporttoken123.ics`)).text();
    assert.ok(feed.includes("DTSTART;VALUE=DATE:20270701"));

    const noTick = await admin({ action: "cancel_booking", id: happy.id, refund: "500" });
    assert.ok(noTick.err);
    const tooMuch = await admin({ action: "cancel_booking", id: happy.id, refund: "5000", sure: "yes" });
    assert.ok(tooMuch.err && tooMuch.err.includes("most you can refund"));
    const c = await admin({ action: "cancel_booking", id: happy.id, refund: "504", sure: "yes" });
    assert.ok(c.msg && c.msg.includes("cancelled"), c.err);
    assert.equal(stripe.refunds.at(-1).amount, 50400);
    const q = await api("/api/book/quote?checkin=2026-12-10&checkout=2026-12-14&guests=2");
    assert.equal(q.data.available, true, "cancelled dates are free again");
  });

  await test("conflict alert when Airbnb and a direct stay overlap", async () => {
    // Confirmed direct stay Apr 1–5 from above; an Airbnb reservation appears on top of it.
    airbnb.events.push({ start: "2027-04-03", end: "2027-04-06", summary: "Reserved" });
    await cron();
    assert.ok(await waitForLog("Possible double booking"));
    const page = await (await fetch(`${BASE}/visits/bookings`)).text();
    assert.ok(page.includes("<h2>Double booking</h2>"));
    const before = log.split("Possible double booking").length;
    await cron();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(log.split("Possible double booking").length, before, "alert is sent once, not every 15 minutes");
  });

  await test("birth dates are deleted a week after checkout, or when a booking falls through", async () => {
    const day = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
    const row = (id, status, checkOut, updated) =>
      `('${id}','${status}','${day(-60)}','${checkOut}',2,'T','t@example.com','1990-05-01','en','usd',1,'{}','${updated}','${updated}')`;
    d1(`INSERT INTO bookings (id,status,check_in,check_out,guests,name,email,birthday,locale,currency,total_cents,quote_json,created_at,updated_at) VALUES ${[
      row("BD-OLD", "confirmed", day(-9), day(-60)),
      row("BD-RECENT", "confirmed", day(-3), day(-60)),
      row("BD-CANCELLED", "cancelled", day(20), day(-2)),
    ].join(",")}`);
    await cron();
    const rows = d1("SELECT id, birthday FROM bookings WHERE id LIKE 'BD-%' ORDER BY id");
    assert.deepEqual(rows.map((r) => [r.id, r.birthday]), [["BD-CANCELLED", null], ["BD-OLD", null], ["BD-RECENT", "1990-05-01"]]);
    d1("DELETE FROM bookings WHERE id LIKE 'BD-%'");
    assert.ok(!log.includes("1990-05-01"), "birth dates must not be emailed or logged");
  });

  await test("admin page renders and escapes", async () => {
    advance(2);
    await api("/api/book/checkout", { method: "POST", body: { checkIn: "2027-08-01", checkOut: "2027-08-05", ...guest({ name: "<script>x</script>", email: "xss@example.com" }) } });
    const r = await fetch(`${BASE}/visits/bookings`);
    const html = await r.text();
    assert.equal(r.status, 200);
    assert.ok(html.includes("Direct bookings"));
    assert.ok(!html.includes("<script>x</script>"));
    assert.ok(html.includes("exporttoken123.ics"));
  });
} finally {
  if (process.env.E2E_LOG) (await import("node:fs")).writeFileSync(process.env.E2E_LOG, log);
  wrangler.kill("SIGTERM");
  try { execSync("pkill -f workerd", { stdio: "ignore" }); } catch {}
  stub.closeAllConnections();
  stub.close();
  if (failures) {
    console.log("\n--- wrangler log (tail) ---\n" + log.split("\n").slice(-60).join("\n"));
    console.log(`\n${failures} failed`);
  }
  process.exit(failures ? 1 : 0);
}

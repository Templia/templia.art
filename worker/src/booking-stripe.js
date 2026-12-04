// Minimal Stripe client (fetch + form encoding, no SDK) and webhook
// signature verification with WebCrypto.
//
// Payments are "authorize now, capture after we re-check the calendar":
// Checkout runs with capture_method=manual, so the guest's card is only
// held. The webhook captures it once the dates are confirmed free, or
// cancels the authorization (the guest is never charged) if they aren't.

const STRIPE_API = "https://api.stripe.com/v1";
const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Flatten nested objects into Stripe's form encoding: a[b][0][c]=v */
export function formEncode(obj, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === "object") formEncode(item, `${key}[${i}]`, out);
        else out.append(`${key}[${i}]`, String(item));
      });
    } else if (typeof v === "object") {
      formEncode(v, key, out);
    } else {
      out.append(key, String(v));
    }
  }
  return out;
}

// Local testing only: STRIPE_API_BASE may point at a stub on localhost.
function apiBase(env) {
  const base = env.STRIPE_API_BASE;
  if (base && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(base)) return base.replace(/\/$/, "");
  return STRIPE_API;
}

export async function stripeRequest(env, method, path, params = null, { idempotencyKey } = {}) {
  if (!env.STRIPE_SECRET_KEY) throw new Error("STRIPE_SECRET_KEY is not set");
  const headers = {
    Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
    "Stripe-Version": "2024-06-20",
  };
  let body;
  if (params) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = formEncode(params).toString();
  }
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(`${apiBase(env)}${path}`, { method, headers, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    const err = new Error(`Stripe ${method} ${path}: ${msg}`);
    err.stripe = data?.error;
    err.status = res.status;
    throw err;
  }
  return data;
}

export function createCheckoutSession(env, booking, { siteUrl, productName, description, expiresAt }) {
  return stripeRequest(
    env,
    "POST",
    "/checkout/sessions",
    {
      mode: "payment",
      locale: booking.locale === "es" ? "es" : "en",
      customer_email: booking.email,
      client_reference_id: booking.id,
      expires_at: Math.floor(expiresAt.getTime() / 1000),
      success_url: `${siteUrl}/book/confirmed/?id=${encodeURIComponent(booking.id)}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/book/?checkin=${booking.checkIn}&checkout=${booking.checkOut}&guests=${booking.guests}&cancelled=1`,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: booking.currency,
            unit_amount: booking.totalCents,
            product_data: { name: productName, description },
          },
        },
      ],
      payment_intent_data: {
        capture_method: "manual",
        description: `${productName} · ${booking.id}`,
        metadata: { booking_id: booking.id, check_in: booking.checkIn, check_out: booking.checkOut },
      },
      metadata: { booking_id: booking.id },
    },
    { idempotencyKey: `checkout-${booking.id}` },
  );
}

export const retrievePaymentIntent = (env, id) => stripeRequest(env, "GET", `/payment_intents/${encodeURIComponent(id)}`);
export const capturePaymentIntent = (env, id) =>
  stripeRequest(env, "POST", `/payment_intents/${encodeURIComponent(id)}/capture`, {}, { idempotencyKey: `capture-${id}` });
export const cancelPaymentIntent = (env, id) =>
  stripeRequest(env, "POST", `/payment_intents/${encodeURIComponent(id)}/cancel`, {}, { idempotencyKey: `cancel-${id}` });
export const expireCheckoutSession = (env, id) =>
  stripeRequest(env, "POST", `/checkout/sessions/${encodeURIComponent(id)}/expire`, {});
export const createRefund = (env, paymentIntent, amountCents, key) =>
  stripeRequest(env, "POST", "/refunds", { payment_intent: paymentIntent, amount: amountCents }, { idempotencyKey: key });

// ---------------------------------------------------------------------------
// Webhook signature (Stripe-Signature: t=..., v1=...)
// ---------------------------------------------------------------------------

function hex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signPayload(secret, timestamp, payload) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
}

function safeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Returns the parsed event if the signature is valid and fresh, else null. */
export async function verifyStripeWebhook(payload, header, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!header || !secret) return null;
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(nowSeconds - t) > SIGNATURE_TOLERANCE_SECONDS) return null;
  const signatures = header
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.startsWith("v1="))
    .map((p) => p.slice(3));
  const expected = await signPayload(secret, parts.t, payload);
  if (!signatures.some((s) => safeEqualHex(s, expected))) return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

# Direct booking — templia.art/book

Guests pick dates on **templia.art/book**, pay with Stripe, and get a confirmation
email. Airbnb stays the main channel; the two calendars sync both ways. Everything
runs on the existing `templia-markdown-for-agents` Worker and its D1 database —
nothing new to host, no monthly fee (Stripe takes its per-payment fee).

## How it stays safe from double bookings

```
Guest picks dates ─► /api/book/checkout
                       1. rules (min nights, lead time, guests)
                       2. reads Airbnb's calendar LIVE — if it can't, it refuses (fail closed)
                       3. holds the dates in D1 (atomic; a second guest gets "unavailable")
                       4. opens Stripe Checkout — card is AUTHORIZED, not charged
Guest pays ─► Stripe webhook (or the confirmation page, or the cron as back-up)
                       5. reads Airbnb LIVE again + checks D1
                          free      → capture: guest charged, booking confirmed, emails
                          taken     → cancel authorization: guest never charged, emails
                          can't tell→ "review": you decide in the admin page
Every 15 min (cron) ─► copy Airbnb calendar to D1, expire abandoned holds,
                       alert you if the sync breaks or a stay overlaps an Airbnb reservation
Airbnb ─► imports /api/book/calendar/<token>.ics (confirmed direct stays + your blocks)
```

Card authorizations last about 7 days, so a booking in "review" must be confirmed
or released within that time.

## Files

| Where | What |
|---|---|
| `migrations/0004_direct_bookings.sql` | tables: bookings, calendar_blocks, rate_overrides, booking_settings |
| `src/booking-core.js` | settings, prices, rules, availability, holds |
| `src/booking-sync.js` | Airbnb → D1 sync, export feed for Airbnb, sync-health alert |
| `src/booking-stripe.js` | Stripe calls (no SDK) and webhook signature check |
| `src/booking-api.js` | public API + finalize (capture / release / review) |
| `src/booking-admin.js` | owner admin at `/visits/bookings` |
| `src/booking-emails.js` | guest emails (EN/ES), owner emails, optional webhook |
| `src/booking-cron.js` | 15-minute housekeeping |
| `../src/app/book/`, `../src/components/Booking*.tsx` | guest pages `/book` and `/book/confirmed` |
| `ops/backup-d1.sh` | nightly D1 backup on OptiFlex → Synology |
| `ops/home-assistant-booking.yaml` | optional HA notifications |
| `test/booking.test.mjs`, `test/booking-e2e.mjs` | offline tests; e2e runs `wrangler dev` with stub Airbnb + Stripe |

## Going live — step by step

Do steps 1–8 with Stripe **test** keys first, make a test booking with card
`4242 4242 4242 4242`, then repeat steps 1 and 4 with live keys.

1. **Stripe keys.** Stripe dashboard › Developers › API keys. Best is a *restricted*
   key with write access to Checkout Sessions, PaymentIntents and Refunds.
2. **Stripe webhook.** Developers › Webhooks › Add endpoint
   `https://templia.art/api/book/stripe-webhook`, events
   `checkout.session.completed` and `checkout.session.expired`. Copy the signing secret.
3. **Airbnb calendar link.** Airbnb › Listing › Calendar › Availability ›
   *Connect calendars* › **Export calendar** — copy the `.ics` URL. It contains a
   private token, so it's a secret, not a config value.
4. **Secrets** (from `worker/`):
   ```bash
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   npx wrangler secret put AIRBNB_ICAL_URL
   openssl rand -hex 24 | npx wrangler secret put BOOKING_EXPORT_TOKEN
   openssl rand -hex 24 | npx wrangler secret put HOLD_SALT
   # optional: npx wrangler secret put NOTIFY_WEBHOOK_URL   (see ops/home-assistant-booking.yaml)
   ```
   `OWNER_EMAIL`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `RESEND_API_KEY` are already
   set for the visits page and journey emails; booking reuses them.
5. **Database + deploy:**
   ```bash
   npx wrangler d1 migrations apply templia-subscriptions --remote
   npm test
   npx wrangler deploy
   ```
6. **Site:** merge to `main`; the GitHub Pages workflow builds `/book` and `/book/confirmed`.
   Until booking is opened, `/book` shows "opens soon" with the Airbnb link.
7. **Admin:** open `https://templia.art/visits/bookings` (same Cloudflare Access login as
   `/visits`). Check in a private window that it asks you to sign in. Then:
   - *Read Airbnb now* — should show the number of Airbnb entries;
   - set nightly price, weekend price, cleaning fee, **taxes** (agree the lines with
     your contador — e.g. ISH), cancellation policy (EN + ES);
   - add seasonal prices (holidays) and owner blocks;
   - tick **Open direct booking** and save.
8. **Airbnb import:** copy the *Feed for Airbnb to import* URL from the admin page into
   Airbnb › Calendar › Availability › Connect another calendar › **Import**.
9. **Backups on OptiFlex:** follow the header of `ops/backup-d1.sh` (cron at 03:15).
10. **Point guests to it:** once a real booking has gone through, add "Book direct" links
    (landing page `static-root/index.html`, footer, `public/api/property.json`
    `links.booking`, llms.txt, the agent skill).

## Daily use

- **New booking** → you get an email (and an HA notification if set up). Tell Mango
  Properties and create the guest's journey page as usual (`guests/*.md`); the
  admin page shows the guest's birthday for the nawal until 7 days after checkout,
  when it is deleted (the Privacy page promises 30 days; backups are kept 20).
- **"Action needed" email** → open the admin page, check Airbnb, press *Confirm & charge*
  or *Release*.
- **Cancelling** → admin › Upcoming › *Cancel / refund*: enter the refund your policy
  allows; Stripe refunds it and the dates free up on both calendars. Write to the guest
  yourself.
- **"Airbnb calendar sync is not working" email** → usually the Airbnb export URL
  changed; update the `AIRBNB_ICAL_URL` secret. Checkout refuses to sell while Airbnb
  can't be read, so nothing gets double-booked meanwhile.

## Limits worth knowing

- Airbnb reads our feed on its own schedule (often hours). In that window an Airbnb
  guest could book dates just sold directly. The 15-minute cron then emails you
  *Possible double booking* and the admin page shows it in red. With a 2-day minimum
  lead time and low direct volume this is rare; if it becomes common, move to a
  channel manager with Airbnb API access (OwnerRez, Hospitable).
- Workers Free plan: 10 ms CPU per request and 5 cron triggers per account (this Worker
  uses 2). If the dashboard shows CPU-limit errors, the $5/month Workers Paid plan
  removes them.
- Taxes are percentages on nights + cleaning, shown to the guest at checkout. Invoices
  (CFDI) are not generated — handle them with your accountant.

## Local development

```bash
cd worker
npm test            # offline unit tests
npm run test:e2e    # wrangler dev + local D1 + stub Airbnb/Stripe, 18 scenarios
```

For clicking around: run `wrangler dev` with `--var TEST_CLOCK:1 --var VISITS_LOCAL_NO_AUTH:1`
plus stub values (see the top of `test/booking-e2e.mjs`), and start the site with
`NEXT_PUBLIC_API_BASE=http://localhost:8787 npm run dev`.

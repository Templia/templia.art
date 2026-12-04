"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Locale } from "@/lib/i18n";
import { LanguageToggle } from "@/components/LanguageToggle";
import {
  API_BASE,
  BOOK_STRINGS,
  PENDING_KEY,
  addDays,
  initialLocale,
  longDate,
  money,
  nightsBetween,
  type BookCalendar,
  type Quote,
} from "@/lib/booking";

const MONTHS_AHEAD = 13;

function monthStart(iso: string) {
  return iso.slice(0, 7) + "-01";
}

function addMonths(firstOfMonth: string, n: number) {
  const d = new Date(firstOfMonth + "T12:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + n, 1);
  return d.toISOString().slice(0, 10);
}

function monthLabel(firstOfMonth: string, locale: Locale) {
  const d = new Date(firstOfMonth + "T12:00:00Z");
  const opts = { timeZone: "UTC" } as const;
  const month = d.toLocaleDateString(locale === "es" ? "es-MX" : "en-US", { month: "long", ...opts });
  return `${month.charAt(0).toUpperCase()}${month.slice(1)} ${d.getUTCFullYear()}`;
}

function daysInMonth(firstOfMonth: string) {
  const d = new Date(firstOfMonth + "T12:00:00Z");
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
}

type Field = "name" | "email" | "agree";

export function BookingWidget() {
  const [locale, setLocale] = useState<Locale>("en");
  const t = BOOK_STRINGS[locale];

  const [cal, setCal] = useState<BookCalendar | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [month, setMonth] = useState<string | null>(null);

  const [checkIn, setCheckIn] = useState<string | null>(null);
  const [checkOut, setCheckOut] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [guests, setGuests] = useState(2);

  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteState, setQuoteState] = useState<"idle" | "loading" | "unavailable" | "error">("idle");

  const [form, setForm] = useState({ name: "", email: "", phone: "", birthday: "", notes: "", agree: false });
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [cancelledNotice, setCancelledNotice] = useState(false);

  // --- load calendar, restore dates from the URL, release an abandoned checkout ---
  const loadCalendar = useCallback(async () => {
    const today = new Date().toISOString().slice(0, 10);
    const to = addMonths(monthStart(today), MONTHS_AHEAD);
    try {
      const res = await fetch(`${API_BASE}/api/book/calendar?from=${addDays(today, -1)}&to=${to}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data: BookCalendar = await res.json();
      setCal(data);
      setMonth((m) => m ?? monthStart(data.rules.earliestCheckIn));
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    setLocale(initialLocale());
    const q = new URLSearchParams(window.location.search);
    const ci = q.get("checkin");
    const co = q.get("checkout");
    const g = Number(q.get("guests"));
    if (ci && /^\d{4}-\d{2}-\d{2}$/.test(ci)) {
      setCheckIn(ci);
      setMonth(monthStart(ci));
      if (co && /^\d{4}-\d{2}-\d{2}$/.test(co) && co > ci) setCheckOut(co);
    }
    if (g >= 1 && g <= 12) setGuests(g);

    (async () => {
      if (q.get("cancelled") === "1") {
        setCancelledNotice(true);
        try {
          const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || "null");
          if (pending?.id && pending?.sessionId) {
            await fetch(`${API_BASE}/api/book/release`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(pending),
            });
          }
          sessionStorage.removeItem(PENDING_KEY);
        } catch {
          // the hold expires by itself anyway
        }
      }
      await loadCalendar();
    })();
  }, [loadCalendar]);

  // --- availability helpers ---
  const nightBlocked = useCallback(
    (d: string) => !!cal?.unavailable.some((r) => r.start <= d && d < r.end),
    [cal],
  );

  const minNightsFor = useCallback(
    (ci: string) => {
      if (!cal) return 1;
      const m = [...cal.rules.minNightsByRange].reverse().find((r) => r.start <= ci && ci < r.end);
      return m ? m.minNights : cal.rules.minNights;
    },
    [cal],
  );

  const canCheckIn = useCallback(
    (d: string) => !!cal && d >= cal.rules.earliestCheckIn && d <= cal.rules.latestCheckIn && !nightBlocked(d),
    [cal, nightBlocked],
  );

  /** First blocked night after check-in — check-out can't be later than it. */
  const lastCheckOut = useMemo(() => {
    if (!cal || !checkIn) return null;
    const next = cal.unavailable.filter((r) => r.start > checkIn).map((r) => r.start).sort()[0];
    const cap = addDays(checkIn, cal.rules.maxNights);
    return next && next < cap ? next : cap;
  }, [cal, checkIn]);

  const canCheckOut = useCallback(
    (d: string) =>
      !!checkIn && !!lastCheckOut && d > checkIn && d <= lastCheckOut && nightsBetween(checkIn, d) >= minNightsFor(checkIn),
    [checkIn, lastCheckOut, minNightsFor],
  );

  function pick(d: string) {
    setSubmitError(null);
    if (checkIn && !checkOut && canCheckOut(d)) {
      setCheckOut(d);
      return;
    }
    if (canCheckIn(d)) {
      setCheckIn(d);
      setCheckOut(null);
      setQuote(null);
      setQuoteState("idle");
    }
  }

  function clearDates() {
    setCheckIn(null);
    setCheckOut(null);
    setQuote(null);
    setQuoteState("idle");
  }

  // --- quote ---
  useEffect(() => {
    if (!checkIn || !checkOut || !cal?.open) return;
    let cancelled = false;
    setQuoteState("loading");
    fetch(`${API_BASE}/api/book/quote?checkin=${checkIn}&checkout=${checkOut}&guests=${guests}`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (res.ok && data.available) {
          setQuote(data.quote);
          setQuoteState("idle");
        } else if (res.ok) {
          setQuote(null);
          setQuoteState("unavailable");
        } else {
          setQuote(null);
          setQuoteState("error");
          setSubmitError(data.message || t.errors.generic);
        }
      })
      .catch(() => !cancelled && setQuoteState("error"));
    return () => {
      cancelled = true;
    };
  }, [checkIn, checkOut, guests, cal?.open, t.errors.generic]);

  // --- submit ---
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!checkIn || !checkOut || !quote) return;
    const errs: Partial<Record<Field, string>> = {};
    if (form.name.trim().length < 2) errs.name = t.fieldRequired;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(form.email.trim())) errs.email = t.fieldEmail;
    if (!form.agree) errs.agree = t.fieldAgree;
    setFieldErrors(errs);
    if (Object.keys(errs).length) return;

    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(`${API_BASE}/api/book/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkIn, checkOut, guests, locale, ...form, name: form.name.trim(), email: form.email.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.url) {
        try {
          sessionStorage.setItem(PENDING_KEY, JSON.stringify({ id: data.id, sessionId: data.sessionId }));
        } catch {}
        window.location.href = data.url;
        return;
      }
      if (data.error === "unavailable") {
        clearDates();
        loadCalendar();
      }
      setSubmitError(t.errors[data.error] || data.message || t.errors.generic);
    } catch {
      setSubmitError(t.errors.generic);
    }
    setSubmitting(false);
  }

  // --- render ---
  if (loadError) {
    return (
      <Shell locale={locale} setLocale={setLocale}>
        <p className="text-center text-foreground/70">{t.loadError}</p>
      </Shell>
    );
  }
  if (!cal || !month) {
    return (
      <Shell locale={locale} setLocale={setLocale}>
        <p className="text-center text-foreground/50 animate-pulse">{t.loading}</p>
      </Shell>
    );
  }
  if (!cal.open) {
    return (
      <Shell locale={locale} setLocale={setLocale}>
        <div className="max-w-md mx-auto text-center border border-gold/20 rounded-2xl p-8">
          <h2 className="font-[family-name:var(--font-cormorant)] text-2xl text-gold mb-3">{t.closedTitle}</h2>
          <p className="text-foreground/70 mb-6">{t.closedBody}</p>
          <div className="flex flex-wrap justify-center gap-3">
            <a href="https://stay.templia.art" className="px-5 py-2.5 rounded-full border border-gold/60 text-gold text-sm tracking-[0.15em] uppercase hover:bg-gold/10">
              {t.bookOnAirbnb}
            </a>
            <a href={`mailto:${cal.contact}`} className="px-5 py-2.5 rounded-full border border-foreground/20 text-foreground/70 text-sm tracking-[0.15em] uppercase hover:border-gold/40">
              {t.emailUs}
            </a>
          </div>
        </div>
      </Shell>
    );
  }

  const firstMonth = monthStart(cal.rules.earliestCheckIn);
  const lastMonth = addMonths(firstMonth, MONTHS_AHEAD - 1);
  const months = [month, addMonths(month, 1)];
  const rangeEnd = checkOut ?? (checkIn && hover && canCheckOut(hover) ? hover : null);
  const nights = checkIn && checkOut ? nightsBetween(checkIn, checkOut) : 0;
  const minHere = checkIn ? minNightsFor(checkIn) : cal.rules.minNights;
  const policy = locale === "es" ? cal.policy.es : cal.policy.en;

  return (
    <Shell locale={locale} setLocale={setLocale}>
      {cancelledNotice && (
        <p role="status" className="max-w-3xl mx-auto mb-6 text-sm text-foreground/80 border border-gold/30 rounded-xl px-4 py-3">
          {t.cancelled}
        </p>
      )}

      <div className="grid gap-8 lg:grid-cols-[1fr_340px] max-w-5xl mx-auto">
        {/* Calendar */}
        <section aria-label={t.pickCheckIn}>
          <div className="flex items-center justify-between mb-4">
            <p className="text-sm text-foreground/70">
              {!checkIn || checkOut ? t.pickCheckIn : t.pickCheckOut}
              <span className="text-foreground/40"> · {t.minStay(minHere)}</span>
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                aria-label={t.prev}
                disabled={month <= firstMonth}
                onClick={() => setMonth(addMonths(month, -1))}
                className="w-9 h-9 rounded-full border border-gold/30 text-gold disabled:opacity-20 hover:bg-gold/10"
              >
                ‹
              </button>
              <button
                type="button"
                aria-label={t.next}
                disabled={addMonths(month, 1) >= lastMonth}
                onClick={() => setMonth(addMonths(month, 1))}
                className="w-9 h-9 rounded-full border border-gold/30 text-gold disabled:opacity-20 hover:bg-gold/10"
              >
                ›
              </button>
            </div>
          </div>

          <div className="grid gap-6 sm:grid-cols-2">
            {months.map((m, idx) => (
              <div key={m} className={idx === 1 ? "hidden sm:block" : ""}>
                <h3 className="font-[family-name:var(--font-cormorant)] text-xl text-gold mb-2 text-center">{monthLabel(m, locale)}</h3>
                <div className="grid grid-cols-7 gap-1 text-center text-[11px] text-foreground/40 mb-1">
                  {t.weekdays.map((w, i) => (
                    <span key={i}>{w}</span>
                  ))}
                </div>
                <div className="grid grid-cols-7 gap-1">
                  {Array.from({ length: new Date(m + "T12:00:00Z").getUTCDay() }).map((_, i) => (
                    <span key={`b${i}`} />
                  ))}
                  {Array.from({ length: daysInMonth(m) }).map((_, i) => {
                    const d = addDays(m, i);
                    const selectable = checkIn && !checkOut ? canCheckOut(d) || canCheckIn(d) : canCheckIn(d);
                    const isEdge = d === checkIn || d === rangeEnd;
                    const inRange = checkIn && rangeEnd && d > checkIn && d < rangeEnd;
                    const blocked = nightBlocked(d) || d < cal.rules.earliestCheckIn;
                    const price = cal.prices[d];
                    return (
                      <button
                        key={d}
                        type="button"
                        disabled={!selectable}
                        onClick={() => pick(d)}
                        onMouseEnter={() => setHover(d)}
                        onMouseLeave={() => setHover(null)}
                        aria-label={longDate(d, locale)}
                        aria-pressed={isEdge || undefined}
                        className={[
                          "aspect-square rounded-lg flex flex-col items-center justify-center text-sm transition-colors",
                          isEdge
                            ? "bg-gold text-background font-semibold"
                            : inRange
                              ? "bg-gold/20 text-foreground"
                              : selectable
                                ? "hover:bg-gold/10 text-foreground"
                                : blocked
                                  ? "text-foreground/20 line-through decoration-foreground/20"
                                  : "text-foreground/25",
                        ].join(" ")}
                      >
                        <span>{Number(d.slice(8))}</span>
                        {price && !blocked && !isEdge ? (
                          <span className="text-[9px] leading-none text-foreground/40 mt-0.5">{money(price, cal.currency, locale)}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-6 text-sm italic font-[family-name:var(--font-cormorant)] text-gold/60 text-center">{t.stayNote}</p>
        </section>

        {/* Summary + form */}
        <aside className="border border-gold/20 rounded-2xl p-5 h-fit lg:sticky lg:top-8">
          <div className="grid grid-cols-2 gap-2 mb-4">
            <div className="border border-foreground/10 rounded-lg px-3 py-2">
              <div className="text-[10px] uppercase tracking-[0.2em] text-foreground/40">{t.checkIn}</div>
              <div className="text-sm">{checkIn ? longDate(checkIn, locale) : "—"}</div>
            </div>
            <div className="border border-foreground/10 rounded-lg px-3 py-2">
              <div className="text-[10px] uppercase tracking-[0.2em] text-foreground/40">{t.checkOut}</div>
              <div className="text-sm">{checkOut ? longDate(checkOut, locale) : "—"}</div>
            </div>
          </div>

          <label className="flex items-center justify-between text-sm mb-4">
            <span className="text-foreground/60">{t.guests}</span>
            <select
              value={guests}
              onChange={(e) => setGuests(Number(e.target.value))}
              className="bg-background border border-foreground/20 rounded-lg px-3 py-1.5"
            >
              {Array.from({ length: cal.rules.maxGuests }).map((_, i) => (
                <option key={i + 1} value={i + 1}>
                  {i + 1}
                </option>
              ))}
            </select>
          </label>

          {checkIn && (
            <button type="button" onClick={clearDates} className="text-xs text-foreground/40 hover:text-gold mb-4">
              {t.clear}
            </button>
          )}

          {quoteState === "loading" && <p className="text-sm text-foreground/50 animate-pulse">{t.checking}</p>}
          {quoteState === "unavailable" && <p className="text-sm text-[#e06c5f]">{t.unavailable}</p>}

          {quote && nights > 0 && (
            <>
              <dl className="text-sm space-y-1.5 border-t border-foreground/10 pt-4 mb-5">
                <Row k={t.nights(quote.nights)} v={money(quote.nightsCents, quote.currency, locale)} />
                {quote.cleaningCents > 0 && <Row k={t.cleaning} v={money(quote.cleaningCents, quote.currency, locale)} />}
                {quote.taxes.map((x) => (
                  <Row key={x.name} k={`${x.name} (${x.pct}%)`} v={money(x.cents, quote.currency, locale)} />
                ))}
                <div className="flex justify-between border-t border-foreground/10 pt-2 mt-2 text-base">
                  <dt className="text-gold">{t.total}</dt>
                  <dd className="font-semibold">{money(quote.totalCents, quote.currency, locale)}</dd>
                </div>
              </dl>

              <form onSubmit={submit} noValidate className="space-y-3">
                <h3 className="font-[family-name:var(--font-cormorant)] text-xl text-gold">{t.yourDetails}</h3>
                <Input label={t.name} value={form.name} error={fieldErrors.name} autoComplete="name" onChange={(v) => setForm({ ...form, name: v })} />
                <Input label={t.email} type="email" value={form.email} error={fieldErrors.email} autoComplete="email" onChange={(v) => setForm({ ...form, email: v })} />
                <Input label={t.phone} type="tel" value={form.phone} hint={t.phoneHint} autoComplete="tel" onChange={(v) => setForm({ ...form, phone: v })} />
                <Input label={t.birthday} type="date" value={form.birthday} hint={t.birthdayHint} onChange={(v) => setForm({ ...form, birthday: v })} />
                <label className="block text-xs text-foreground/50">
                  {t.notes}
                  <textarea
                    value={form.notes}
                    maxLength={1000}
                    rows={2}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                    className="mt-1 w-full bg-background border border-foreground/20 rounded-lg px-3 py-2 text-sm text-foreground"
                  />
                </label>

                <div className="text-xs text-foreground/50 border border-foreground/10 rounded-lg p-3 space-y-2">
                  <p>
                    <span className="text-foreground/70">{t.policyTitle}: </span>
                    {policy}
                  </p>
                  <p>{t.houseRules}</p>
                </div>
                <label className="flex gap-2 items-start text-sm">
                  <input
                    type="checkbox"
                    checked={form.agree}
                    onChange={(e) => setForm({ ...form, agree: e.target.checked })}
                    className="mt-1 accent-[#c9a84c]"
                  />
                  <span>
                    {t.agree}
                    {fieldErrors.agree && <span className="block text-xs text-[#e06c5f]">{fieldErrors.agree}</span>}
                  </span>
                </label>

                {submitError && (
                  <p role="alert" className="text-sm text-[#e06c5f]">
                    {submitError}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-3 rounded-full bg-gold text-background text-sm tracking-[0.15em] uppercase font-medium disabled:opacity-60 hover:bg-gold-light transition-colors"
                >
                  {submitting ? t.paying : t.pay}
                </button>
                <p className="text-[11px] text-foreground/40 leading-relaxed">{t.payNote}</p>
              </form>
            </>
          )}
          {submitError && !quote && (
            <p role="alert" className="text-sm text-[#e06c5f]">
              {submitError}
            </p>
          )}
        </aside>
      </div>
    </Shell>
  );
}

function Shell({ locale, setLocale, children }: { locale: Locale; setLocale: (l: Locale) => void; children: React.ReactNode }) {
  const t = BOOK_STRINGS[locale];
  return (
    <main className="min-h-screen bg-background text-foreground px-4 pt-24 pb-12 md:py-20">
      <LanguageToggle locale={locale} onChange={setLocale} />
      <div className="mayan-divider-thick w-32 mb-8 mx-auto" />
      <h1 className="font-[family-name:var(--font-cormorant)] text-3xl md:text-5xl font-light gold-gradient-text mb-2 text-center">{t.title}</h1>
      <p className="font-[family-name:var(--font-cormorant)] text-base md:text-lg italic text-gold/50 mb-10 text-center">{t.subtitle}</p>
      {children}
    </main>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between">
      <dt className="text-foreground/60">{k}</dt>
      <dd>{v}</dd>
    </div>
  );
}

function Input({
  label,
  value,
  onChange,
  type = "text",
  error,
  hint,
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  error?: string;
  hint?: string;
  autoComplete?: string;
}) {
  return (
    <label className="block text-xs text-foreground/50">
      {label}
      <input
        type={type}
        value={value}
        autoComplete={autoComplete}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!!error || undefined}
        className={`mt-1 w-full bg-background border rounded-lg px-3 py-2 text-sm text-foreground ${error ? "border-[#e06c5f]" : "border-foreground/20"}`}
      />
      {error ? <span className="text-[#e06c5f]">{error}</span> : hint ? <span className="text-foreground/35">{hint}</span> : null}
    </label>
  );
}

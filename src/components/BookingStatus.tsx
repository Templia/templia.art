"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { Locale } from "@/lib/i18n";
import { LanguageToggle } from "@/components/LanguageToggle";
import { API_BASE, PENDING_KEY, initialLocale, longDate, money } from "@/lib/booking";

type Status = "loading" | "pending" | "review" | "confirmed" | "released" | "cancelled" | "notfound";

interface Info {
  id: string;
  status: Status;
  checkIn: string;
  checkOut: string;
  guests: number;
  totalCents: number;
  currency: string;
  locale: Locale;
}

const S = {
  en: {
    loading: "Confirming your booking…",
    pending: "Your payment went through and we're confirming your dates. This usually takes a few seconds.",
    confirmedTitle: "You're booked",
    confirmed: "Your stay at Templia is confirmed. A confirmation email is on its way.",
    reviewTitle: "Almost there",
    review: "Your card is authorized but not yet charged. We're double-checking the calendar by hand and will email you within a few hours. If we can't confirm, the hold is released and you won't be charged.",
    releasedTitle: "We couldn't confirm these dates",
    released: "While you were paying, those dates were booked elsewhere. The payment hold was cancelled, so you won't be charged. We've emailed you the details.",
    notfound: "We couldn't find this booking. If you were charged, please write to stay@templia.art.",
    code: "Booking code",
    dates: "Dates",
    guests: "Guests",
    total: "Total",
    again: "Choose other dates",
    home: "Back to Templia",
    contact: "Questions? stay@templia.art",
  },
  es: {
    loading: "Confirmando tu reserva…",
    pending: "Tu pago se realizó y estamos confirmando tus fechas. Normalmente tarda unos segundos.",
    confirmedTitle: "Reserva confirmada",
    confirmed: "Tu estancia en Templia está confirmada. Te enviamos un correo de confirmación.",
    reviewTitle: "Ya casi",
    review: "Tu tarjeta está autorizada pero aún no se ha cobrado. Estamos revisando el calendario y te escribiremos en unas horas. Si no podemos confirmar, se libera la retención y no se te cobra.",
    releasedTitle: "No pudimos confirmar estas fechas",
    released: "Mientras pagabas, esas fechas se reservaron en otro canal. Cancelamos la retención del pago, así que no se te cobrará. Te enviamos los detalles por correo.",
    notfound: "No encontramos esta reserva. Si se hizo un cargo, escríbenos a stay@templia.art.",
    code: "Código de reserva",
    dates: "Fechas",
    guests: "Huéspedes",
    total: "Total",
    again: "Elegir otras fechas",
    home: "Volver a Templia",
    contact: "¿Preguntas? stay@templia.art",
  },
};

export function BookingStatus() {
  const [locale, setLocale] = useState<Locale>("en");
  const [info, setInfo] = useState<Info | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const t = S[locale];

  useEffect(() => {
    setLocale(initialLocale());
    const q = new URLSearchParams(window.location.search);
    const id = q.get("id");
    const sessionId = q.get("session_id");
    if (!id || !sessionId) {
      setStatus("notfound");
      return;
    }
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      tries++;
      try {
        const res = await fetch(`${API_BASE}/api/book/status?id=${encodeURIComponent(id)}&session_id=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
        if (res.status === 404) return setStatus("notfound");
        const data: Info = await res.json();
        setInfo(data);
        setStatus(data.status);
        if (data.locale && !q.get("lang")) setLocale(data.locale);
        if (data.status !== "pending") {
          try { sessionStorage.removeItem(PENDING_KEY); } catch {}
          return;
        }
      } catch {
        // keep polling
      }
      if (tries < 40) timer = setTimeout(poll, tries < 10 ? 1500 : 4000);
      else setStatus((s) => (s === "loading" ? "pending" : s));
    };
    poll();
    return () => clearTimeout(timer);
  }, []);

  const title =
    status === "confirmed" ? t.confirmedTitle : status === "review" ? t.reviewTitle : status === "released" || status === "cancelled" ? t.releasedTitle : null;
  const body =
    status === "loading" ? t.loading
    : status === "pending" ? t.pending
    : status === "confirmed" ? t.confirmed
    : status === "review" ? t.review
    : status === "released" || status === "cancelled" ? t.released
    : t.notfound;

  return (
    <main className="min-h-screen bg-background text-foreground px-4 pt-24 pb-16 md:py-24 flex flex-col items-center">
      <LanguageToggle locale={locale} onChange={setLocale} />
      <div className="mayan-divider-thick w-32 mb-8" />
      {title && <h1 className="font-[family-name:var(--font-cormorant)] text-3xl md:text-5xl font-light gold-gradient-text mb-6 text-center">{title}</h1>}
      <p role="status" className={`max-w-md text-center text-foreground/80 leading-relaxed mb-8 ${status === "loading" || status === "pending" ? "animate-pulse" : ""}`}>
        {body}
      </p>

      {info && status !== "notfound" && (
        <dl className="w-full max-w-sm border border-gold/20 rounded-2xl p-5 text-sm space-y-2 mb-8">
          <div className="flex justify-between"><dt className="text-foreground/50">{t.code}</dt><dd className="font-mono">{info.id}</dd></div>
          <div className="flex justify-between gap-4"><dt className="text-foreground/50">{t.dates}</dt><dd className="text-right">{longDate(info.checkIn, locale)} → {longDate(info.checkOut, locale)}</dd></div>
          <div className="flex justify-between"><dt className="text-foreground/50">{t.guests}</dt><dd>{info.guests}</dd></div>
          <div className="flex justify-between"><dt className="text-foreground/50">{t.total}</dt><dd>{money(info.totalCents, info.currency, locale)}</dd></div>
        </dl>
      )}

      <div className="flex flex-wrap justify-center gap-3">
        {(status === "released" || status === "cancelled") && (
          <Link href="/book/" className="px-5 py-2.5 rounded-full border border-gold/60 text-gold text-sm tracking-[0.15em] uppercase hover:bg-gold/10">
            {t.again}
          </Link>
        )}
        <Link href="/" className="px-5 py-2.5 rounded-full border border-foreground/20 text-foreground/70 text-sm tracking-[0.15em] uppercase hover:border-gold/40">
          {t.home}
        </Link>
      </div>
      <p className="mt-8 text-xs text-foreground/40">{t.contact}</p>
    </main>
  );
}

// Shared bits for the direct-booking pages (/book, /book/confirmed).
// The API lives on the same origin (Cloudflare Worker, worker/src/booking-api.js).
// Locally, point NEXT_PUBLIC_API_BASE at `wrangler dev` (e.g. http://localhost:8787).

import type { Locale } from "./i18n";

export const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? "";
export const PENDING_KEY = "templia:pendingCheckout";

export interface BookCalendar {
  open: boolean;
  from: string;
  to: string;
  currency: string;
  rules: {
    minNights: number;
    maxNights: number;
    maxGuests: number;
    earliestCheckIn: string;
    latestCheckIn: string;
    minNightsByRange: { start: string; end: string; minNights: number }[];
  };
  unavailable: { start: string; end: string }[];
  prices: Record<string, number>;
  policy: { en: string; es: string };
  contact: string;
}

export interface Quote {
  checkIn: string;
  checkOut: string;
  nights: number;
  nightly: { date: string; cents: number }[];
  nightsCents: number;
  cleaningCents: number;
  taxes: { name: string; pct: number; cents: number }[];
  totalCents: number;
  currency: string;
}

export function addDays(iso: string, n: number): string {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function nightsBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400e3);
}

export function money(cents: number, currency: string, locale: Locale): string {
  const value = cents / 100;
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

export function longDate(iso: string, locale: Locale): string {
  return new Date(iso + "T12:00:00Z").toLocaleDateString(locale === "es" ? "es-MX" : "en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export const BOOK_STRINGS = {
  en: {
    title: "Book your stay",
    subtitle: "Reserve Templia directly with us",
    loading: "Loading the calendar…",
    loadError: "The calendar couldn't be loaded. Please refresh, or write to us.",
    closedTitle: "Direct booking opens soon",
    closedBody: "For now you can book Templia on Airbnb, or write to us and we'll help you directly.",
    bookOnAirbnb: "Book on Airbnb",
    emailUs: "Email us",
    pickCheckIn: "Choose your check-in date",
    pickCheckOut: "Now choose your check-out date",
    minStay: (n: number) => `Minimum stay ${n} nights`,
    checkIn: "Check-in",
    checkOut: "Check-out",
    nights: (n: number) => `${n} night${n === 1 ? "" : "s"}`,
    clear: "Clear dates",
    prev: "Previous month",
    next: "Next month",
    guests: "Guests",
    cleaning: "Cleaning",
    total: "Total",
    checking: "Checking price…",
    unavailable: "Some of those nights aren't available. Please choose other dates.",
    yourDetails: "Your details",
    name: "Full name",
    email: "Email",
    phone: "Phone / WhatsApp",
    phoneHint: "So we can coordinate your arrival",
    birthday: "Birthday (optional)",
    birthdayHint: "We use it to prepare your nawal — your Maya day sign — for your Tzolk'in journey.",
    notes: "Anything we should know? (optional)",
    policyTitle: "Cancellation policy",
    houseRules: "No parties, no pets, no smoking. Check-in from 4:00 PM, check-out by 11:00 AM.",
    agree: "I agree to the house rules and the cancellation policy.",
    pay: "Continue to secure payment",
    paying: "Opening secure payment…",
    payNote: "Payment is handled by Stripe. Your card is only charged once we've confirmed your dates — usually within seconds.",
    cancelled: "Payment wasn't completed, so nothing was charged and your dates were released. You can try again below.",
    fieldRequired: "Please fill this in.",
    fieldEmail: "Please enter a valid email.",
    fieldAgree: "Please accept to continue.",
    errors: {
      unavailable: "Sorry, those dates were just booked. Please pick other dates.",
      calendar_unavailable: "We can't confirm availability right this moment. Please try again in a few minutes.",
      too_many_attempts: "Too many attempts. Please try again later, or write to us.",
      payment_unavailable: "The payment page couldn't be opened. Please try again shortly.",
      generic: "Something went wrong. Please try again, or write to us.",
    } as Record<string, string>,
    weekdays: ["S", "M", "T", "W", "T", "F", "S"],
    stayNote: "Every stay includes a personal Tzolk'in journey, prepared for your dates.",
  },
  es: {
    title: "Reserva tu estancia",
    subtitle: "Reserva Templia directamente con nosotros",
    loading: "Cargando el calendario…",
    loadError: "No se pudo cargar el calendario. Actualiza la página o escríbenos.",
    closedTitle: "La reserva directa abre pronto",
    closedBody: "Por ahora puedes reservar Templia en Airbnb, o escribirnos y te ayudamos directamente.",
    bookOnAirbnb: "Reservar en Airbnb",
    emailUs: "Escríbenos",
    pickCheckIn: "Elige tu fecha de llegada",
    pickCheckOut: "Ahora elige tu fecha de salida",
    minStay: (n: number) => `Estancia mínima de ${n} noches`,
    checkIn: "Llegada",
    checkOut: "Salida",
    nights: (n: number) => `${n} noche${n === 1 ? "" : "s"}`,
    clear: "Borrar fechas",
    prev: "Mes anterior",
    next: "Mes siguiente",
    guests: "Huéspedes",
    cleaning: "Limpieza",
    total: "Total",
    checking: "Calculando precio…",
    unavailable: "Algunas de esas noches no están disponibles. Elige otras fechas.",
    yourDetails: "Tus datos",
    name: "Nombre completo",
    email: "Correo electrónico",
    phone: "Teléfono / WhatsApp",
    phoneHint: "Para coordinar tu llegada",
    birthday: "Fecha de nacimiento (opcional)",
    birthdayHint: "La usamos para preparar tu nawal —tu signo maya— para tu viaje Tzolk'in.",
    notes: "¿Algo que debamos saber? (opcional)",
    policyTitle: "Política de cancelación",
    houseRules: "Sin fiestas, sin mascotas, sin fumar. Llegada a partir de las 4:00 p. m., salida antes de las 11:00 a. m.",
    agree: "Acepto las reglas de la casa y la política de cancelación.",
    pay: "Continuar al pago seguro",
    paying: "Abriendo el pago seguro…",
    payNote: "El pago lo procesa Stripe. Solo se cobra a tu tarjeta cuando confirmamos tus fechas, normalmente en segundos.",
    cancelled: "El pago no se completó, así que no se hizo ningún cargo y tus fechas quedaron libres. Puedes intentarlo de nuevo abajo.",
    fieldRequired: "Completa este campo.",
    fieldEmail: "Escribe un correo válido.",
    fieldAgree: "Acepta para continuar.",
    errors: {
      unavailable: "Lo sentimos, esas fechas se acaban de reservar. Elige otras fechas.",
      calendar_unavailable: "No podemos confirmar la disponibilidad en este momento. Inténtalo de nuevo en unos minutos.",
      too_many_attempts: "Demasiados intentos. Inténtalo más tarde o escríbenos.",
      payment_unavailable: "No se pudo abrir la página de pago. Inténtalo de nuevo en un momento.",
      generic: "Algo salió mal. Inténtalo de nuevo o escríbenos.",
    } as Record<string, string>,
    weekdays: ["D", "L", "M", "M", "J", "V", "S"],
    stayNote: "Cada estancia incluye un viaje Tzolk'in personal, preparado para tus fechas.",
  },
};

export function initialLocale(): Locale {
  if (typeof window === "undefined") return "en";
  const q = new URLSearchParams(window.location.search).get("lang");
  if (q === "es" || q === "en") return q;
  return navigator.language?.toLowerCase().startsWith("es") ? "es" : "en";
}

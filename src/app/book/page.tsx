import type { Metadata } from "next";
import { BookingWidget } from "@/components/BookingWidget";
import { SiteFooter } from "@/components/SiteFooter";

export const metadata: Metadata = {
  title: "Book your stay · Templia Art",
  description:
    "Book Templia directly: a Mayan-inspired 2-bedroom home with a private pool in Aldea Zama, Tulum. Live availability, secure payment, and a personal Tzolk'in journey with every stay.",
  alternates: { canonical: "https://templia.art/book/" },
  openGraph: {
    title: "Book your stay · Templia Art",
    description: "Live availability and direct booking for Templia, Tulum.",
    url: "https://templia.art/book/",
    siteName: "Templia Art",
    type: "website",
    images: [{ url: "/og-image.jpg", width: 1200, height: 630, alt: "Templia Art" }],
  },
};

export default function BookPage() {
  return (
    <>
      <BookingWidget />
      <SiteFooter />
    </>
  );
}

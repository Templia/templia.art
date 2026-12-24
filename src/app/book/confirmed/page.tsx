import type { Metadata } from "next";
import { BookingStatus } from "@/components/BookingStatus";

export const metadata: Metadata = {
  title: "Your booking · Templia Art",
  robots: { index: false, follow: false },
};

export default function BookingConfirmedPage() {
  return <BookingStatus />;
}

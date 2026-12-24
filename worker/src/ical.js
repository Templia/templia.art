// Minimal iCal (RFC 5545) helpers shared by the availability API and the
// booking engine. Just enough for Airbnb / Google VEVENT blocks: line
// unfolding, DTSTART/DTEND/SUMMARY/UID, all-day DATE values.

/** YYYYMMDD (iCal DATE) -> Date at UTC midnight, or null if invalid. */
export function parseIcalDate(str) {
  if (typeof str !== "string") return null;
  const m = str.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) return null;
  const [, y, mo, d] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function unfoldIcalLines(text) {
  // RFC 5545: a line starting with SP or HTAB is a continuation of the previous.
  const raw = text.replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (const line of raw) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

/**
 * Parse VEVENT blocks out of an iCal document and return
 * { start, end, summary, uid } entries (start/end are UTC-midnight Dates).
 * `end` is exclusive. Only all-day (DATE) values are supported — that's what Airbnb sends.
 */
export function parseIcalEvents(icsText) {
  const events = [];
  const lines = unfoldIcalLines(icsText);
  let current = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      current = {};
      continue;
    }
    if (line === "END:VEVENT") {
      if (current && current.start && current.end) {
        events.push(current);
      }
      current = null;
      continue;
    }
    if (!current) continue;

    // Split `NAME;PARAM=VAL:VALUE` into name, params, value.
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const left = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    const [name] = left.split(";");

    if (name === "DTSTART") current.start = parseIcalDate(value);
    else if (name === "DTEND") current.end = parseIcalDate(value);
    else if (name === "SUMMARY") current.summary = value;
    else if (name === "UID") current.uid = value;
  }
  return events;
}

/** True when the text looks like a real calendar document (not an HTML error page). */
export function looksLikeIcal(text) {
  return typeof text === "string" && /BEGIN:VCALENDAR/.test(text) && /END:VCALENDAR/.test(text);
}

export function escapeIcalText(s) {
  return String(s ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** Fold a content line at 75 octets (RFC 5545 §3.1). */
export function foldIcalLine(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const parts = [];
  let current = "";
  let size = 0;
  for (const ch of line) {
    const len = enc.encode(ch).length;
    if (size + len > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += ch;
    size += len;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

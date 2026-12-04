-- Direct bookings (templia.art/book). See worker/BOOKING.md.
-- All dates are YYYY-MM-DD; ranges are [start, end) — end is the checkout /
-- first free day, same as iCal DTEND. Money is integer cents.

CREATE TABLE IF NOT EXISTS bookings (
  id                    TEXT PRIMARY KEY,           -- short code shown to the guest, e.g. TPL-7K3M9Q
  status                TEXT NOT NULL,              -- hold | processing | review | confirmed | released | cancelled
  check_in              TEXT NOT NULL,
  check_out             TEXT NOT NULL,
  guests                INTEGER NOT NULL,
  name                  TEXT NOT NULL,
  email                 TEXT NOT NULL,
  phone                 TEXT,
  birthday              TEXT,                       -- optional, for the Tzolk'in journey nawal
  notes                 TEXT,
  locale                TEXT NOT NULL DEFAULT 'en',
  currency              TEXT NOT NULL,
  total_cents           INTEGER NOT NULL,
  quote_json            TEXT NOT NULL,              -- full price breakdown at booking time
  stripe_session_id     TEXT UNIQUE,
  stripe_payment_intent TEXT,
  hold_expires_at       TEXT,                       -- ISO; a 'hold' past this no longer blocks dates
  status_reason         TEXT,
  refunded_cents        INTEGER NOT NULL DEFAULT 0,
  client_hash           TEXT,                       -- salted hash of the IP, only for hold rate-limiting
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  confirmed_at          TEXT,
  cancelled_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_bookings_status_dates ON bookings (status, check_in, check_out);

-- Dates that are not bookable: copied from Airbnb's calendar every 15 minutes
-- (source = 'airbnb'), or added by hand in the admin page (source = 'manual').
CREATE TABLE IF NOT EXISTS calendar_blocks (
  id          TEXT PRIMARY KEY,                      -- 'airbnb:<uid>' or 'manual:<random>'
  source      TEXT NOT NULL,                         -- airbnb | manual
  start       TEXT NOT NULL,
  end         TEXT NOT NULL,
  summary     TEXT,                                  -- Airbnb: 'Reserved' or 'Airbnb (Not available)'
  note        TEXT,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_calendar_blocks_dates ON calendar_blocks (start, end);

-- Seasonal / holiday prices. Latest row wins where ranges overlap.
CREATE TABLE IF NOT EXISTS rate_overrides (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  start         TEXT NOT NULL,
  end           TEXT NOT NULL,                       -- exclusive
  nightly_cents INTEGER NOT NULL,
  min_nights    INTEGER,                             -- applies when check-in falls in the range
  label         TEXT,
  created_at    TEXT NOT NULL
);

-- Key/value settings edited in the admin page (values are JSON).
CREATE TABLE IF NOT EXISTS booking_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Visitor analytics. ip is raw and deleted after IP_RETENTION_DAYS by the cron.
CREATE TABLE visits (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,              -- unix ms
  day TEXT NOT NULL,                -- YYYY-MM-DD UTC
  page TEXT NOT NULL,
  referrer_host TEXT,
  country TEXT,
  region TEXT,
  browser TEXT,
  os TEXT,
  device TEXT,
  session_id TEXT,
  visitor_hash TEXT,                -- SHA-256(daily salt + ip + ua), for unique estimates
  ip TEXT
);
CREATE INDEX visits_day ON visits(day);
CREATE INDEX visits_ts ON visits(ts);

CREATE TABLE contacts (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  ip TEXT,
  read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX contacts_ts ON contacts(ts);

CREATE TABLE security_events (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  ip TEXT,
  kind TEXT NOT NULL,
  path TEXT,
  detail TEXT
);
CREATE INDEX security_events_ts ON security_events(ts);

CREATE TABLE blocked_ips (
  ip TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  reason TEXT
);

-- One row per day and bucket. The budget guard reads and bumps it in one statement.
CREATE TABLE usage_daily (
  day TEXT NOT NULL,
  bucket TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bucket)
);

-- Runtime switches set from /admin: kill = 'on' | 'off', analytics = 'on' | 'off'.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

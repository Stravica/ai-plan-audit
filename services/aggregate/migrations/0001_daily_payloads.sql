CREATE TABLE daily_payloads (install_id TEXT NOT NULL, calendar_day TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (install_id, calendar_day));
CREATE INDEX daily_payloads_by_day ON daily_payloads (calendar_day, install_id);
CREATE TABLE published_documents (path TEXT PRIMARY KEY, calendar_day TEXT NOT NULL, body TEXT NOT NULL);

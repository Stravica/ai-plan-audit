CREATE TABLE daily_payloads (install_id TEXT NOT NULL, calendar_day TEXT NOT NULL, payload TEXT NOT NULL, received_day TEXT NOT NULL, PRIMARY KEY (install_id, calendar_day));

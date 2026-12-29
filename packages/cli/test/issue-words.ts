// The words that a person reads in the output of issues 1 to 59, as they were settled before the build. {name} is a value.
export const words = {
  reportUnpriced: 'Usage without a price: {model} ({tokens} tokens), excluded from costs marked +. The price is missing for the model or the service tier used.',
  fallbackDriver: 'the main SQLite driver is unavailable, so the WASM SQLite fallback is in use. It refuses stores larger than 64 MiB',
  unknownKinds: 'unknown event kinds kept: {kinds}. Your totals may be low if these events contain usage',
  scanUnknown: '{vendor}: unknown events kept: {count}. Run aiplanaudit doctor to see their kinds and counts.',
  staleNewer: 'price snapshot is {days} days old. Update to AI Plan Audit {version} for new prices: npm install -g aiplanaudit',
  staleNoNewer: 'price snapshot is {days} days old; no newer version is known',
  newerVersion: 'AI Plan Audit {version} is available. Run npm install -g aiplanaudit to update.',
  telemetryValue: 'Unrecognised AIPLANAUDIT_TELEMETRY value: nothing is sent this run, and the saved telemetry setting is now off. Use off to keep it off; to turn it on, set AIPLANAUDIT_TELEMETRY=on, then run aiplanaudit telemetry on.',
  scanNoScan: 'scan conflicts with --no-scan. Remove --no-scan to run aiplanaudit scan.',
  receiptFilter: 'receipt with an id does not accept report filters such as --vendor or --since. Remove the filters, or use receipt --for to make a report receipt.',
  exportFormats: 'export cannot use two different formats from --format, --csv or --ndjson. Choose one format.',
  exportSessionIds: '--full-session-ids requires an HTML export. Use export --format html, or remove --full-session-ids.',
  exportZone: 'export --tz requires an HTML export. Use --format html, or remove --tz.',
  noticeTelemetryOff: 'Your environment variable has turned telemetry off, and it stays off after you remove the variable. Run aiplanaudit telemetry on after removing the variable to turn it back on.',
  noticeUpdateOff: 'Your environment variable turns update checks off only while it is set.',
  noticeBothOff: 'Your environment variable settings have turned telemetry off until you remove the relevant variable and run aiplanaudit telemetry on. Update checks are off only while the environment variable that disables them is set.',
  noClaudeLimits: "No Claude limits are stored; run aiplanaudit quota --fetch to start Claude Code once and store them. Or run aiplanaudit statusline install to store limits through Claude Code's status line (unavailable on native Windows).",
};

export const fill = (text: string, values: Record<string, string | number>): string =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => name in values ? String(values[name]) : whole);

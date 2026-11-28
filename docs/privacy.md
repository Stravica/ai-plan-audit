# Privacy

AI Plan Audit keeps a local SQLite database named `store.db`. It stores usage records, per-file cursors, migration metadata and one allow-listed metadata envelope for every complete transcript line read.

Usage records contain vendor and local machine ids, session links, a hash of the normalised project path, model and tier, token counts, UTC time, local day, reader version, a hash of the source file and its byte offset. Claude transcripts do not supply an account id, so it remains null. Machine ids are random and local.

Raw envelopes may contain ids, timestamps, the model, numeric usage fields including iterations and rate-limit numbers, event and message kinds, content block types without content, vendor version, originator, service tier and session links. The projection drops every field not on that allow-list before the database write.

Quota observations contain vendor, local machine id, hashed or null account id, reported window label and minutes, reported percentage, reset time, observation time, scope and source. Claude status line stdin is projected in memory to those fields only. Spend-limit dollar fields are discarded, and spend observations never appear as quota windows. Codex plan names, credits, limit names and ids, individual limits and reached-state fields are discarded.

The store keeps usage figures, ids, times, model names, service tiers and tool versions without checking the values supplied by the coding tool. Source and project paths are SHA-256 hashes after project separator, drive-letter case and general case normalisation. With no salt or key, these hashes let anyone holding the store confirm guessed paths, Codex account ids or Cursor conversation ids.

The receipts table keeps a deterministic id, an input hash, the receipt JSON and its creation time. Report receipts name hashed or null accounts, machine ids, date coverage, the reader versions found on the filtered records, dedupe rules, unknown event counts, price sources, unpriced models and totals. Reconciliation receipts name the ccusage file by a content hash and include reasoned correction audit entries. Import receipts describe only the input: its canonical schema, source machine ids, record counts, reader versions and timestamp range. Import outcome counts are printed and are not stored in the receipt. Exports never contain clear paths or prompt text. `--all` includes machine and hashed account ids for import.

Import validates one named export file before writing. Valid rows are merged with one receipt in an all-or-nothing transaction under the store lock. A stable event id is shared across machines: a collision keeps the stored machine id, while a newer reader version, timestamp or later offset in the same source file can replace the other record fields. The store's own machine id never changes.

HTML export embeds the filtered `aiplanaudit.report.v1` document. Visible tree labels use vendor and ISO week. The default form omits embedded session rows and machine ids. `--full-session-ids` retains every filtered session row and includes machine ids. Both forms exclude source paths, project keys, prompts and responses. Neither includes executable script or makes external requests. The report is computed on a read-only connection. Output is written to stdout in pieces, waiting when stdout cannot accept more. Afterwards, a short write stores the receipt. A failure to store the receipt produces a warning.

Cursors, raw event envelopes, corrections, receipts and the price snapshot stay on their source machine and are never exported or imported. A correction contains a ccusage content hash, vendor, day, model, category, signed token and integer micro-USD deltas, the user's reason, author `user` and creation time. It never changes a usage record. Imported records contain no cost. The receiving machine prices them from its own local snapshot. Unknown event counts also come only from that machine's raw envelopes, and merged coverage says so.

The aggregate telemetry payload contains only the fields listed in `docs/telemetry-fields.md`. These include the schema, a random resettable install id, the UTC calendar date, CLI version, operating system family and vendors present. Token counts and API-equivalent USD amounts are grouped into ranges for each vendor and model. Quota exchange rates are grouped into ranges for each reported series and model. `daysHistoryHeld` is the exact inclusive span of local calendar days held in the store. Plan names are absent because the readers do not store them. The payload excludes prompts, code, file and project names, branch names, keys, exact amounts, clock times and location data.

Telemetry choice is on by default. Sending is off in this build because `TELEMETRY_SEND_ENABLED` is false. No flag, environment variable or file can enable sending.

With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Queued snapshots stay in `telemetry-queue.json` beside the store. Run `telemetry show` to view the earliest queued snapshot. If the queue is empty, it shows a payload built from your store. It does not queue or send a snapshot.

`telemetry-choice.json` holds your saved on or off choice. `telemetry on` and `telemetry off` write this file. `telemetry off` saves the off choice, clears the queue and replaces the random install id.

With `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice in `telemetry-choice.json`. Setting either variable leaves queued snapshots in place. Other commands do not save the off choice. After you unset the variable, the choice stays off until you run `telemetry on`.

Update checks are off in this build because `FEED_CHECK_ENABLED` is false. No flag, environment variable or file can change that. The configured release feed address is `https://aiplanaudit.app/releases.json`. The feed reader accepts only release metadata and reader version names. `update`, `version --check` and `doctor` make no release feed request. The daily check does not run, and `update-check.json` is not written. Release feed test overrides must use HTTP with `127.0.0.1` or `[::1]`.

Re-parsing reads only the allowed fields in local raw event envelopes already stored. It cannot recover text dropped before the original write. Converted Claude Code and Codex envelopes are marked as converted. Converted Cursor envelopes are deleted.

When tests enable the daily check, `update-check.json` beside the store records the check time. It also records the newer release version, if one exists. The file contains no usage, identity, path or vendor content.

The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. This build sends no aggregate data. The only live product network call is `prices --check`, when you run it. It reads the public LiteLLM model price JSON and models.dev API JSON to check prices. Neither response is stored. Each response is limited to 16 MiB and 25 seconds. Cursor is read from local files only, with no network call.

The repository's manually dispatched reader maintainer runs separately in GitHub Actions. It installs vendor CLIs in runner scratch storage, records only their version output, and scans temporary copies of committed synthetic fixtures. It does not sign in or make a model call. On a reader break, its issue contains only vendor, reader version, vendor CLI version, fixture name, unknown-event count, baseline and the Actions run URL. Tests post only to a loopback sink. This automation is not part of the installed CLI and reads no user data.

`doctor` upgrades stores from earlier test releases by writing under the store lock, then opens the store read-only, runs `PRAGMA quick_check`, measures the database and SQLite sidecar file sizes, and reads aggregate counts. It does not copy or expose stored event envelopes, and its feed line is a local stub that makes no network call.

`AIPLANAUDIT_FORCE_WASM=1` forces the WASM SQLite fallback for diagnostics and tests. The WASM driver writes the same SQLite file format but cannot enable write-ahead logging; one writer is still enforced by the store lock. A scan exports and writes the WASM database once when its transaction commits. An interrupted transaction leaves the prior store file intact.

The lock body contains its host and process id. A local lock is stale only after its process is proven gone. A lock from another host uses the stale age. Legacy bodies without a host are treated as local. An unreadable lock body uses the file modification time and is stale after five minutes.

Status line install records the resolved settings path locally for undo, its hash, whether the file existed, the exact prior and installed `statusLine` members, the resulting file hash and the chained command. The resolved path never enters an export, receipt or report. A config folder reached through any symbolic link is accepted only when its resolved target is an owned folder inside the resolved user home. No other settings member is copied. Capture failure counters contain only failure kinds and counts.

The hook does not load the WASM database. If the native SQLite driver is unavailable, it writes one `nativeDriverUnavailable` capture-failure event beside the store and returns without opening or changing `store.db`.

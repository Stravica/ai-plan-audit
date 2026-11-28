# Data sources

`aiplanaudit scan` reads vendor transcripts; `report`, `quota`, `rate`, `drift`, `prices` and `reconcile` also scan first unless you pass `--no-scan`. This version reads Claude Code JSONL files recursively below these project folders:

- `~/.claude/projects/`
- `~/.config/claude/projects/`
- the `projects/` folder below each `CLAUDE_CONFIG_DIR` entry

`CLAUDE_CONFIG_DIR` entries are separated with the operating system path delimiter: `:` on macOS and Linux, and `;` on Windows. When it is set, its entries replace the two default reads for that run. Default, native Windows and WSL rows still appear in `aiplanaudit sources`; unconfirmed Windows and WSL rows are marked `unprobed` and are not treated as confirmed sources.

Claude Code version values come from the transcript `version` field. A missing field is reported as `unknown`, never guessed. Claude stable record ids use message id, request id and iteration index, with byte offset as the fallback.

For repeated Claude assistant lines with the same message id, request id and iteration index, the last line in that file wins. This keeps the final subagent token count while retaining one stable record id. Reader version `claude-2` re-reads a file once when its cursor was written by an older Claude reader. Records from files no longer on disk remain at their prior reader version and counts.

Codex reads each configured home's `sessions/YYYY/MM/DD/rollout-*.jsonl`, `.jsonl.zst` files and both forms under `archived_sessions/`. `CODEX_HOME` entries are separated by the operating system path delimiter and replace `~/.codex` for that run. The CLI version comes only from `session_meta.payload.cli_version`. Codex stable record ids use the response id where present, else the session id and a digest of the cumulative token total. Unchanged zstd archives are skipped by compressed size and modification time; a changed archive is decompressed from the start and record ids dedupe it.

`session_index.jsonl` is inspected for session ids only. Names and titles are not projected. `logs_2.sqlite` is copied whole with its WAL and shared-memory files into the data folder's `vendor-copies` sub-folder on your computer. The copy is opened read-only for a thread-id to service-tier join when its schema has those columns. Rollout `thread_settings_applied` values take precedence. Busy or locked log databases are counted and skipped.

Codex never reads `auth.json`, `history.jsonl`, `config.toml`, any other database, credentials, login files or unrelated home entries. Native Windows and WSL rows remain `unprobed`.

## Cursor

Cursor token counts come from per-call lines in its local extension-host logs and are not billed figures. Each log time is local with no offset and is converted using the machine's zone rules when read. A coverage line names the earliest log date and warns when conversation history begins earlier. Conversation data alone produces no Cursor report rows. With that data alone, reports show a coverage note about sessions and models, with no token counts.

Cursor data has one cache-write count without a duration. The reader stores it in the 5-minute cache-write field.

Cursor conversation spans come from a copy of `state.vscdb`, its WAL and its shared-memory file. The reader keeps composer identifiers only as hashes. It reads conversation creation, update and checkpoint times, model names, context token totals, header times and user-turn times. Its database queries do not select message text, auth keys or the account email. The usage CSV import reads `User` cells to reject files with more than one user. It also reads `PR Author`, `Repo`, `PR Number`, `Cloud Agent ID` and `Automation ID` cells to count non-blank values. Those five columns contribute to the stored event hash. The values in these six columns are not stored as text.

A log record joins a conversation only when its time falls inside exactly one conversation span. A record outside every span, or inside overlapping spans, uses its log window as the session. Joining does not change token totals.

A Cursor usage CSV supplies billed figures from its first event through its last event. In unfiltered reports, those file events count inside that inclusive span. In those reports, local log records are kept and count only outside imported spans. Billed figures stay separate from API-equivalent value and are shown without a currency label.

The `statusline` hook reads the JSON supplied on stdin and keeps only reported `rate_limits` percentages and reset times. It never keeps session ids, names, prompt ids, paths, repository details, model or cost fields. Claude quota comes only from this hook. Codex quota comes from `rate_limits` blocks in rollouts. Plan names, credit fields and limit identifiers are discarded before storage.

`statusline install` and `statusline remove` access only the user `settings.json`: the one folder named by a single `CLAUDE_CONFIG_DIR` entry, or the home Claude config folder when the variable is absent. A config folder symbolic link is followed only when its resolved target is a folder inside the resolved user home and has the same owner as that home. The resolved settings path is used for the undo record. They never access project, local, managed or account files. Install records only the exact prior `statusLine` member and hashes needed for undo; it does not copy the rest of the settings file.

The CLI reads its own `store.db` for `report`, `reconcile`, `prices`, `receipt`, `export`, `telemetry`, `update`, `sources`, `doctor` and `version`. `AIPLANAUDIT_HOME` changes the data folder. `--store <dir>` overrides it for one run. `sources` reads distinct source versions without loading raw event rows.

`scan` writes usage in one transaction. It reads existing record ids without loading record bodies. `update` retries raw event envelopes written by older readers under the store lock. Converted Claude Code and Codex envelopes are marked as converted. Converted Cursor envelopes are deleted.

`import <file>` reads only the named JSON, NDJSON or CSV export and the store. It does not read vendor files or stdin. It validates every row before opening a writable store. Records and one import receipt are then merged in one transaction under the store lock.

A report applies its window and filters on a read-only connection. It uses the same records for its receipt. A separate short write under the store lock then stores the receipt. Filtered JSON, CSV and NDJSON exports apply their filters in the query. They write rows as they are read, waiting when stdout cannot accept more.

HTML export uses the same record filters. It reads quota observations locally and rate records only across the observation span. Drift is derived from those rates. A short write then stores the HTML receipt, with a warning if it fails. The visible tree shows at most 200 session rows. Embedded JSON omits session rows and machine ids by default. With `--full-session-ids`, the embedded JSON keeps every filtered session row and includes machine ids.

Telemetry payload generation opens the store read-only. Creating the random install id in `meta` uses a short write under the store lock. That writable open can also create or migrate the store and write `machineId` and `firstRun`. `telemetry-choice.json` and `telemetry-queue.json` are beside the store. Neither file contains a clock time.

`reconcile --ccusage <json>` reads the named ccusage 20.0.50 daily JSON file and local store, scanning vendor files first unless you pass `--no-scan`. It refuses a file larger than 10 MiB before reading it and never runs ccusage. Daily rows must sum to the root totals within one micro-USD and a day and model pair may occur only once. A model filter rebuilds the ccusage day total from that model. Priced usage remains comparable when another record is unpriced; unpriced record and token counts and one micro-USD rounding are separate categories. Claude model rows carry ccusage's model cost; Codex model costs remain unknown because the supplied Codex daily shape has cost only at day level. Use the same `--tz` value when producing the ccusage file and running reconciliation. An explicit correction writes one reasoned audit overlay to the `corrections` table and leaves every stored usage record unchanged.

The lock names its host and process. A same-host lock is removed only when its process is provably gone. A lock from another host is removed only after the stale age. A legacy lock without a host is checked as local. An unreadable lock is aged from its file modification time and becomes stale after five minutes.

The shipped price snapshot is local. The only live product network call is `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot.

The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. Sending is off because `TELEMETRY_SEND_ENABLED` is false. The configured release feed is `https://aiplanaudit.app/releases.json`. Update checks are off because `FEED_CHECK_ENABLED` is false. No flag, environment variable or file can enable either. Test overrides for both endpoints must use loopback addresses.

The reader maintainer is separate from the installed CLI, which does not run it. Its workflow has no enabled schedule. The maintainer opens an issue only when a synthetic fixture exceeds its committed unknown-event baseline. It avoids duplicate issues by title. Outside the workflow, its issue endpoint must use HTTP with `127.0.0.1`.

The reader maintainer does not capture Cursor's vendor version and reports it as `not-captured`. It checks Cursor's committed synthetic fixture only.

`update`, `version --check` and `doctor` report that update checks are off without making a release feed request. The daily check does not run in this build. Tests can enable the feed reader. It accepts only `schema`, `version`, `date`, `minNode`, `notesUrl` and `adapters`. `notesUrl` must use HTTPS on the product domain. The `adapters` manifest covers Claude Code and Codex. It refuses bodies over 1 MiB and stops requests after 10 seconds. When tests enable the daily check, its state is written atomically to `update-check.json` beside the store. This happens at most once per 24 hours. Help, `--help`, bare `--version` and the statusline hook do not read or write this state.

`doctor` reads vendor location metadata, capture-failure counters and the local store. Its store integrity probe is `PRAGMA quick_check` on a read-only connection. It reports the packaged price snapshot age and the inert feed state. It makes no network call while the feed switch is off.

The status line hook checks for the native SQLite driver before opening the store. If the native driver is unavailable, capture is skipped and counted for `doctor`; the WASM database is not loaded on the hook path.

AI Plan Audit does not save prompt or response text or Cursor auth keys to `store.db`. It never reads keychains, browser cookies, or other apps' data. A transcript line is parsed in memory only long enough to project an allow-listed metadata envelope; text and clear paths are discarded before storage.

Exports default to every record without machine and account identity fields. `--all` includes those hashed or local identifiers and schema metadata for a later idempotent import. JSON uses schema `aiplanaudit.export.v1`; CSV and NDJSON carry the same record fields.

HTML export produces a local report file with embedded `aiplanaudit.report.v1` JSON, inline styles and inline brand artwork. It cannot be imported as usage records. Embedded JSON omits session rows and machine ids by default. `--full-session-ids` includes every filtered session row with session ids, and includes machine ids. The file has no executable script, external asset or network request. Subscription shows `-` with a `No data` note. Unrecorded reconciliation values show `No data`.

Cursors, raw event envelopes, corrections, receipts and the local price snapshot stay on the machine that read the source files. They are never exported or imported. Imported records carry no stored cost, so the receiving machine prices them with its own snapshot and creates receipts for its own totals.

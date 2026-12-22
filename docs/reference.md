# Technical reference

AI Plan Audit stores your Claude Code, Codex and Cursor usage in a local SQLite store. It captures reported quota windows and stores receipts.

- You can build a self-contained local HTML report and import and export records across machines. Reports include tokens, API-equivalent cost, quota rates, drift, reconciliation and the dated price snapshot.
- Cursor token counts come from its local log and are not billed figures. A Cursor usage export can add billed figures for its own span.
- You can install or remove the Claude statusline hook. Removal restores the saved settings entry byte for byte.

With the telemetry choice on, `telemetry status`, `telemetry on` and bare `telemetry` can queue at most one snapshot per UTC calendar day. With telemetry on, queued snapshots are sent at most once per UTC day, after an ordinary command prints its output.

## Install and run

Requires Node 22.15 or later for both installation and building from source.

```text
npm install -g aiplanaudit
aiplanaudit --help
```

Windows: tested in CI, not yet on a real machine.

History begins when `aiplanaudit scan` first ingests usage. No scheduler is installed; `aiplanaudit statusline install`, unavailable on native Windows, records the settings path, hashes and prior and installed `statusLine` settings for undo. Each statusline capture keeps only rate-limit percentages and reset times. A gap longer than a vendor's own retention window cannot be recovered.

## Build from source for contributors

Requires pnpm 10.32.1.

```text
pnpm install --frozen-lockfile
pnpm build
node packages/cli/bin/aiplanaudit.js --help
```

## Environment

- `AIPLANAUDIT_HOME` changes the CLI data folder; `--store <dir>` overrides it for one run.
- A scan reads Cursor's and Codex's SQLite databases from copies in `vendor-copies`, inside your data folder. Copies follow the data folder set by `--store` or `AIPLANAUDIT_HOME`. On macOS and Linux, new copy folders use mode 0700, and copies use mode 0600.
- The scan tries to remove each copy when reading ends, including on Ctrl-C or SIGTERM, but a copy can be left. Failed removals are reported with the copy folder on stderr; `aiplanaudit doctor` counts leftover folders. Cleanup checks for leftovers from killed runs whenever a writable store opens or a database copy starts. It removes only run folders made by the tool and carrying its `.aiplanaudit-run` marker. Other contents stay in place.
- If a file or symbolic link named `vendor-copies` blocks a required copy, the scan stops without removing it. If the data folder's volume has no room for a required copy, the scan stops and saves nothing.
- On macOS and Linux, the store, `store.db`, is created with mode 0600. SQLite controls the initial permissions of the `-wal`, `-shm` and `-journal` files. On systems other than Windows, opening the store removes group and other permissions from `store.db` and its `-wal`, `-shm` and `-journal` files. Owner permissions stay unchanged.
- Each failed statusline capture writes a `statusline-capture-failures.json.*.event` file in your data folder. When the count reaches 50 or more, that same tick tries to add the events to `statusline-capture-failures.json` and delete them. If the store lock is busy or files cannot be processed, the count can exceed 50. Unreadable events are skipped. `doctor` counts recorded failures and pending events.
- `CLAUDE_CONFIG_DIR` is split with the operating system path delimiter. Its entries replace default Claude reads for that run.
- `CODEX_HOME` is split with the operating system path delimiter. Its entries replace the default Codex home for that run.
- `AIPLANAUDIT_FORCE_WASM=1` forces the bundled WASM SQLite fallback for diagnostics and tests.
- `AIPLANAUDIT_TEST_COPY_FAILURE=ENOSPC` makes a copy fail as if the disk were full, for tests.
- With `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice. With this variable set, any command except `telemetry` or `statusline` also saves the off choice and sends no telemetry. Setting the variable does not clear queued snapshots. After you unset the variable, the choice stays off until you run `aiplanaudit telemetry on`. POSIX: `AIPLANAUDIT_TELEMETRY=off aiplanaudit telemetry status`. PowerShell: `$env:AIPLANAUDIT_TELEMETRY = "off"; aiplanaudit telemetry status`.
- With `DO_NOT_TRACK=1` set, any telemetry command saves the off choice, with the same effect as `AIPLANAUDIT_TELEMETRY=off`. POSIX: `DO_NOT_TRACK=1 aiplanaudit telemetry status`. PowerShell: `$env:DO_NOT_TRACK = "1"; aiplanaudit telemetry status`.
- Set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1` to stop update requests from every command. With either variable set, `version --check`, `doctor` and `update` report that update checks are off and name the variable. The `update` command still re-parses your local raw events. Your update-check choice is not saved. Update checks stay off only while you keep either variable set.

## Aggregate telemetry

Run `aiplanaudit telemetry show` to view every document the next send run would post, in send order. Today's snapshot is built in UTC. This command does not queue or send a snapshot. With telemetry on, sending runs at most once per UTC day after an ordinary command's output, posting one snapshot for each UTC day: today's and any kept ones, oldest first. `aiplanaudit telemetry off` saves the off choice, clears queued snapshots and replaces the random install id.

The telemetry payload excludes prompts, code, file and project names, branch names, keys and clock times. Token counts and USD amounts are grouped into ranges. `daysHistoryHeld` is an exact count of days.

## Troubleshooting

- A scan needs database copies when Codex's `logs_2.sqlite` or Cursor's `state.vscdb` is present. If the `vendor-copies` folder cannot be written when a copy is needed, the whole scan fails and saves nothing. If the folder cannot be opened, the scan reports its path and error on stderr and stops with exit code 3. Without either database, a full scan can run without copies. `aiplanaudit scan --vendor claude` needs no database copy.

## Verb reference

This section is generated from the CLI registry and pinned by a test.

<!-- verb-reference:start -->
### statusline install

install the hook in the user settings file.

Forms:

- `aiplanaudit statusline install [--yes] [--json] [--quiet] [--store <dir>]`

Notes:

- This command changes only the statusLine command in your Claude settings. It adds statusLine or creates settings.json if needed. In a terminal without --yes, it shows the change and asks before writing. With --yes, it writes without asking. It then shows the change. Without a terminal, writing requires --yes. It also writes its own install record and lock. statusline remove can delete a settings file created by install.
- Writes only after explicit yes and records the exact undo.
- A config folder symbolic link is accepted only when it resolves inside the user home to a folder owned by the same user.
- The edit is written to a new file beside the original, then renamed over it. File mode and ownership are preserved. Extended attributes and access-control entries are copied where the system cp supports them. Without a usable cp, the edit proceeds without those attributes and reports that they cannot be kept. If checking cp or copying attributes fails, nothing is written.
- A settings.json symbolic link is kept and the edit goes to its target. The target must be an existing regular file inside your home folder. Its folder must have the same owner as your home folder. Every folder from the target to your home folder must prohibit group and other write access. Hard-linked targets are refused.
- Project, local or managed statusLine values override the user value; disableAllHooks or allowManagedHooksOnly can turn a user status line off.

Examples:

- `aiplanaudit statusline install --yes`

### statusline remove

restore the user settings entry saved at install.

Forms:

- `aiplanaudit statusline remove [--json] [--quiet] [--store <dir>]`

Notes:

- Restores the prior member without another confirmation.
- A changed hook command is refused and left for manual review.

Examples:

- `aiplanaudit statusline remove`

### statusline

capture Claude quota and run the previous status line command.

Forms:

- `aiplanaudit statusline [--quiet] [--store <dir>]`

Notes:

- Reads status line JSON on stdin and never prints capture diagnostics.
- With no install record it skips capture and exits zero.
- When the native SQLite driver is unavailable, capture skips before opening the store and doctor counts the skip.

Examples:

- `aiplanaudit statusline`

### scan

ingest configured local usage files into the store.

Forms:

- `aiplanaudit scan [--vendor <v>] [--json] [--quiet] [--store <dir>]`

Notes:

- Claude Code and Codex are read incrementally. Cursor token counts come from its local log and are not billed figures.
- CLAUDE_CONFIG_DIR entries are split with the operating system path delimiter and replace default reads for that run.
- CODEX_HOME uses the same split and replacement rule for Codex homes.
- The report, quota, rate, drift, prices and reconcile commands scan vendor files first unless --no-scan is passed. Scan and import write records using the same lock; update writes records from stored data without reading vendor files.
- A scan writes its records, raw envelopes, cursors and quota observations in one transaction.

Examples:

- `aiplanaudit scan`
- `aiplanaudit scan --vendor claude --json`

### sources

list local sources, the store and what is never taken, kept or sent.

Forms:

- `aiplanaudit sources [--json] [--quiet] [--store <dir>]`

Notes:

- This reads the location table and store metadata only, never transcript contents.
- prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them.
- Cursor token counts come from its local log and are not billed figures. Without --account or --machine, imported billed figures replace local log counts within each imported span.

Examples:

- `aiplanaudit sources`
- `aiplanaudit sources --json`

### telemetry

show telemetry data or change your telemetry choice.

Forms:

- `aiplanaudit telemetry status [--json] [--quiet] [--store <dir>]`
- `aiplanaudit telemetry show [--json] [--quiet] [--store <dir>]`
- `aiplanaudit telemetry off [--json] [--quiet] [--store <dir>]`
- `aiplanaudit telemetry on [--json] [--quiet] [--store <dir>]`
- `aiplanaudit telemetry [--json] [--quiet] [--store <dir>]`

Notes:

- Running telemetry without an action means telemetry status. The choice is on by default. With the choice on, telemetry status, telemetry on and bare telemetry queue at most one snapshot per UTC calendar day.
- telemetry show prints every document the next send run would post, byte for byte, in send order with today built in UTC. It does not queue or send a snapshot.
- telemetry off saves the off choice, clears queued snapshots and replaces the random install id.
- With your choice on, at most one send run per UTC day after ordinary command output posts queued snapshots, one for each UTC day (today and any kept days). Telemetry commands never send snapshots.
- With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, any telemetry command saves the off choice. After you unset the variable, the choice stays off until you run telemetry on. Setting either variable does not clear queued snapshots. Other commands except statusline also save the off choice.

Examples:

- `aiplanaudit telemetry show --json`
- `aiplanaudit telemetry off`

### report

report tokens and API-equivalent cost from the store.

Forms:

- `aiplanaudit report [--by <day|week|month|model|session|project>] [reporting flags]`

Notes:

- The default grouping is day. Local day boundaries apply unless --tz overrides them.
- An idle gap is a gap over 30 minutes between consecutive records in one session; idleGaps counts those gaps.
- Miss cost prices input and cache-write tokens at the matching input rate, rounded once per record.
- A model or tier without a matching snapshot row is unpriced, never zero.
- The filtered record window is read once and shared with the receipt.

Examples:

- `aiplanaudit report --by model --json`

### quota

show quota windows exactly as each vendor reported them.

Forms:

- `aiplanaudit quota [--vendor <v>] [--account <a>] [--since <when>] [--json]`

Notes:

- Windows are never inferred and a missing value is shown as a gap.
- Without a time bound, the latest observation in each reported series is shown.

Examples:

- `aiplanaudit quota --json`
- `aiplanaudit quota --since 4w --no-scan`

### rate

show tokens and API cost per reported quota percent.

Forms:

- `aiplanaudit rate [--vendor <v>] [--account <a>] [--until <when>] [--json]`

Notes:

- Only rising pairs with the same reset time are usable.
- The median uses the four complete weeks before the current week and needs two weeks of data.

Examples:

- `aiplanaudit rate --json --until 2026-11-13`
- `aiplanaudit rate --vendor codex --no-scan`

### drift

compare this week with the personal four-week rate median.

Forms:

- `aiplanaudit drift [--vendor <v>] [--account <a>] [--until <when>] [--json]`

Notes:

- A trend at or above the provisional threshold is flagged.
- Causes are model mix, subagent share or unexplained; chat share is not measured.

Examples:

- `aiplanaudit drift --json --until 2026-11-13`
- `aiplanaudit drift --no-scan`

### prices

show the dated price snapshot and unpriced models.

Forms:

- `aiplanaudit prices [--check] [reporting flags]`

Notes:

- Every snapshot row names its model, tier, context condition, unit rates, source URL and retrieval date.
- Models seen in the store without a matching row are listed as unpriced, never zero.
- Like sending telemetry, --check uses the network: it compares with LiteLLM and models.dev and does not change the snapshot.
- Each check source has a 25-second deadline and a 16 MiB response limit; failed sources are also named on stderr.

Examples:

- `aiplanaudit prices --json --no-scan`
- `aiplanaudit prices --check`

### reconcile

compare local totals with a ccusage daily JSON file.

Forms:

- `aiplanaudit reconcile --ccusage <json> [--fail-on <severity>] [reporting flags]`
- `aiplanaudit reconcile --ccusage <json> --correct-day <day> --correct-model <model> --correct-category <category> --correct-tokens <n> [--correct-cost-micro-usd <n>] --reason <text> [reporting flags]`

Notes:

- Reads a ccusage daily JSON file; it never runs ccusage.
- The named ccusage file must be no larger than 10 MiB.
- Run ccusage with the same --tz value so both tools use the same day boundary.
- Differences are split into subagents, rewritten transcripts, unpriced usage, one micro-USD rounding, price table, forks and resumes, and unknown.
- Daily rows must sum to the ccusage totals and each day and model may occur only once.
- Codex ccusage has no per-model cost, so those cost cells remain unknown rather than inferred.
- A correction is an audit overlay stored with its reason; it never changes a usage record.

Examples:

- `aiplanaudit reconcile --ccusage ./ccusage-daily.json --json --no-scan`
- `aiplanaudit reconcile --ccusage ./ccusage-daily.json --fail-on warn`

### receipt

reprint or reproduce a report receipt.

Forms:

- `aiplanaudit receipt <id> [--json] [--store <dir>]`
- `aiplanaudit receipt --for [--by <group>] [reporting flags]`

Notes:

- Receipts are read from the local store and never scan vendor files.
- The --for form uses the same report filters and deterministic receipt id.

Examples:

- `aiplanaudit receipt r-example`
- `aiplanaudit receipt --for --by day --no-scan`

### export

export records or a local HTML report without scanning.

Forms:

- `aiplanaudit export [--format <json|csv|ndjson|html>] [--all] [--full-session-ids] [reporting flags]`

Notes:

- The default scope is every record in the store; --all additionally includes identity fields and import metadata.
- Filters run in the database query and JSON, CSV and NDJSON rows stream as they are read.
- HTML is one local file with no network requests or executable script; its embedded JSON is aiplanaudit.report.v1.
- HTML uses the same record filters, ignores --all, and stores its report receipt through one short best-effort write.
- HTML output is written in pieces. With --full-session-ids, every session row is kept in embedded JSON.
- In HTML output, embedded report data omits session rows by default. With --full-session-ids, that data includes all session rows with full session ids and machine ids.
- Export output goes to stdout. To save it, use aiplanaudit export > usage.json. In Windows PowerShell 5.1, > writes UTF-16LE. In that version, Out-File -Encoding utf8 adds a byte-order mark. In PowerShell 7, > writes UTF-8 without a byte-order mark.

Examples:

- `aiplanaudit export --format html`
- `aiplanaudit export --all --format json`

### cursor import

import Cursor billed usage from a usage CSV file.

Forms:

- `aiplanaudit cursor import <usage.csv> [--json] [--quiet] [--store <dir>]`

Notes:

- Without --account or --machine, billed usage counts within each import span. Each span runs from the first event to the last, including both. Local Cursor logs count outside those spans. With --account or --machine, billed usage is excluded. Local Cursor logs then count both inside and outside imported spans.
- The optional User, PR Author, Repo, PR Number, Cloud Agent ID and Automation ID cell values are not stored or printed. All non-User cells contribute to stored hashes.

Examples:

- `aiplanaudit cursor import ./usage.csv --json`

### import

merge an export from another machine idempotently.

Forms:

- `aiplanaudit import <file> [--json] [--quiet] [--store <dir>]`

Notes:

- Import reads only the named export file and the store, never vendor files or stdin.
- JSON, NDJSON and CSV exports made with --all merge in one locked transaction.

Examples:

- `aiplanaudit import ./audit-export.json`
- `aiplanaudit import ./audit-export.ndjson --json`

### update

retry local raw events after reader upgrades.

Forms:

- `aiplanaudit update [--json] [--quiet] [--store <dir>]`

Notes:

- This command requests the release file (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.
- Local raw events written by older readers are retried and successful events become records.
- After reading the release file, this command lists your raw events that newer readers could parse again.
- There is no --apply flag. Install updates through npm.

Examples:

- `aiplanaudit update`
- `aiplanaudit update --json`

### version

show package, runtime, OS and store schema versions.

Forms:

- `aiplanaudit version [--check] [--json] [--store <dir>]`

Notes:

- The store schema number reflects the latest applied migration. The output says "no store yet" if the store is missing or its schema version is not an integer.
- After showing your version, this command may check for updates. It can write to your store when upgrading an older schema.
- With --check, this command requests the release file and reports any newer version (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.

Examples:

- `aiplanaudit version`
- `aiplanaudit version --check --json`

### doctor

check vendors, the store, prices and local capture health.

Forms:

- `aiplanaudit doctor [--fail-on <severity>] [--json] [--quiet] [--store <dir>]`

Notes:

- Reports each vendor path and reader version, unknown and unparsed counts, store schema, driver, read-only integrity, size and lock state.
- Reports capture failures by kind and the local price snapshot age. A snapshot older than 30 days is a warning.
- This command requests the release file (10 second limit) and reports the result on the Feed line. With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.
- --fail-on uses the shared info, warn and error ordering and exits 2 when a finding meets the threshold.
- Doctor does not create a folder or file.

Examples:

- `aiplanaudit doctor`
- `aiplanaudit doctor --fail-on warn --json --store ./audit-data`

### help

list verbs or show the manual for one verb.

Forms:

- `aiplanaudit help`
- `aiplanaudit help <verb>`

Notes:

- Manual text and the README verb reference come from this registry.
- Help never scans, writes or uses the network.

Examples:

- `aiplanaudit help`
- `aiplanaudit help report`
<!-- verb-reference:end -->

## Detailed data sources

`aiplanaudit scan` reads vendor transcripts; `report`, `quota`, `rate`, `drift`, `prices` and `reconcile` also scan first unless you pass `--no-scan`. This version reads Claude Code JSONL files recursively below these project folders:

- `~/.claude/projects/`
- `~/.config/claude/projects/`
- the `projects/` folder below each `CLAUDE_CONFIG_DIR` entry

`CLAUDE_CONFIG_DIR` entries are separated with the operating system path delimiter: `:` on macOS and Linux, and `;` on Windows. When it is set, its entries replace the two default reads for that run. Default, native Windows and WSL rows still appear in `aiplanaudit sources`; unconfirmed Windows and WSL rows are marked `unprobed` and are not treated as confirmed sources.

Claude Code version values come from the transcript `version` field. A missing field is reported as `unknown`, never guessed. Claude stable record ids use message id, request id and iteration index, with byte offset as the fallback.

For repeated Claude assistant lines with the same message id, request id and iteration index, the last line in that file wins. This keeps the final subagent token count while retaining one stable record id. Reader version `claude-2` re-reads a file once when its cursor was written by an older Claude reader. Records from files no longer on disk remain at their prior reader version and counts.

Codex reads each configured home's `sessions/YYYY/MM/DD/rollout-*.jsonl`, `.jsonl.zst` files and both forms under `archived_sessions/`. `CODEX_HOME` entries are separated by the operating system path delimiter and replace `~/.codex` for that run. The CLI version comes only from `session_meta.payload.cli_version`. Codex stable record ids use the response id where present, else the session id and a digest of the cumulative token total. Unchanged zstd archives are skipped by compressed size and modification time; a changed archive is decompressed from the start and record ids dedupe it. When a Codex session file grows between scans, new lines keep the session, account and model given earlier in the file. A scan also corrects Codex usage stored without its session by earlier test releases, even from files no longer on disk, where stored events identify the session; otherwise, the usage stays as it was.

`session_index.jsonl` is inspected for session ids only. Names and titles are not projected. `logs_2.sqlite` is copied whole with its WAL and shared-memory files into the data folder's `vendor-copies` sub-folder on your computer. The copy is opened read-only for a thread-id to service-tier join when its schema has those columns. Rollout `thread_settings_applied` values take precedence. Busy or locked log databases are counted and skipped.

The Codex reader never opens `auth.json`, `history.jsonl`, `config.toml`, any other Codex database or unrelated files or folders at the top level of the Codex home. The tool never saves credentials to its store or sends them. Native Windows and WSL rows remain `unprobed`.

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

HTML export uses the same record filters. It reads quota observations locally and rate records only across the observation span. Drift is derived from those rates. A short write then stores the HTML receipt, with a warning if it fails. Embedded JSON omits session rows and machine ids by default. With `--full-session-ids`, the embedded JSON keeps every filtered session row and includes machine ids.

Telemetry payload generation opens the store read-only. Creating the random install id in `meta` uses a short write under the store lock. That writable open can also create or migrate the store and write `machineId` and `firstRun`. `telemetry-choice.json` and `telemetry-queue.json` are beside the store. Neither file contains a clock time.

`reconcile --ccusage <json>` reads the named ccusage 20.0.50 daily JSON file and local store, scanning vendor files first unless you pass `--no-scan`. It refuses a file larger than 10 MiB before reading it and never runs ccusage. Daily rows must sum to the root totals within one micro-USD and a day and model pair may occur only once. A model filter rebuilds the ccusage day total from that model. Priced usage remains comparable when another record is unpriced; unpriced record and token counts and one micro-USD rounding are separate categories. Claude model rows carry ccusage's model cost; Codex model costs remain unknown because the supplied Codex daily shape has cost only at day level. Use the same `--tz` value when producing the ccusage file and running reconciliation. An explicit correction writes one reasoned audit overlay to the `corrections` table and leaves every stored usage record unchanged.

The lock names its host and process. A same-host lock is removed only when its process is provably gone. A lock from another host is removed only after the stale age. A legacy lock without a host is checked as local. An unreadable lock is aged from its file modification time and becomes stale after five minutes.

The shipped price snapshot is local. Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot.

The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. Telemetry sending is on by default. The configured release feed is `https://aiplanaudit.app/releases.json`. By default, AI Plan Audit checks for updates at most once every 24 hours, after an ordinary command's output. You can stop telemetry with `aiplanaudit telemetry off`. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`. Test overrides for both endpoints must use loopback addresses.

The reader maintainer is separate from the installed CLI, which does not run it. Its workflow has no enabled schedule. The maintainer opens an issue only when a synthetic fixture exceeds its committed unknown-event baseline. It avoids duplicate issues by title. Outside the workflow, its issue endpoint must use HTTP with `127.0.0.1`.

The reader maintainer does not capture Cursor's vendor version and reports it as `not-captured`. It checks Cursor's committed synthetic fixture only.

When you run `update`, `version --check` or `doctor`, it makes one release file request with a 10 second limit unless you opt out. The daily request runs after ordinary command output, at most once per 24 hours, with a 2 second limit. On your first run, AI Plan Audit makes no daily update request and saves no record of a daily check. Daily checks start with your next ordinary command after you see the first-run notice. Set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1` to stop all update requests. The feed reader accepts only `schema`, `version`, `date`, `minNode`, `notesUrl` and `adapters`. `notesUrl` must use HTTPS on the product domain. The `adapters` manifest covers Claude Code, Codex and Cursor reader names. The feed reader refuses responses over 1 MiB. The daily check writes its state atomically to `update-check.json` beside your store at most once per 24 hours. The file holds the check time and any newer version found. Help, `--help`, bare `--version` and the statusline hook do not read or write this state.

`doctor` reads vendor location metadata, capture-failure counters and the local store. Its store integrity probe is `PRAGMA quick_check` on a read-only connection. It reports the packaged price snapshot age and the result of the update check. Unless you set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`, it makes one release file request with a 10 second limit. With either variable set, it makes no update request and names the variable that turned checks off.

The status line hook checks for the native SQLite driver before opening the store. If the native driver is unavailable, capture is skipped and counted for `doctor`; the WASM database is not loaded on the hook path.

AI Plan Audit does not save prompt or response text or Cursor auth keys to `store.db`. It never reads keychains, browser cookies, or other apps' data. A transcript line is parsed in memory only long enough to project an allow-listed metadata envelope; text and clear paths are discarded before storage.

Exports default to every record without machine and account identity fields. `--all` includes those hashed or local identifiers and schema metadata for a later idempotent import. JSON uses schema `aiplanaudit.export.v1`; CSV and NDJSON carry the same record fields.

HTML export produces a local report file with embedded `aiplanaudit.report.v1` JSON, inline styles and inline brand artwork. It cannot be imported as usage records. Embedded JSON omits session rows and machine ids by default. `--full-session-ids` includes every filtered session row with session ids, and includes machine ids. The file has no executable script, external asset or network request. Unrecorded reconciliation values show `No data`.

Cursors, raw event envelopes, corrections, receipts and the local price snapshot stay on the machine that read the source files. They are never exported or imported. Imported records carry no stored cost, so the receiving machine prices them with its own snapshot and creates receipts for its own totals.

# AI Plan Audit

A free command-line tool that reads the usage your AI coding tools log on your machine and shows you, with receipts, tokens, API-equivalent costs and reported quota use.

AI Plan Audit stores your Claude Code, Codex and Cursor usage in a local SQLite store. It captures reported quota windows and stores receipts.

- You can build a self-contained local HTML report and import and export records across machines. Reports include tokens, API-equivalent cost, quota rates, drift, reconciliation and the dated price snapshot.
- Cursor token counts come from its local log and are not billed figures. A Cursor usage export can add billed figures for its own span.
- You can install or remove the Claude statusline hook. Removal restores the saved settings entry byte for byte.

With the telemetry choice on, `telemetry status`, `telemetry on` and bare `telemetry` can queue at most one snapshot per UTC calendar day. Sending is off in this build.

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
- With `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice. Other commands do not save the off choice. Setting the variable does not clear queued snapshots. After you unset the variable, the choice stays off until you run `aiplanaudit telemetry on`. POSIX: `AIPLANAUDIT_TELEMETRY=off aiplanaudit telemetry status`. PowerShell: `$env:AIPLANAUDIT_TELEMETRY = "off"; aiplanaudit telemetry status`.
- With `DO_NOT_TRACK=1` set, any telemetry command saves the off choice, with the same effect as `AIPLANAUDIT_TELEMETRY=off`. POSIX: `DO_NOT_TRACK=1 aiplanaudit telemetry status`. PowerShell: `$env:DO_NOT_TRACK = "1"; aiplanaudit telemetry status`.

## Aggregate telemetry

Run `aiplanaudit telemetry show` to view the earliest queued snapshot. If the queue is empty, it builds an aggregate payload from your store. This command does not queue or send a snapshot. Sending is off in this build. `aiplanaudit telemetry off` saves the off choice, clears queued snapshots and replaces the random install id.

The telemetry payload excludes prompts, code, file and project names, branch names, keys and clock times. Token counts and USD amounts are grouped into ranges. `daysHistoryHeld` is an exact count of days.

## Troubleshooting

- A scan needs database copies when Codex's `logs_2.sqlite` or Cursor's `state.vscdb` is present. If the `vendor-copies` folder cannot be written when a copy is needed, the whole scan fails and saves nothing. On macOS and Linux, if the folder cannot be opened, the scan reports its path and error on stderr and stops with exit code 3. Without either database, a full scan can run without copies. `aiplanaudit scan --vendor claude` needs no database copy.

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

list local sources, the store and the never-read policy.

Forms:

- `aiplanaudit sources [--json] [--quiet] [--store <dir>]`

Notes:

- This reads the location table and store metadata only, never transcript contents.
- prices --check makes a network request when you run it. Telemetry sending and update checks are off in this build.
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
- telemetry show prints the earliest queued snapshot, or an aggregate payload built from your store if the queue is empty. It does not queue or send a snapshot.
- telemetry off saves the off choice, clears queued snapshots and replaces the random install id.
- Sending is off in this build. Queued snapshots stay local.
- With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, any telemetry command saves the off choice. After you unset the variable, the choice stays off until you run telemetry on. Setting either variable does not clear queued snapshots. Other commands do not save the off choice.

Examples:

- `aiplanaudit telemetry show --json`
- `aiplanaudit telemetry off`

### report

report tokens and API-equivalent cost from the store.

Forms:

- `aiplanaudit report [--by <day|week|month|model|session|project>] [--tree] [reporting flags]`

Notes:

- The default grouping is day. Local day boundaries apply unless --tz overrides them.
- An idle gap is a gap over 30 minutes between consecutive records in one session; idleGaps counts those gaps.
- Miss cost prices input and cache-write tokens at the matching input rate, rounded once per record.
- A model or tier without a matching snapshot row is unpriced, never zero.
- The filtered record window is read once and shared with the receipt.

Examples:

- `aiplanaudit report --by model --json`
- `aiplanaudit report --tree --no-scan`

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
- --check is the only network path: it compares with LiteLLM and models.dev and does not change the snapshot.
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
- HTML output is written in pieces. Its visible session tree shows at most 200 rows. With --full-session-ids, every session row is kept in embedded JSON.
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

- Update checks are off in this build. This command makes no network request.
- Local raw events written by older readers are retried and successful events become records.
- This build does not check which raw events newer readers could retry.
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
- This command does not scan or use the network in this build. It can write to your store when upgrading an older schema.
- With --check, this command reports that update checks are off in this build. No network request is made.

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
- Update checks are off in this build. Doctor reports that state without a network request.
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

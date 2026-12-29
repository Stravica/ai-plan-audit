import { CURSOR_BEST_EFFORT_SENTENCE } from '../../engine/src/readers/cursor/coverage.js';

export interface FlagDefinition {
  name: string;
  value?: string;
  description: string;
}

export interface VerbDefinition {
  name: string;
  command: readonly string[];
  summary: string;
  forms: string[];
  flags: FlagDefinition[];
  notes: string[];
  examples: string[];
}

export const exitCodeLine = '0 ok | 1 usage error | 2 operational failure | 3 transport/IO failure | 4 to 9 quota --fetch errors';

const json: FlagDefinition = { name: '--json', description: 'print one versioned JSON document' };
const quiet: FlagDefinition = { name: '--quiet', description: 'hide progress, never the result or coverage' };
const noScan: FlagDefinition = { name: '--no-scan', description: 'skip the implicit scan' };
const store: FlagDefinition = { name: '--store', value: '<dir>', description: 'use this folder for this run' };
const help: FlagDefinition = { name: '-h, --help', description: 'show structured help' };
const yes: FlagDefinition = { name: '--yes', description: 'confirm the settings edit without a terminal prompt' };
const version: FlagDefinition = { name: '--version', description: 'print the bare package version' };
const check: FlagDefinition = { name: '--check', description: 'compare the snapshot with the two cross-check sources' };
const feedCheck: FlagDefinition = { name: '--check', description: 'check for a newer version unless checks are off' };
const failOn: FlagDefinition = { name: '--fail-on', value: '<severity>', description: 'exit 2 at info, warn or error severity' };
const vendor: FlagDefinition = { name: '--vendor', value: '<v>', description: 'filter to claude, codex or cursor' };
const csv: FlagDefinition = { name: '--csv', description: 'print RFC 4180 CSV' };
const ndjson: FlagDefinition = { name: '--ndjson', description: 'print one JSON row per line' };
const timeZone: FlagDefinition = { name: '--tz', value: '<zone>', description: 'use this IANA time zone for day boundaries' };
// What a form calls [reporting flags]. A verb where one of them does nothing leaves it out and names its options one by one.
const reporting: FlagDefinition[] = [
  json,
  csv,
  ndjson,
  quiet,
  noScan,
  { name: '--since', value: '<when>', description: 'start at a date, Nd or Nw' },
  { name: '--until', value: '<when>', description: 'end at a date, Nd or Nw' },
  vendor,
  { name: '--account', value: '<a>', description: 'filter by account id' },
  { name: '--machine', value: '<m>', description: 'filter by machine id' },
  { name: '--model', value: '<m>', description: 'filter by model id' },
  timeZone,
  store,
  help,
  version,
];
const withoutZone = reporting.filter((flag) => flag !== timeZone);
const noReceipt: FlagDefinition = { name: '--no-receipt', description: 'print without storing a receipt' };
const quotaFlags: FlagDefinition[] = [
  { name: '--fetch', description: 'start Claude Code once to read and store its plan limits' },
  { name: '--timeout', value: '<seconds>', description: 'set the --fetch time limit in seconds (default 30; 5 to 300)' },
  { name: '--max-age', value: '<age>', description: 'exit 2 if the newest reading is missing or too old (for example, 2h)' },
  { name: '--fail-over', value: '<percent>', description: 'exit 2 if a limit is at or over the given percentage' },
  { name: '--fail-on', value: '<severity>', description: 'exit 2 if a limit reaches or exceeds the given severity: warning or critical' },
  noReceipt,
];

export const globalFlags: FlagDefinition[] = [json, quiet, noScan, store, help, version];

export const environmentDefinitions = [
  { name: 'AIPLANAUDIT_HOME', description: 'use this folder for the local store and CLI files' },
  { name: 'AIPLANAUDIT_FORCE_WASM=1', description: 'force the bundled WASM SQLite fallback' },
  { name: 'AIPLANAUDIT_TELEMETRY=off', description: 'saves telemetry as off when you run any command except statusline' },
  { name: 'DO_NOT_TRACK=1', description: 'stops update checks; saves telemetry as off when you run any command except statusline' },
  { name: 'AIPLANAUDIT_UPDATE_CHECK=off', description: 'stops all update checks while set; saves no choice' },
  { name: 'CLAUDE_CONFIG_DIR', description: 'replace default Claude homes, split by the OS path delimiter' },
  { name: 'CODEX_HOME', description: 'replace the default Codex home, split by the OS path delimiter' },
  { name: 'AIPLANAUDIT_CLAUDE', description: 'use this absolute path to start Claude Code' },
];

export const verbRegistry: VerbDefinition[] = [
  {
    name: 'statusline install', command: ['statusline', 'install'], summary: 'install the hook in the user settings file',
    forms: ['aiplanaudit statusline install [--yes] [--json] [--quiet] [--no-scan] [--store <dir>]'],
    flags: [yes, json, quiet, noScan, store, help],
    notes: [
      'This command changes only the statusLine command in your Claude settings. It adds statusLine or creates settings.json if needed. In a terminal without --yes, it shows the change and asks before writing. With --yes, it writes without asking. It then shows the change. Without a terminal, writing requires --yes. It also writes its own install record and lock. statusline remove can delete a settings file created by install.',
      'Writes only after explicit yes and records the exact undo.',
      'A config folder symbolic link is accepted only when it resolves inside the user home to a folder owned by the same user.',
      'The edit is written to a new file beside the original, then renamed over it. File mode and ownership are preserved. Extended attributes and access-control entries are copied where the system cp supports them. Without a usable cp, the edit proceeds without those attributes and reports that they cannot be kept. If checking cp or copying attributes fails, nothing is written.',
      'A settings.json symbolic link is kept and the edit goes to its target. The target must be an existing regular file inside your home folder. Its folder must have the same owner as your home folder. Every folder from the target to your home folder must prohibit group and other write access. Hard-linked targets are refused.',
      'Project, local or managed statusLine values override the user value; disableAllHooks or allowManagedHooksOnly can turn a user status line off.',
    ],
    examples: ['aiplanaudit statusline install --yes'],
  },
  {
    name: 'statusline remove', command: ['statusline', 'remove'], summary: 'restore the user settings entry saved at install',
    forms: ['aiplanaudit statusline remove [--json] [--quiet] [--no-scan] [--store <dir>]'],
    flags: [json, quiet, noScan, store, help],
    notes: ['Restores the prior member without another confirmation.', 'A changed hook command is refused and left for manual review.'],
    examples: ['aiplanaudit statusline remove'],
  },
  {
    name: 'statusline', command: ['statusline'], summary: 'capture Claude quota and run the previous status line command',
    forms: ['aiplanaudit statusline [--quiet] [--no-scan] [--store <dir>]'],
    flags: [quiet, noScan, store, help],
    notes: [
      'Reads status line JSON on stdin and never prints capture diagnostics.',
      'With no install record it skips capture and exits zero.',
      'When the native SQLite driver is unavailable, capture skips before opening the store and doctor counts the skip.',
    ],
    examples: ['aiplanaudit statusline'],
  },
  {
    name: 'scan', command: ['scan'], summary: 'ingest configured local usage files into the store',
    forms: ['aiplanaudit scan [--vendor <v>] [--json] [--quiet] [--store <dir>]'],
    flags: [vendor, json, quiet, store, help, version],
    notes: [
      `Claude Code and Codex are read incrementally. ${CURSOR_BEST_EFFORT_SENTENCE}.`,
      'CLAUDE_CONFIG_DIR entries are split with the operating system path delimiter and replace default reads for that run.',
      'CODEX_HOME uses the same split and replacement rule for Codex homes.',
      'The report, quota, rate, drift, prices and reconcile commands scan vendor files first unless --no-scan is passed. Scan and import write records using the same lock; update writes records from stored data without reading vendor files.',
      'A scan writes its records, raw envelopes, cursors and quota observations in one transaction.',
    ],
    examples: ['aiplanaudit scan', 'aiplanaudit scan --vendor claude --json'],
  },
  {
    name: 'sources', command: ['sources'], summary: 'list local sources, the store and what is never taken, kept or sent',
    forms: ['aiplanaudit sources [--json] [--quiet] [--no-scan] [--store <dir>]'],
    flags: [json, quiet, noScan, store, help, version],
    notes: [
      'This reads the location table and store metadata only, never transcript contents.',
      'quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them.',
      `${CURSOR_BEST_EFFORT_SENTENCE}. Without --account or --machine, imported billed figures replace local log counts within each imported span.`,
    ],
    examples: ['aiplanaudit sources', 'aiplanaudit sources --json'],
  },
  {
    name: 'telemetry', command: ['telemetry'], summary: 'show telemetry data or change your telemetry choice',
    forms: [
      'aiplanaudit telemetry status [--json] [--quiet] [--no-scan] [--store <dir>]',
      'aiplanaudit telemetry show [--json] [--quiet] [--no-scan] [--store <dir>]',
      'aiplanaudit telemetry off [--json] [--quiet] [--no-scan] [--store <dir>]',
      'aiplanaudit telemetry on [--json] [--quiet] [--no-scan] [--store <dir>]',
      'aiplanaudit telemetry [--json] [--quiet] [--no-scan] [--store <dir>]',
    ],
    flags: [json, quiet, noScan, store, help, version],
    notes: [
      'Running telemetry without an action means telemetry status. The choice is on by default. With the choice on, telemetry status, telemetry on and bare telemetry queue at most one snapshot per UTC calendar day.',
      'telemetry show prints every document the next send run would post, byte for byte, in send order with today built in UTC. It does not queue or send a snapshot.',
      'telemetry off saves the off choice, clears queued snapshots and replaces the random install id.',
      'With your choice on, at most one send run per UTC day after ordinary command output posts queued snapshots, one for each UTC day (today and any kept days). Telemetry commands never send snapshots.',
      'With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, any telemetry command saves the off choice. After you unset the variable, the choice stays off until you run telemetry on. Setting either variable does not clear queued snapshots. Other commands except statusline also save the off choice.',
    ],
    examples: ['aiplanaudit telemetry show --json', 'aiplanaudit telemetry off'],
  },
  {
    name: 'report', command: ['report'], summary: 'report tokens and API-equivalent cost from the store',
    forms: ['aiplanaudit report [--by <day|week|month|model|session|project>] [--no-receipt] [reporting flags]'],
    flags: [...reporting, noReceipt, { name: '--by', value: '<group>', description: 'day, week, month, model, session or project' }],
    notes: [
      'The default grouping is day. Local day boundaries apply unless --tz overrides them.',
      'An idle gap is a gap over 30 minutes between consecutive records in one session; idleGaps counts those gaps.',
      'Miss cost prices input and cache-write tokens at the matching input rate, rounded once per record.',
      'A model or tier without a matching snapshot row is unpriced, never zero. A + after a cost means usage without a price is excluded. The line below the table names each affected model and its token count.',
      'The filtered record window is read once and shared with the receipt.',
    ],
    examples: ['aiplanaudit report --by model --json'],
  },
  {
    name: 'quota', command: ['quota'], summary: 'show quota windows exactly as each vendor reported them',
    forms: ['aiplanaudit quota [--fetch] [--timeout <seconds>] [--max-age <age>] [--fail-over <percent>] [--fail-on <severity>] [--no-receipt] [--json] [--csv] [--ndjson] [--quiet] [--no-scan] [--since <when>] [--until <when>] [--vendor <v>] [--account <a>] [--machine <m>] [--model <m>] [--store <dir>]'],
    flags: [...withoutZone, ...quotaFlags],
    notes: [
      'Windows are never inferred and a missing value is shown as a gap.', 'Without a time bound, the latest observation in each reported series is shown.',
      'With --fetch, you start Claude Code once to read and store plan limits. Claude Code makes its own call to Anthropic with its own login. Only this option starts Claude Code.',
      'A fetched reading can be up to an hour old without any mark. --max-age cannot detect this. Checks fail when there is nothing to judge.',
    ],
    examples: ['aiplanaudit quota --json', 'aiplanaudit quota --since 4w --no-scan'],
  },
  {
    name: 'rate', command: ['rate'], summary: 'show tokens and API cost per reported quota percent',
    forms: ['aiplanaudit rate [--no-receipt] [reporting flags]'], flags: [...reporting, noReceipt],
    notes: ['rate uses only pairs of quota readings with a percentage rise. Both readings must have reset times less than 60 seconds apart.', 'The median uses the four complete weeks before the current week and needs two weeks of data.'],
    examples: ['aiplanaudit rate --json --until 2026-11-13', 'aiplanaudit rate --vendor codex --no-scan'],
  },
  {
    name: 'drift', command: ['drift'], summary: 'compare this week with the personal four-week rate median',
    forms: ['aiplanaudit drift [--no-receipt] [reporting flags]'], flags: [...reporting, noReceipt],
    notes: ['A trend at or above the provisional threshold is flagged.', 'Causes are model mix, subagent share or unexplained; chat share is not measured.'],
    examples: ['aiplanaudit drift --json --until 2026-11-13', 'aiplanaudit drift --no-scan'],
  },
  {
    name: 'prices', command: ['prices'], summary: 'show the dated price snapshot and unpriced models',
    forms: ['aiplanaudit prices [--check] [--json] [--csv] [--ndjson] [--quiet] [--no-scan] [--since <when>] [--until <when>] [--vendor <v>] [--account <a>] [--machine <m>] [--model <m>] [--store <dir>]'], flags: [...withoutZone, check],
    notes: [
      'Every snapshot row names its model, tier, context condition, unit rates, source URL and retrieval date.',
      'Models seen in the store without a matching row are listed as unpriced, never zero.',
      'Like sending telemetry, --check uses the network: it compares with LiteLLM and models.dev and does not change the snapshot.',
      'Each check source has a 25-second deadline and a 16 MiB response limit; failed sources are also named on stderr.',
    ],
    examples: ['aiplanaudit prices --json --no-scan', 'aiplanaudit prices --check'],
  },
  {
    name: 'reconcile', command: ['reconcile'], summary: 'compare local totals with a ccusage daily JSON file',
    forms: [
      'aiplanaudit reconcile --ccusage <json> [--fail-on <severity>] [reporting flags]',
      'aiplanaudit reconcile --ccusage <json> --correct-day <day> --correct-model <model> --correct-category <category> --correct-tokens <n> [--correct-cost-micro-usd <n>] --reason <text> [reporting flags]',
    ],
    flags: [
      { name: '--ccusage', value: '<json>', description: 'read this ccusage 20.0.50 daily JSON file' },
      failOn,
      { name: '--correct-day', value: '<day>', description: 'scope a correction to YYYY-MM-DD' },
      { name: '--correct-model', value: '<model>', description: 'scope a correction to one model' },
      { name: '--correct-category', value: '<category>', description: 'subagents, rewrittenTranscripts, priceTable, forksAndResumes or unknown' },
      { name: '--correct-tokens', value: '<n>', description: 'apply a signed token correction' },
      { name: '--correct-cost-micro-usd', value: '<n>', description: 'apply a signed integer micro-USD correction' },
      { name: '--reason', value: '<text>', description: 'record why the correction is needed' },
      ...reporting,
    ],
    notes: [
      'Reads a ccusage daily JSON file; it never runs ccusage.',
      'The named ccusage file must be no larger than 10 MiB.',
      'Run ccusage with the same --tz value so both tools use the same day boundary.',
      'Differences are split into subagents, rewritten transcripts, unpriced usage, one micro-USD rounding, price table, forks and resumes, and unknown.',
      'Daily rows must sum to the ccusage totals and each day and model may occur only once.',
      'Codex ccusage has no per-model cost, so those cost cells remain unknown rather than inferred.',
      'A correction is an audit overlay stored with its reason; it never changes a usage record.',
    ],
    examples: [
      'aiplanaudit reconcile --ccusage ./ccusage-daily.json --json --no-scan',
      'aiplanaudit reconcile --ccusage ./ccusage-daily.json --fail-on warn',
    ],
  },
  {
    name: 'receipt', command: ['receipt'], summary: 'reprint any saved receipt or reproduce a report receipt',
    forms: ['aiplanaudit receipt <id> [--json] [--quiet] [--no-scan] [--store <dir>]', 'aiplanaudit receipt --for [--by <group>] [--json] [--quiet] [--no-scan] [--since <when>] [--until <when>] [--vendor <v>] [--account <a>] [--machine <m>] [--model <m>] [--tz <zone>] [--store <dir>]'],
    flags: [...reporting.filter((flag) => flag !== csv && flag !== ndjson), { name: '--for', description: 'recompute a report and its receipt' }, { name: '--by', value: '<group>', description: 'day, week, month, model, session or project' }],
    notes: ['Receipts are read from the local store and never scan vendor files.', 'The --for form uses the same report filters and deterministic receipt id.', 'Use receipt <id> to print a saved receipt, or receipt --for to make a new report receipt. Combining them causes an error and prints no receipt.', 'Saved receipts keep and reprint the rows from quota and drift, and the summaries from rate. A quota, rate or drift receipt saved without figures by an older version prints without them until that receipt is made again with figures.'],
    examples: ['aiplanaudit receipt r-example', 'aiplanaudit receipt --for --by day --no-scan'],
  },
  {
    name: 'export', command: ['export'], summary: 'export records or a local HTML report without scanning',
    forms: ['aiplanaudit export [--format <json|csv|ndjson|html>] [--all] [--full-session-ids] [reporting flags]'],
    flags: [{ name: '--format', value: '<format>', description: 'json (default), csv, ndjson or self-contained html' }, { name: '--all', description: 'include machine and account ids in record formats' }, { name: '--full-session-ids', description: 'include all session rows with full session ids and machine ids in HTML report data' }, ...reporting],
    notes: [
      'The default scope is every record in the store; --all additionally includes identity fields and import metadata.',
      'Filters run in the database query and JSON, CSV and NDJSON rows stream as they are read.',
      'HTML is one local file with no network requests or executable script; its embedded JSON is aiplanaudit.report.v1.',
      'HTML uses the same record filters, ignores --all, and stores its report receipt through one short best-effort write.',
      'HTML output is written in pieces. With --full-session-ids, every session row is kept in embedded JSON.',
      'In HTML output, embedded report data omits session rows by default. With --full-session-ids, that data includes all session rows with full session ids and machine ids.',
      'Export output goes to stdout. To save it, use aiplanaudit export > usage.json. In Windows PowerShell 5.1, > writes UTF-16LE. In that version, Out-File -Encoding utf8 adds a byte-order mark. In PowerShell 7, > writes UTF-8 without a byte-order mark.',
    ],
    examples: ['aiplanaudit export --format html', 'aiplanaudit export --all --format json'],
  },
  {
    name: 'cursor import', command: ['cursor', 'import'], summary: 'import Cursor billed usage from a usage CSV file',
    forms: ['aiplanaudit cursor import <usage.csv> [--json] [--quiet] [--no-scan] [--store <dir>]'],
    flags: [json, quiet, noScan, store, help],
    notes: [
      'Without --account or --machine, billed usage counts within each import span. Each span runs from the first event to the last, including both. Local Cursor logs count outside those spans. With --account or --machine, billed usage is excluded. Local Cursor logs then count both inside and outside imported spans.',
      'The optional User, PR Author, Repo, PR Number, Cloud Agent ID and Automation ID cell values are not stored or printed. All non-User cells contribute to stored hashes.',
    ],
    examples: ['aiplanaudit cursor import ./usage.csv --json'],
  },
  {
    name: 'import', command: ['import'], summary: 'merge an export from another machine idempotently',
    forms: ['aiplanaudit import <file> [--json] [--quiet] [--no-scan] [--store <dir>]'],
    flags: [json, quiet, noScan, store, help],
    notes: [
      'Import reads only the named export file and the store, never vendor files or stdin.',
      'JSON, NDJSON and CSV exports made with --all merge in one locked transaction.',
      'After an import, report counts your local records and the imported records. Use --machine with report to count records from one machine only.',
    ],
    examples: ['aiplanaudit import ./audit-export.json', 'aiplanaudit import ./audit-export.ndjson --json'],
  },
  {
    name: 'update', command: ['update'], summary: 'retry local raw events after reader upgrades',
    forms: ['aiplanaudit update [--json] [--quiet] [--no-scan] [--store <dir>]'],
    flags: [json, quiet, noScan, store, help, version],
    notes: [
      'This command requests the release file (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.',
      'Local raw events written by older readers are retried and successful events become records.',
      'After reading the release file, this command lists your raw events that newer readers could parse again.',
      'There is no --apply flag. Install updates through npm.',
    ],
    examples: ['aiplanaudit update', 'aiplanaudit update --json'],
  },
  {
    name: 'version', command: ['version'], summary: 'show package, runtime, OS and store schema versions',
    forms: ['aiplanaudit version [--check] [--json] [--quiet] [--no-scan] [--store <dir>]'], flags: [...globalFlags, feedCheck],
    notes: [
      'The store schema number reflects the latest applied migration. The output says "no store yet" if the store is missing or its schema version is not an integer.',
      'After showing your version, this command may check for updates. It can write to your store when upgrading an older schema.',
      'With --check, this command requests the release file and reports any newer version (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.',
    ],
    examples: ['aiplanaudit version', 'aiplanaudit version --check --json'],
  },
  {
    name: 'doctor', command: ['doctor'], summary: 'check vendors, the store, prices and local capture health',
    forms: ['aiplanaudit doctor [--fail-on <severity>] [--json] [--quiet] [--no-scan] [--store <dir>]'], flags: [failOn, ...globalFlags],
    notes: [
      'Reports each vendor path and reader version, unknown and unparsed counts, store schema, driver, read-only integrity, size and lock state.',
      'Reports capture failures by kind and the local price snapshot age. A snapshot older than 30 days is a warning only when a newer version is known to exist. Otherwise it is information.',
      'This command requests the release file (10 second limit) and reports the result on the Feed line. With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.',
      '--fail-on uses the shared info, warn and error ordering and exits 2 when a finding meets the threshold.',
      'Doctor writes when upgrading a store from an older version. With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, it saves your choice to stop telemetry. With telemetry on and neither variable set, it can queue and send the day\'s telemetry after its output, writing to and beside the store.',
    ],
    examples: ['aiplanaudit doctor', 'aiplanaudit doctor --fail-on warn --json --store ./audit-data'],
  },
  {
    name: 'help', command: ['help'], summary: 'list verbs or show the manual for one verb',
    forms: ['aiplanaudit help [--quiet] [--no-scan] [--store <dir>]', 'aiplanaudit help <verb>'], flags: [quiet, noScan, store, help, version],
    notes: ['Manual text and the docs/reference.md verb reference come from this registry.', 'Help never scans, writes or uses the network.'],
    examples: ['aiplanaudit help', 'aiplanaudit help report'],
  },
];

export function findVerb(name: string): VerbDefinition | undefined {
  return verbRegistry.find((verb) => verb.name === name);
}

export function matchVerb(words: string[]): { verb: VerbDefinition; consumed: number } | undefined {
  const ordered = [...verbRegistry].sort((left, right) => right.command.length - left.command.length);
  const verb = ordered.find((candidate) => candidate.command.every((token, index) => words[index] === token));
  return verb ? { verb, consumed: verb.command.length } : undefined;
}

export function renderReadmeReference(): string {
  return verbRegistry.map((verb) => {
    const forms = verb.forms.map((form) => `- \`${form}\``).join('\n');
    const notes = verb.notes.map((note) => `- ${note}`).join('\n');
    const examples = verb.examples.map((example) => `- \`${example}\``).join('\n');
    return `### ${verb.name}\n\n${verb.summary}.\n\nForms:\n\n${forms}\n\nNotes:\n\n${notes}\n\nExamples:\n\n${examples}`;
  }).join('\n\n');
}

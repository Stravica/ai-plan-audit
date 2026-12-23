// The approved words of `quota --fetch` and what goes with it, carried by script from the approved words file of 0.2.0;
// none is written here. A part in braces stands for a value.
export const words = {
  // docs/reference.md, after line 459
  "BW-01.a": "Read Claude plan limits with `quota --fetch`",
  // docs/reference.md, after line 459
  "BW-01.b": "Run `aiplanaudit quota --fetch` to start your installed Claude Code once. Claude Code makes its own call to Anthropic with its own login, as when you type `/usage`. If your Claude Code supports `/usage`, no model runs and no tokens are used. AI Plan Audit keeps each limit's kind, percentage used, reset time, scope and severity, plus the call time. Scope can be a model name. The rest of the report is dropped in memory. The command then prints `quota` as usual. Claude Code runs in the empty `claude-usage` folder inside AI Plan Audit's default data folder. `--store` and `AIPLANAUDIT_HOME` do not change this working folder.",
  // docs/reference.md, after line 459
  "BW-01.c": "Only `quota --fetch` starts Claude Code. AI Plan Audit never reads Claude Code's login.",
  // docs/reference.md, after line 459
  "BW-01.d": "Your own hooks and add-ons are off during this call. Hooks and add-ons managed by your organisation can still run. Claude Code may update its own files, as on any start.",
  // docs/reference.md, after line 459
  "BW-01.e": "The report is not a documented Claude Code interface and may change. If it changes, AI Plan Audit reports the problem. A fetch error stores no new reading and prints no quota. Readings from a report are saved together or not at all.",
  // docs/reference.md, after line 459
  "BW-01.f": "When Anthropic's request fails, `/usage` can return readings saved up to an hour earlier. The report does not mark them as older, so AI Plan Audit cannot tell. The printed time is the time of the call. `--max-age` therefore cannot catch these older readings.",
  // docs/reference.md, after line 459
  "BW-02.a": "`--fetch`: start your installed Claude Code once to read and store its plan limits.",
  // docs/reference.md, after line 459
  "BW-02.b": "`--timeout <seconds>`: give Claude Code 5 to 300 seconds to finish, instead of the default 30. Requires `--fetch`.",
  // docs/reference.md, after line 459
  "BW-02.c": "`--max-age <age>`: fail if the newest reading is missing, older than this age, or more than five minutes in the future. Use minutes, hours or days: `30m`, `2h`, `1d`. Requires `--vendor`.",
  // docs/reference.md, after line 459
  "BW-02.d": "`--fail-over <percent>`: fail if a limit is at or over this percentage, from 0 to 100. Requires `--vendor`.",
  // docs/reference.md, after line 459
  "BW-02.e": "`--fail-on <warning|critical>`: fail if a limit's severity reaches or exceeds this level. Severity is the vendor's word for how close a limit is. `normal` is below `warning`, which is below `critical`; any unknown word fails the check. Requires `--vendor`; Codex gives no severity, so `--vendor codex` is a usage error with this option.",
  // docs/reference.md, after line 459
  "BW-02.f": "`--no-receipt`: print without storing a receipt. Also works with `report`, `rate` and `drift`.",
  // docs/reference.md, after line 459
  "BW-02.g": "`--max-age` checks only the vendor's newest reading. `--fail-over` and `--fail-on` check the newest reading of each limit, regardless of `--since`. Readings whose reset time has passed are excluded. Without a reset time, a reading is checked until it is older than its window. If the window is unknown, the age limit is seven days. You can combine the checks. They run after `quota` prints and list every failure on standard error.",
  // docs/reference.md, after line 459
  "BW-02.h": "Checks fail when there are no readings left to judge. `--fail-on` also fails if a reading being checked has no severity. Readings from the Claude status line hook have no severity. Run `quota --fetch` to get a reading that can include it.",
  // docs/reference.md, after line 459
  "BW-02.i": "`quota` uses these exit codes.\n\n| code | meaning |\n| --- | --- |\n| 0 | Success |\n| 1 | Usage error |\n| 2 | Operational failure or a failed check |\n| 3 | `folderUnusable`, `storeUnavailable`, or another file or transport error |\n| 4 | `claudeNotFound`: Claude Code could not start |\n| 5 | `claudeTimedOut`: Claude Code ran out of time |\n| 6 | `claudeFailed`: Claude Code ended with an error or a signal |\n| 7 | `noUsageReport`: no usage report available |\n| 8 | `noLimits`: no plan limits available |\n| 9 | `reportUnreadable`: the report could not be used |\n| 130, 143, 129 | Ctrl-C, termination signal or closed terminal, respectively: Claude Code stopped; no new reading stored |\n\nOn a fetch error, `--json` prints one JSON document on standard output with `code` and `message`.",
  // docs/reference.md, after line 459
  "BW-03.a": "You can set up a timer to fetch readings without a screen. AI Plan Audit does not install a timer. Claude Code must already be signed in where the timer runs. Set `AIPLANAUDIT_CLAUDE` to its absolute path because timers often have a short program search path. Set `CLAUDE_CONFIG_DIR` to one Claude folder. Use `--no-receipt` to print without storing a receipt.",
  // docs/reference.md, after line 459
  "BW-03.b": "```text\nCLAUDE_CONFIG_DIR=/home/you/.claude AIPLANAUDIT_CLAUDE=/home/you/.local/bin/claude aiplanaudit quota --fetch --json --no-receipt\n```",
  // docs/reference.md, after line 459
  "BW-03.c": "AI Plan Audit has no login or token option by design: it never reads Claude Code's login.",
  // packages/cli/src/registry.ts, after line 47, new flag definition --fetch (on quota)
  "BW-04.a": "start Claude Code once to read and store its plan limits",
  // packages/cli/src/registry.ts, after line 47, new flag definition --timeout <seconds> (on quota)
  "BW-04.b": "set the --fetch time limit in seconds (default 30; 5 to 300)",
  // packages/cli/src/registry.ts, after line 47, new flag definition --max-age <age> (on quota)
  "BW-04.c": "exit 2 if the newest reading is missing or too old (for example, 2h)",
  // packages/cli/src/registry.ts, after line 47, new flag definition --fail-over <percent> (on quota)
  "BW-04.d": "exit 2 if a limit is at or over the given percentage",
  // packages/cli/src/registry.ts, after line 47, new flag definition --fail-on <severity> (on quota only)
  "BW-04.e": "exit 2 if a limit reaches or exceeds the given severity: warning or critical",
  // packages/cli/src/registry.ts, after line 47, new flag definition --no-receipt (on quota, report, rate, drift)
  "BW-04.f": "print without storing a receipt",
  // packages/cli/src/registry.ts, after line 58, new entry of environmentDefinitions, after line 58
  "BW-04.g": "use this absolute path to start Claude Code",
  // docs/reference.md, after line 43
  "BW-04.h": "`AIPLANAUDIT_CLAUDE` names the Claude Code program for `quota --fetch` using an absolute path. Set it when `claude` is absent from the program search path, as often happens with timers. A relative path is a usage error.",
  // docs/reference.md, after line 217; twin: packages/cli/src/registry.ts, after line 155
  "BW-04.i": "With --fetch, you start Claude Code once to read and store plan limits. Claude Code makes its own call to Anthropic with its own login. Only this option starts Claude Code.",
  // docs/reference.md, after line 217; twin: packages/cli/src/registry.ts, after line 155
  "BW-04.j": "A fetched reading can be up to an hour old without any mark. --max-age cannot detect this. Checks fail when there is nothing to judge.",
  // packages/cli/src/verbs/quota.ts, after line 26
  "BW-04.k": "no receipt stored",
  // packages/cli/src/verbs/quota.ts, line 16, folderUnusable, exit 3
  "BW-05.a": "Claude Code's working folder cannot be used: {folder}. Make sure this folder is empty, is not a link and can be created.",
  // packages/cli/src/verbs/quota.ts, line 16, claudeNotFound, exit 4
  "BW-05.b": "Claude Code could not start. Set AIPLANAUDIT_CLAUDE to the absolute path of the Claude Code program; on Windows, claude.cmd alone is not enough.",
  // packages/cli/src/verbs/quota.ts, line 16, claudeTimedOut, exit 5
  "BW-05.c": "Claude Code exceeded the time limit of {seconds} seconds and was stopped with everything it started. Try again with a longer --timeout, up to 300 seconds.",
  // packages/cli/src/verbs/quota.ts, line 16, claudeFailed, exit 6, an exit code
  "BW-05.d": "Claude Code ended with exit code {exitCode}. Check that Claude Code runs on its own, then try again.",
  // packages/cli/src/verbs/quota.ts, line 16, claudeFailed, exit 6, a signal
  "BW-05.e": "Claude Code was stopped by signal {signal}. Try again and check that nothing else is stopping Claude Code.",
  // packages/cli/src/verbs/quota.ts, line 16, noUsageReport, exit 7
  "BW-05.f": "No usage report is available: Claude Code may not provide one, or may not be signed in with a plan. Update Claude Code or sign in to it, then try again.",
  // packages/cli/src/verbs/quota.ts, line 16, noLimits, exit 8
  "BW-05.g": "No plan limits are available. Open /usage in Claude Code to check that your plan shows limits, then try again.",
  // packages/cli/src/verbs/quota.ts, line 16, reportUnreadable, exit 9
  "BW-05.h": "AI Plan Audit could not use the report. Update AI Plan Audit with npm install -g aiplanaudit, then try again.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: the marker is set
  "BW-05.i": "quota --fetch cannot run inside the Claude Code session it started. Remove quota --fetch from any hook that runs it.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: --fetch with --vendor codex or --vendor cursor
  "BW-05.j": "--fetch works only with Claude. Use --vendor claude, or remove --fetch to read stored quota for another vendor.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: more than one folder in CLAUDE_CONFIG_DIR
  "BW-05.k": "CLAUDE_CONFIG_DIR names more than one folder. Set it to one Claude folder for --fetch.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: --timeout without --fetch
  "BW-05.l": "--timeout requires --fetch. Add --fetch or remove --timeout.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: --timeout outside 5 to 300
  "BW-05.m": "Invalid --timeout value: {value}. Use a number of seconds from 5 to 300.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: --max-age, --fail-over or --fail-on without --vendor
  "BW-05.n": "--max-age, --fail-over and --fail-on each require --vendor. Add --vendor to choose whose limits to check.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: --fail-on with --vendor codex
  "BW-05.o": "Codex gives no severity for --fail-on to check. Use --fail-over to check a percentage instead.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: bad --max-age value
  "BW-05.p": "Invalid --max-age value: {value}. Use minutes, hours or days, such as 30m, 2h or 1d.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: bad --fail-over value
  "BW-05.q": "Invalid --fail-over value: {value}. Use a percentage from 0 to 100.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: bad --fail-on value (on quota)
  "BW-05.r": "Invalid --fail-on value: {value}. Use warning or critical.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: a relative path in AIPLANAUDIT_CLAUDE
  "BW-05.s": "AIPLANAUDIT_CLAUDE contains a relative path. Set it to the absolute path of the Claude Code program.",
  // packages/cli/src/parser.ts, line 43, usage error, exit 1: --max-age, --fail-over or --fail-on with --vendor cursor
  "BW-05.t": "Cursor logs contain no plan limits to check. Remove --max-age, --fail-over and --fail-on when using --vendor cursor.",
  // packages/cli/src/verbs/quota.ts, line 27, gate missing: no reading at all
  "BW-06.a": "No stored reading for {vendor} is available to check. For Claude, run quota --fetch; for Codex, use Codex and scan again.",
  // packages/cli/src/verbs/quota.ts, line 27, gate stale
  "BW-06.b": "The newest reading for {vendor} is {age} old; --max-age allows {limit}. For Claude, run quota --fetch; for Codex, use Codex and scan again.",
  // packages/cli/src/verbs/quota.ts, line 27, gate inFuture
  "BW-06.c": "The newest reading for {vendor} is dated {observedAt}, more than five minutes ahead of your clock. Check your clock.",
  // packages/cli/src/verbs/quota.ts, line 27, gate overPercent
  "BW-06.d": "{vendor} limit {window} ({scope}) is {percent}% used, at or over your --fail-over threshold of {limit}%.",
  // packages/cli/src/verbs/quota.ts, line 27, gate overSeverity
  "BW-06.e": "{vendor} limit {window} ({scope}) has severity {severity}, which fails your --fail-on check for {limit}.",
  // packages/cli/src/verbs/quota.ts, line 27, gate noSeverity
  "BW-06.f": "The newest reading for Claude limit {window} ({scope}) has no severity, so --fail-on cannot judge it. Run quota --fetch to get a new reading.",
  // packages/cli/src/verbs/quota.ts, line 27, gate missing: readings exist, but nothing is left to judge
  "BW-06.g": "Every reading for {vendor} is past its reset time or too old, leaving nothing to check. For Claude, run quota --fetch; for Codex, use Codex and scan again.",
  // docs/privacy.md, line 9
  "BW-07.a": "Quota readings contain vendor, local machine id, hashed or null account id, reported window label and minutes, and reported percentage. They also contain reset time, observation time, scope, source and severity. Claude status line stdin is projected in memory to percentages and reset times only. From `quota --fetch`, the tool keeps each limit's kind, percentage used, reset time, scope and severity, plus the call time. The rest of the report is dropped in memory. Spend-limit dollar fields are discarded, and spend observations never appear as quota windows. Codex plan names, credits, limit names and ids, individual limits and reached-state fields are discarded. The tool never reads Claude Code's login.",
  // docs/data-sources.md, line 27
  "BW-07.c": "Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. `quota --fetch` starts Claude Code, which makes its own request to Anthropic.",
  // README.md, line 131
  "BW-07.d": "Claude quota comes from the status line hook or <code>quota --fetch</code> when you run it. In a terminal without <code>--yes</code>, <code>statusline install</code> shows the change and asks before writing.",
  // packages/cli/src/verbs/sources.ts, line 19; twin: packages/cli/src/verbs/sources.ts, line 88
  "BW-07.e": "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them",
  // packages/cli/src/registry.ts, line 114; twin: docs/reference.md, line 153
  "BW-07.f": "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them.",
  // packages/cli/src/verbs/sources.ts, after line 113
  "BW-07.g": "Kept from quota --fetch: limit kind, percentage used, reset time, scope, severity and call time",
  // packages/cli/src/verbs/sources.ts, line 16; twin: packages/cli/src/verbs/sources.ts, line 80; twin: packages/cli/src/verbs/sources.ts, line 107
  "BW-23.a": "read-only; stores from any older version are upgraded first",
  // packages/cli/src/registry.ts, line 19
  "BW-23.c": "0 ok | 1 usage error | 2 operational failure | 3 transport/IO failure | 4 to 9 quota --fetch errors",
  // docs/reference.md, line 493
  "BW-40": "The `statusline` hook reads the JSON supplied on stdin and keeps only reported `rate_limits` percentages and reset times. It never keeps session ids, names, prompt ids, paths, repository details, model or cost fields. Claude quota also comes from `quota --fetch` when you run it. Codex quota comes from `rate_limits` blocks in rollouts. Plan names, credit fields and limit identifiers are discarded before storage.",
  // docs/reference.md, line 42
  "BW-41": "`CLAUDE_CONFIG_DIR` is split with the operating system path delimiter. Its entries replace default Claude reads for that run. Scans accept several folders; `quota --fetch` requires one.",
  // docs/reference.md, line 513
  "BW-43": "The shipped price snapshot is local. Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot. `quota --fetch` starts Claude Code, which makes its own request to Anthropic.",
  // packages/cli/src/verbs/quota.ts, line 16, storeUnavailable, exit 3
  "BX-01": "The store cannot take new readings: another run holds its lock, the disk is full, a newer AI Plan Audit version created the store, or the store exceeds the WASM SQLite fallback driver's limit. Run aiplanaudit doctor for details.",
} as const;

export type WordId = keyof typeof words;

// The text with its values put in.
export const said = (id: WordId, values: Record<string, string | number> = {}): string =>
  words[id].replace(/\{(\w+)\}/g, (whole, name: string) => name in values ? String(values[name]) : whole);

// The text as a pattern, for the values no ruling writes down; a value given is matched exactly.
export const saidLike = (id: WordId, values: Record<string, string | number> = {}): RegExp =>
  new RegExp(words[id].split(/(\{\w+\})/).map((part) => {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    if (name !== undefined && !(name in values)) return '.+';
    return (name === undefined ? part : String(values[name])).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join(''));

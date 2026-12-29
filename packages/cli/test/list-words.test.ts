// The words that the numbered issue list gives to the README and the documents, byte for byte: those of the issues fixed in
// words alone, and those that tell a reader of the others. Each test names every text that is missing at once.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { telemetryFields } from '../../engine/src/telemetry/index.js';

const present: Array<[id: string, file: string, text: string]> = [
  ["BW-07.b", "docs/privacy.md", "The receipts table keeps a deterministic id, an input hash, the receipt JSON and its creation time. `quota` and `drift` receipts also keep the rows they printed; `rate` receipts keep their summaries. A `quota`, `rate` or `drift` receipt saved without figures by an older version prints without them until that receipt is made again with figures. Report receipts name hashed or null accounts, machine ids, date coverage, the reader versions found on the filtered records, dedupe rules, unknown event counts, price sources, unpriced models and totals. Reconciliation receipts name the ccusage file by a content hash and include reasoned correction audit entries. Import receipts describe only the input: its canonical schema, source machine ids, record counts, reader versions and timestamp range. Import outcome counts are printed and are not stored in the receipt. Exports never contain clear paths or prompt text. `--all` includes machine and hashed account ids for import."],
  ["BW-10.b", "docs/reference.md", "A model or tier without a matching snapshot row is unpriced, never zero. A + after a cost means usage without a price is excluded. The line below the table names each affected model and its token count."],
  ["BW-11.a", "docs/reference.md", "Claude usage logged as fast uses Claude's fast prices. Codex's `priority` tier is Fast and uses fast prices. The `flex` and `ultrafast` tiers each have their own prices. The `default` tier, or no tier, uses standard prices. An unknown Codex tier is stored as read and has no price. A fast price removed from the vendor's page has no cache prices. Cached usage at that price has no cost shown, and the model is named."],
  ["BW-11.b", "docs/reference.md", "Codex's log records the tier you set, not the tier the server applied. The cost shown follows that setting."],
  ["BW-11.c", "docs/reference.md", "Codex cache writes use OpenAI's 30-minute cache write price. They are no longer counted again as ordinary input. The log does not distinguish 12-hour cache writes, so these also use the 30-minute price. Their published price is higher, so the cost shown can be too low."],
  ["BW-11.d", "docs/reference.md", "All usage is priced using the dated snapshot, rather than prices from the day of usage. If a price changed, older usage shows the snapshot's price."],
  ["BW-12.a", "docs/reference.md", "Doctor writes when upgrading a store from an older version. With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, it saves your choice to stop telemetry. With telemetry on and neither variable set, it can queue and send the day's telemetry after its output, writing to and beside the store."],
  ["BW-12.b", "docs/reference.md", "Manual text and the docs/reference.md verb reference come from this registry."],
  ["BW-13.d", "docs/reference.md", "The main SQLite driver comes prebuilt for macOS, Linux (glibc and musl) and Windows, each on x64 and arm64. Other systems, such as 32-bit ARM Linux, use the bundled WASM SQLite fallback. `doctor` shows a warning when the fallback is in use. The fallback refuses stores larger than 64 MiB or with a non-empty WAL file beside them. A WAL file holds writes the main driver has not merged into the store."],
  ["BW-14.c", "docs/reference.md", "An unknown event is a log line of a kind the tool does not read. Your files are not faulty, but totals may be low if these events contain usage. `scan --json` and `doctor` list the kinds and counts. The events are kept so a newer version may read them."],
  ["BW-15.a", "docs/reference.md", "After an import, report counts your local records and the imported records. Use --machine with report to count records from one machine only."],
  ["BW-15.b", "docs/reference.md", "`import <file>` reads only the named JSON, NDJSON or CSV export and the store. It does not read vendor files or stdin. It validates every row before opening a writable store. Records and one import receipt are then merged in one transaction under the store lock. Update the receiving machine before the machines that export to it. Version 0.1.0 refuses exports from 0.2.0; version 0.2.0 accepts exports from 0.1.0. If a scan corrects a record, importing it again does not update a copy already held in the receiving store. To get corrected figures there, import fresh exports made with `--all` from every machine into a new store."],
  ["BW-16.c", "docs/reference.md", "Reports capture failures by kind and the local price snapshot age. A snapshot older than 30 days is a warning only when a newer version is known to exist. Otherwise it is information."],
  ["BW-17.a", "docs/reference.md", "You can build a self-contained local HTML report and import and export records across machines. Reports include tokens, API-equivalent cost, quota rates, drift and the dated price snapshot."],
  ["BW-17.b", "docs/reference.md", "Saved receipts keep and reprint the rows from quota and drift, and the summaries from rate. A quota, rate or drift receipt saved without figures by an older version prints without them until that receipt is made again with figures."],
  ["BW-18.a", "README.md", "First, run `aiplanaudit report --by week` to see tokens and API-equivalent cost by week. It scans your local usage first."],
  ["BW-18.c", "README.md", "Remove the tool and its data"],
  ["BW-18.d", "README.md", "1. If you installed the Claude status line hook, run `aiplanaudit statusline remove` first. It needs the installed command.\n2. Run `aiplanaudit sources` to find the store, then delete the data folder that holds it. Deleting this folder permanently deletes your stored usage history and receipts. If you set `AIPLANAUDIT_HOME` and used `quota --fetch`, also delete the empty `claude-usage` folder that command creates in the default data folder.\n3. Run `npm uninstall -g aiplanaudit` last to remove the command."],
  ["BW-18.e", "README.md", "Report a problem"],
  ["BW-18.f", "README.md", "Report problems on the [issues page](https://github.com/Stravica/ai-plan-audit/issues). The page is public, so leave out anything you want to keep to yourself."],
  ["BW-19", "docs/telemetry-fields.md", "Telemetry has no new fields. Token ranges count input, output, cache reads and cache writes. Reasoning tokens now count once within output instead of twice, so some token ranges are lower. Codex cache write prices make some cost ranges appear. Quota ranges still require a percentage rise between paired quota readings. Both readings must now have reset times less than 60 seconds apart, changing some quota ranges."],
  ["BW-21", "docs/privacy.md", "The publisher stores neither your IP address nor request headers. The site's own code forwards only the request body and its content type to the receiving service. Cloudflare adds headers, including a two-letter country code, but none contains your IP address. The receiving service does not read, store or log these headers. Cloudflare processes your connection, including your IP address, to deliver the request."],
  ["BW-22.a", "services/aggregate/README.md", "For about a second after deployment, the old version can still accept a post."],
  ["BW-22.c", "docs/release-checklist.md", "The workflow passes no provenance flag. A version published from a private repository carries no provenance because npm refuses it from a private source. From a public repository, trusted publishing attaches provenance without the flag."],
  ["BW-23.b", "docs/privacy.md", "`doctor` upgrades stores from any older version by writing under the store lock. It then opens the store read-only, runs `PRAGMA quick_check`, measures the database and SQLite sidecar file sizes, and reads aggregate counts. It also names unknown event kinds with their counts. It does not copy or expose stored event envelopes. Unless you turn update checks off, its feed line comes from one request for the release file, with a 10 second limit."],
  ["BW-42", "docs/reference.md", "rate uses only pairs of quota readings with a percentage rise. Both readings must have reset times less than 60 seconds apart."],
  ["BW-44.a", "docs/reference.md", "reprint any saved receipt or reproduce a report receipt"],
  ["BW-44.b", "README.md", "Reprint any saved receipt or reproduce a report receipt. Report receipts list date coverage, price sources, unpriced models and totals. Saved quota, rate and drift receipts also print their figures. A receipt saved without figures by an older version prints without them until that receipt is made again with figures."],
  ["BW-45", "docs/telemetry-fields.md", "A tokens-per-percent range for each reported quota series and model, excluding readings from `quota --fetch`"],
  ["BW-47", "docs/reference.md", "Codex reads each configured home's `sessions/YYYY/MM/DD/rollout-*.jsonl`, `.jsonl.zst` files and both forms under `archived_sessions/`. `CODEX_HOME` entries are separated by the operating system path delimiter and replace `~/.codex` for that run. The CLI version comes only from `session_meta.payload.cli_version`. Codex stable record ids use the response id where present, else the session id and a digest of the cumulative token total. A running total that falls and then returns to earlier figures gets its own record id. Unchanged zstd archives are skipped by compressed size and modification time; a changed archive is decompressed from the start and record ids dedupe it. When a Codex session file grows between scans, new lines keep the session, account and model given earlier in the file. A scan also corrects Codex usage stored without its session by earlier test releases, even from files no longer on disk, where stored events identify the session; otherwise, the usage stays as it was."],
  ["BX-06.b", "docs/reference.md", "`event_msg/raw_response_completed` records uncounted usage from Codex's automatic approval reviews and is listed by `scan --json` and `doctor`."],
  ["BX-10", "docs/privacy.md", "Recent Claude Code transcripts can name the account. AI Plan Audit does not read that information, so Claude's account id field stays `null`."],
  ["BY-01", "docs/reference.md", "In `quota --json`, find the plain Claude weekly limit with `vendor` exactly `claude`, `windowLabel` exactly `7d` and `scope` exactly `all-models`. For one model's weekly limit, keep those `vendor` and `windowLabel` values and match `scope` exactly to the model's name.\n\n| `scope` | Meaning |\n| --- | --- |\n| `all-models` | A session or weekly limit with no model or surface restriction. |\n| A model name, such as `Fable` | A limit for that model only. |\n| Model name followed by ` / ` and a surface, such as `Fable / desktop` | A limit for one model on one surface. The surface after ` / ` says where Claude is used, such as `desktop`. |\n| `all-models / ` followed by a surface, such as `all-models / desktop` | A limit for one surface with no model named, separate from the plain weekly limit. |\n| `not stated` | An unknown kind of limit with no scope given. |\n| Any scope above ending in ` / other`, such as `all-models / other` | The limit has a part this version does not know. |\n\nThe field names and these `scope` texts are stable for scripts. Only changes to existing field names or these `scope` texts give the JSON a new schema name, replacing `aiplanaudit.quota.v1`."],
  ["BY-02", "docs/reference.md", "Within Claude Code session folders inside project folders, `scan` skips `scratchpad` and `tool-results` because they hold working files, not transcripts. Folders with either name anywhere else are still read."],
];
const removed: Array<[file: string, text: string]> = [
  ["README.md", " It stores receipts."],
  ["docs/reference.md", " Unrecorded reconciliation values show `No data`."],
];

test('Issue list, words: each approved text stands in its document', async () => {
  const missing: string[] = [];
  for (const [id, file, text] of present) if (!(await readFile(file, 'utf8')).includes(text)) missing.push(`${id} ${file}`);
  assert.deepEqual(missing, []);
});

test('Issue 74, words: the paragraph on network requests names the request that a fetch leads to, once and in its place', async () => {
  const sentence = '`quota --fetch` starts Claude Code, which makes its own request to Anthropic.';
  const before = 'Each response is limited to 16 MiB and 25 seconds.'; const after = 'Cursor is read from local files only, with no network call.';
  const text = await readFile('docs/privacy.md', 'utf8');
  const paragraphs = text.split(/\r?\n\r?\n/).filter((paragraph) => paragraph.includes(before));
  assert.equal(paragraphs.length, 1, 'the paragraph on network requests is not there once');
  assert.ok(paragraphs[0]!.includes(`${before} ${sentence} ${after}`), `docs/privacy.md does not say, between "${before}" and "${after}": ${sentence}`);
  assert.equal(text.split(sentence).length - 1, 1, 'the sentence stands more than once');
});

test('Issue list, words: the lines that were taken out are gone', async () => {
  const left: string[] = [];
  for (const [file, text] of removed) if ((await readFile(file, 'utf8')).includes(text)) left.push(`${file}: ${text.slice(0, 60)}`);
  assert.deepEqual(left, []);
});

test('Issue list, words: the days of history in the snapshot are described as counted in UTC', () => {
  assert.equal(telemetryFields.find(({ key }) => key === 'daysHistoryHeld')?.description, 'inclusive UTC calendar-day span held');
});

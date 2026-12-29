import { findVerb, matchVerb, type FlagDefinition, type VerbDefinition } from './registry.js';
import type { ReportBy } from '../../engine/src/report.js';
import type { ReconcileCategory } from '../../engine/src/store/index.js';
import type { ReconcileSeverity } from '../../engine/src/reconcile/index.js';

export interface ParsedCommand {
  kind: 'rootHelp' | 'bareVersion' | 'verbHelp' | 'manual' | 'run';
  verb?: VerbDefinition;
  json: boolean;
  csv: boolean;
  ndjson: boolean;
  quiet: boolean;
  noScan: boolean;
  tree: boolean;
  store?: string;
  vendor?: string;
  account?: string;
  machine?: string;
  model?: string;
  since?: string;
  until?: string;
  timeZone?: string;
  by: ReportBy;
  format: 'json' | 'csv' | 'ndjson' | 'html';
  all: boolean;
  fullSessionIds?: boolean;
  receiptFor: boolean;
  yes: boolean;
  check: boolean;
  ccusage?: string;
  failOn?: ReconcileSeverity;
  fetch: boolean;
  timeoutSeconds: number;
  maxAge?: { text: string; seconds: number };
  failOver?: number;
  failOnSeverity?: 'warning' | 'critical';
  noReceipt: boolean;
  correctDay?: string;
  correctModel?: string;
  correctCategory?: ReconcileCategory;
  correctTokens?: number;
  correctCostMicroUsd?: number;
  reason?: string;
  id?: string;
  file?: string;
  telemetryAction: 'status' | 'show' | 'off' | 'on';
}

export class UsageError extends Error {}

const DEFAULT_FETCH_SECONDS = 30;

const quotaUsage = {
  running: 'quota --fetch cannot run inside the Claude Code session it started. Remove quota --fetch from any hook that runs it.',
  vendor: '--fetch works only with Claude. Use --vendor claude, or remove --fetch to read stored quota for another vendor.',
  configFolders: 'CLAUDE_CONFIG_DIR names more than one folder. Set it to one Claude folder for --fetch.',
  timeoutAlone: '--timeout requires --fetch. Add --fetch or remove --timeout.',
  timeout: 'Invalid --timeout value: {value}. Use a number of seconds from 5 to 300.',
  gateAlone: '--max-age, --fail-over and --fail-on each require --vendor. Add --vendor to choose whose limits to check.',
  codexSeverity: 'Codex gives no severity for --fail-on to check. Use --fail-over to check a percentage instead.',
  maxAge: 'Invalid --max-age value: {value}. Use minutes, hours or days, such as 30m, 2h or 1d.',
  failOver: 'Invalid --fail-over value: {value}. Use a percentage from 0 to 100.',
  failOn: 'Invalid --fail-on value: {value}. Use warning or critical.',
  relativeProgram: 'AIPLANAUDIT_CLAUDE contains a relative path. Set it to the absolute path of the Claude Code program.',
  cursorGate: 'Cursor logs contain no plan limits to check. Remove --max-age, --fail-over and --fail-on when using --vendor cursor.',
};

// An option that cannot do anything where it stands.
const idleOptionUsage = {
  scanNoScan: 'scan conflicts with --no-scan. Remove --no-scan to run aiplanaudit scan.',
  receiptFilter: 'receipt with an id does not accept report filters such as --vendor or --since. Remove the filters, or use receipt --for to make a report receipt.',
  receiptIdAndFor: 'Cannot combine receipt <id>, which prints a saved receipt, with receipt --for, which makes a new report receipt; nothing was done.',
  exportFormats: 'export cannot use two different formats from --format, --csv or --ndjson. Choose one format.',
  exportSessionIds: '--full-session-ids requires an HTML export. Use export --format html, or remove --full-session-ids.',
  exportZone: 'export --tz requires an HTML export. Use --format html, or remove --tz.',
};

const badValue = (text: string, value: string | undefined): UsageError => new UsageError(text.replace('{value}', () => value ?? ''));

// Whole minutes, hours or days, from one minute up.
function ageSeconds(value: string): number | undefined {
  const parts = /^(\d+)([mhd])$/.exec(value);
  const seconds = Number(parts?.[1]) * (parts?.[2] === 'd' ? 86_400 : parts?.[2] === 'h' ? 3_600 : 60);
  return parts && seconds >= 60 && Number.isSafeInteger(seconds) ? seconds : undefined;
}

function checkQuotaOptions(command: { fetch: boolean; vendor?: string; maxAge?: unknown; failOver?: number; failOnSeverity?: string }, timeoutGiven: boolean): void {
  if (timeoutGiven && !command.fetch) throw new UsageError(quotaUsage.timeoutAlone);
  if (command.fetch && command.vendor && command.vendor !== 'claude') throw new UsageError(quotaUsage.vendor);
  if (command.maxAge === undefined && command.failOver === undefined && command.failOnSeverity === undefined) return;
  if (!command.vendor) throw new UsageError(quotaUsage.gateAlone);
  if (command.vendor === 'cursor') throw new UsageError(quotaUsage.cursorGate);
  if (command.vendor === 'codex' && command.failOnSeverity !== undefined) throw new UsageError(quotaUsage.codexSeverity);
}

// What the environment of a run with --fetch may not say; the quota command finds it before anything is read or written.
export function fetchRefused(refusal: 'alreadyRunning' | 'severalConfigFolders' | 'relativeProgram'): UsageError {
  const texts = { alreadyRunning: quotaUsage.running, severalConfigFolders: quotaUsage.configFolders, relativeProgram: quotaUsage.relativeProgram };
  return new UsageError(texts[refusal]);
}

type ParsedFlags = Omit<ParsedCommand, 'kind' | 'verb'> & { help: boolean; bareVersion: boolean };

// Export has one format; the four options that name one may repeat it but not disagree.
function chooseExportFormat(result: ParsedFlags, formatGiven: boolean, zoneGiven: boolean): void {
  const named = new Set<ParsedCommand['format']>([...(formatGiven ? [result.format] : []),
    ...(result.json ? ['json' as const] : []), ...(result.csv ? ['csv' as const] : []), ...(result.ndjson ? ['ndjson' as const] : [])]);
  if (named.size > 1) throw new UsageError(idleOptionUsage.exportFormats);
  [result.format = 'json'] = named;
  if (result.format === 'html') return;
  if (result.fullSessionIds) throw new UsageError(idleOptionUsage.exportSessionIds);
  if (zoneGiven) throw new UsageError(idleOptionUsage.exportZone);
}

// The report filters of `receipt --for`; a stored receipt has its own.
const receiptFilters = new Set(['--by', '--since', '--until', '--vendor', '--account', '--machine', '--model', '--tz']);

const flagKey = (definition: FlagDefinition): string[] => definition.name.split(',').map((part) => part.trim());

function validWhen(value: string): boolean {
  return /^\d+[dw]$/.test(value) || (!Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}/.test(value));
}

function validTimeZone(value: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(); return true; } catch { return false; }
}

// `takesOne` is for a verb with one file or id, which may stand before, between or after its options.
function parseFlags(args: string[], verb: VerbDefinition, takesOne = false): ParsedFlags & { positional?: string } {
  const allowed = new Map<string, FlagDefinition>();
  for (const definition of verb.flags) for (const key of flagKey(definition)) allowed.set(key, definition);
  const result: ParsedFlags & { positional?: string } = {
    json: false, csv: false, ndjson: false, quiet: false, noScan: false, tree: false, by: 'day', format: 'json', all: false, receiptFor: false, yes: false, check: false, fetch: false, timeoutSeconds: DEFAULT_FETCH_SECONDS, noReceipt: false, telemetryAction: 'status', help: false, bareVersion: false,
  };
  const given = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg && !arg.startsWith('-') && takesOne && result.positional === undefined) { result.positional = arg; continue; }
    if (!arg?.startsWith('-')) throw new UsageError(`unexpected argument: ${arg}`);
    if (verb.name === 'scan' && arg === '--no-scan') throw new UsageError(idleOptionUsage.scanNoScan);
    const definition = allowed.get(arg);
    if (!definition) throw new UsageError(`unknown flag: ${arg}`);
    given.add(arg);
    let value: string | undefined;
    if (definition.value) {
      value = args[index + 1];
      const signedInteger = arg === '--correct-tokens' || arg === '--correct-cost-micro-usd';
      if (!value || (value.startsWith('-') && !(signedInteger && /^-\d+$/.test(value)))) throw new UsageError(`missing value for ${arg}`);
      index += 1;
    }
    if (arg === '--json') result.json = true;
    else if (arg === '--csv') result.csv = true;
    else if (arg === '--ndjson') result.ndjson = true;
    else if (arg === '--quiet') result.quiet = true;
    else if (arg === '--no-scan') result.noScan = true;
    else if (arg === '--tree') result.tree = true;
    else if (arg === '--all') result.all = true;
    else if (arg === '--full-session-ids') result.fullSessionIds = true;
    else if (arg === '--for') result.receiptFor = true;
    else if (arg === '--yes') result.yes = true;
    else if (arg === '--check') result.check = true;
    else if (arg === '--format') {
      if (!['json', 'csv', 'ndjson', 'html'].includes(value ?? '')) throw new UsageError(`bad value for --format: ${value}`);
      result.format = value as typeof result.format;
    }
    else if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--version') result.bareVersion = true;
    else if (arg === '--store') result.store = value as string;
    else if (arg === '--fetch') result.fetch = true;
    else if (arg === '--no-receipt') result.noReceipt = true;
    else if (arg === '--timeout') {
      const seconds = /^\d+$/.test(value ?? '') ? Number(value) : Number.NaN;
      if (!(seconds >= 5 && seconds <= 300)) throw badValue(quotaUsage.timeout, value);
      result.timeoutSeconds = seconds;
    }
    else if (arg === '--max-age') {
      const seconds = ageSeconds(value ?? '');
      if (!value || seconds === undefined) throw badValue(quotaUsage.maxAge, value);
      result.maxAge = { text: value, seconds };
    }
    else if (arg === '--fail-over') {
      const percent = /^\d+(\.\d+)?$/.test(value ?? '') ? Number(value) : Number.NaN;
      if (!(percent >= 0 && percent <= 100)) throw badValue(quotaUsage.failOver, value);
      result.failOver = percent;
    }
    // Two scales: a limit's severity is the vendor's word, a finding's is this tool's.
    else if (arg === '--fail-on' && verb.name === 'quota') {
      if (value !== 'warning' && value !== 'critical') throw badValue(quotaUsage.failOn, value);
      result.failOnSeverity = value;
    }
    else if (arg === '--ccusage') result.ccusage = value as string;
    else if (arg === '--fail-on') {
      if (!['info', 'warn', 'error'].includes(value ?? '')) throw new UsageError(`bad value for --fail-on: ${value}`);
      result.failOn = value as ReconcileSeverity;
    }
    else if (arg === '--correct-day') {
      if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new UsageError(`bad value for --correct-day: ${value}`);
      result.correctDay = value;
    }
    else if (arg === '--correct-model') result.correctModel = value as string;
    else if (arg === '--correct-category') {
      if (!['subagents', 'rewrittenTranscripts', 'priceTable', 'forksAndResumes', 'unknown'].includes(value ?? '')) {
        throw new UsageError(`bad value for --correct-category: ${value}`);
      }
      result.correctCategory = value as ReconcileCategory;
    }
    else if (arg === '--correct-tokens' || arg === '--correct-cost-micro-usd') {
      if (!value || !/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new UsageError(`bad value for ${arg}: ${value}`);
      if (arg === '--correct-tokens') result.correctTokens = Number(value); else result.correctCostMicroUsd = Number(value);
    }
    else if (arg === '--reason') result.reason = value as string;
    else if (arg === '--vendor') {
      if (!['claude', 'codex', 'cursor'].includes(value ?? '')) throw new UsageError(`bad value for --vendor: ${value}`);
      result.vendor = value as string;
    } else if (arg === '--account') result.account = value as string;
    else if (arg === '--machine') result.machine = value as string;
    else if (arg === '--model') result.model = value as string;
    else if (arg === '--since' || arg === '--until') {
      if (!value || !validWhen(value)) throw new UsageError(`bad value for ${arg}: ${value}`);
      if (arg === '--since') result.since = value; else result.until = value;
    } else if (arg === '--tz') {
      if (!value || !validTimeZone(value)) throw new UsageError(`bad value for --tz: ${value}`);
      result.timeZone = value;
    } else if (arg === '--by') {
      if (!['day', 'week', 'month', 'model', 'session', 'project'].includes(value ?? '')) throw new UsageError(`bad value for --by: ${value}`);
      result.by = value as ReportBy;
    }
  }
  const runs = !result.help && !result.bareVersion;
  if (verb.name === 'export' && runs) chooseExportFormat(result, given.has('--format'), given.has('--tz'));
  if (verb.name === 'receipt' && runs && result.positional !== undefined && result.receiptFor) throw new UsageError(idleOptionUsage.receiptIdAndFor);
  if (verb.name === 'receipt' && runs && result.positional !== undefined
    && [...given].some((arg) => receiptFilters.has(arg))) throw new UsageError(idleOptionUsage.receiptFilter);
  if ([result.json, result.csv, result.ndjson].filter(Boolean).length > 1) throw new UsageError('choose only one of --json, --csv or --ndjson');
  if (verb.name === 'quota' && runs) checkQuotaOptions(result, given.has('--timeout'));
  const correctionValues = [result.correctDay, result.correctModel, result.correctCategory, result.correctTokens,
    result.correctCostMicroUsd, result.reason];
  if (correctionValues.some((item) => item !== undefined)) {
    if (!result.correctDay || !result.correctModel || !result.correctCategory || !result.reason
      || (result.correctTokens === undefined && result.correctCostMicroUsd === undefined)) {
      throw new UsageError('a correction needs day, model, category, tokens or cost, and reason');
    }
  }
  return result;
}

const empty = (): Omit<ParsedCommand, 'kind'> => ({ json: false, csv: false, ndjson: false, quiet: false, noScan: false, tree: false, by: 'day', format: 'json', all: false, receiptFor: false, yes: false, check: false, fetch: false, timeoutSeconds: DEFAULT_FETCH_SECONDS, noReceipt: false, telemetryAction: 'status' });

function takeTelemetryAction(remaining: string[], verb: VerbDefinition): ParsedCommand['telemetryAction'] | undefined {
  if (verb.name !== 'telemetry' || !remaining[0] || remaining[0].startsWith('-')) return undefined;
  const action = remaining.shift();
  if (!action || !['status', 'show', 'off', 'on'].includes(action)) {
    throw new UsageError(`bad telemetry action: ${action}`);
  }
  return action as ParsedCommand['telemetryAction'];
}

// The options before the verb: the ones that every verb takes, and --json, which the verb then takes or refuses.
function takeLeadingOptions(args: string[]): string[] {
  const taken: string[] = [];
  while (args[0]?.startsWith('-') && args[0] !== '--version') {
    const arg = args.shift() ?? '';
    if (!['--json', '--quiet', '--no-scan', '--store', '--help', '-h'].includes(arg)) throw new UsageError(`unknown flag: ${arg}`);
    taken.push(arg);
    if (arg === '--store') {
      const value = args.shift();
      if (!value || value.startsWith('-')) throw new UsageError(`missing value for ${arg}`);
      taken.push(value);
    }
  }
  return taken;
}

export function parseArgv(argv: string[]): ParsedCommand {
  const args = [...argv];
  const leading = takeLeadingOptions(args);
  if (args[0] === '--version') {
    if (args.length > 1) throw new UsageError(`unexpected argument: ${args[1]}`);
    return { kind: 'bareVersion', ...empty() };
  }
  if (args.length === 0) {
    if (leading.includes('--json')) throw new UsageError('unknown flag: --json');
    return { kind: 'rootHelp', ...empty() };
  }
  if (args[0] === 'help') {
    const target = args[1];
    if (!target || target.startsWith('-')) {
      const helpVerb = findVerb('help');
      if (!helpVerb) throw new UsageError('help is unavailable');
      const parsed = parseFlags([...leading, ...args.slice(1)], helpVerb);
      return { kind: parsed.bareVersion ? 'bareVersion' : parsed.help ? 'verbHelp' : 'rootHelp', verb: helpVerb, ...parsed };
    }
    const matched = matchVerb(args.slice(1));
    if (!matched) throw new UsageError(`unknown verb: ${target}`);
    const remaining = args.slice(1 + matched.consumed);
    const telemetryAction = takeTelemetryAction(remaining, matched.verb);
    const parsed = parseFlags([...leading, ...remaining], matched.verb);
    const actionHelp = matched.verb.command.length > 1 || telemetryAction !== undefined;
    return { kind: parsed.bareVersion ? 'bareVersion' : actionHelp ? 'verbHelp' : 'manual', verb: matched.verb, ...parsed,
      ...(telemetryAction ? { telemetryAction } : {}) };
  }
  const matched = matchVerb(args);
  if (!matched) throw new UsageError(`unknown verb: ${args[0]}`);
  const remaining = args.slice(matched.consumed);
  const telemetryAction = takeTelemetryAction(remaining, matched.verb);
  const fileVerb = matched.verb.name === 'import' || matched.verb.name === 'cursor import';
  // Of an option on both sides of the verb, the later one holds.
  const { positional, ...parsed } = parseFlags([...leading, ...remaining], matched.verb, fileVerb || matched.verb.name === 'receipt');
  const kind = parsed.bareVersion ? 'bareVersion' : parsed.help ? 'verbHelp' : 'run';
  if (fileVerb && kind === 'run' && !positional) {
    throw new UsageError(`${matched.verb.name} needs exactly one file`);
  }
  if (matched.verb.name === 'reconcile' && kind === 'run' && !parsed.ccusage) throw new UsageError('reconcile needs --ccusage <json>');
  return { kind, verb: matched.verb, ...parsed,
    ...(telemetryAction ? { telemetryAction } : {}),
    ...(positional === undefined ? {} : fileVerb ? { file: positional } : { id: positional }) };
}

export function isOrdinaryTelemetryCommand(command: ParsedCommand): boolean {
  return command.kind === 'run' && command.verb !== undefined
    && command.verb.name !== 'telemetry' && command.verb.name !== 'statusline';
}

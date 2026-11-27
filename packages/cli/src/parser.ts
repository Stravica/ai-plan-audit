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

const flagKey = (definition: FlagDefinition): string[] => definition.name.split(',').map((part) => part.trim());

function validWhen(value: string): boolean {
  return /^\d+[dw]$/.test(value) || (!Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}/.test(value));
}

function validTimeZone(value: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(); return true; } catch { return false; }
}

function parseFlags(args: string[], verb: VerbDefinition): Omit<ParsedCommand, 'kind' | 'verb'> & { help: boolean; bareVersion: boolean } {
  const allowed = new Map<string, FlagDefinition>();
  for (const definition of verb.flags) for (const key of flagKey(definition)) allowed.set(key, definition);
  const result: Omit<ParsedCommand, 'kind' | 'verb'> & { help: boolean; bareVersion: boolean } = {
    json: false, csv: false, ndjson: false, quiet: false, noScan: false, tree: false, by: 'day', format: 'json', all: false, receiptFor: false, yes: false, check: false, telemetryAction: 'status', help: false, bareVersion: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg?.startsWith('-')) throw new UsageError(`unexpected argument: ${arg}`);
    const definition = allowed.get(arg);
    if (!definition) throw new UsageError(`unknown flag: ${arg}`);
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
  if ([result.json, result.csv, result.ndjson].filter(Boolean).length > 1) throw new UsageError('choose only one of --json, --csv or --ndjson');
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

const empty = (): Omit<ParsedCommand, 'kind'> => ({ json: false, csv: false, ndjson: false, quiet: false, noScan: false, tree: false, by: 'day', format: 'json', all: false, receiptFor: false, yes: false, check: false, telemetryAction: 'status' });

function takeTelemetryAction(remaining: string[], verb: VerbDefinition): ParsedCommand['telemetryAction'] | undefined {
  if (verb.name !== 'telemetry' || !remaining[0] || remaining[0].startsWith('-')) return undefined;
  const action = remaining.shift();
  if (!action || !['status', 'show', 'off', 'on'].includes(action)) {
    throw new UsageError(`bad telemetry action: ${action}`);
  }
  return action as ParsedCommand['telemetryAction'];
}

export function parseArgv(args: string[]): ParsedCommand {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    if (args.length > 1) throw new UsageError(`unexpected argument: ${args[1]}`);
    return { kind: 'rootHelp', ...empty() };
  }
  if (args[0] === '--version') {
    if (args.length > 1) throw new UsageError(`unexpected argument: ${args[1]}`);
    return { kind: 'bareVersion', ...empty() };
  }
  if (args[0]?.startsWith('-')) throw new UsageError(`unknown flag: ${args[0]}`);
  if (args[0] === 'help') {
    const target = args[1];
    if (!target) return { kind: 'rootHelp', ...empty() };
    if (target.startsWith('-')) {
      const helpVerb = findVerb('help');
      if (!helpVerb) throw new UsageError('help is unavailable');
      const parsed = parseFlags(args.slice(1), helpVerb);
      return { kind: parsed.bareVersion ? 'bareVersion' : parsed.help ? 'verbHelp' : 'rootHelp', verb: helpVerb, ...parsed };
    }
    const matched = matchVerb(args.slice(1));
    if (!matched) throw new UsageError(`unknown verb: ${target}`);
    const remaining = args.slice(1 + matched.consumed);
    const telemetryAction = takeTelemetryAction(remaining, matched.verb);
    const parsed = parseFlags(remaining, matched.verb);
    const actionHelp = matched.verb.command.length > 1 || telemetryAction !== undefined;
    return { kind: parsed.bareVersion ? 'bareVersion' : actionHelp ? 'verbHelp' : 'manual', verb: matched.verb, ...parsed,
      ...(telemetryAction ? { telemetryAction } : {}) };
  }
  const matched = matchVerb(args);
  if (!matched) throw new UsageError(`unknown verb: ${args[0]}`);
  const remaining = args.slice(matched.consumed);
  const telemetryAction = takeTelemetryAction(remaining, matched.verb);
  const id = matched.verb.name === 'receipt' && remaining[0] && !remaining[0].startsWith('-') ? remaining.shift() : undefined;
  const fileVerb = matched.verb.name === 'import' || matched.verb.name === 'cursor import';
  const file = fileVerb && remaining[0] && !remaining[0].startsWith('-') ? remaining.shift() : undefined;
  const parsed = parseFlags(remaining, matched.verb);
  const kind = parsed.bareVersion ? 'bareVersion' : parsed.help ? 'verbHelp' : 'run';
  if (fileVerb && kind === 'run' && !file) {
    throw new UsageError(`${matched.verb.name} needs exactly one file`);
  }
  if (matched.verb.name === 'reconcile' && kind === 'run' && !parsed.ccusage) throw new UsageError('reconcile needs --ccusage <json>');
  return { kind, verb: matched.verb, ...parsed,
    ...(telemetryAction ? { telemetryAction } : {}),
    ...(id ? { id } : {}), ...(file ? { file } : {}) };
}

export function isOrdinaryTelemetryCommand(command: ParsedCommand): boolean {
  return command.kind === 'run' && command.verb !== undefined
    && command.verb.name !== 'telemetry' && command.verb.name !== 'statusline';
}

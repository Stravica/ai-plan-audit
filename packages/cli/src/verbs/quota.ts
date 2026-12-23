import { buildQuota, judgeQuota, type QuotaDocument, type QuotaFreshness, type QuotaGateReason, type QuotaGates, type QuotaOptions,
  type QuotaRow, type QuotaVerdict } from '../../../engine/src/quota/report.js';
import { claudeUsageObservations, claudeUsageRefusal, fetchClaudeUsage, type ClaudeUsageFailure } from '../../../engine/src/quota/claude-usage.js';
import { coverageLine } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';
import { showFirstRunNotice } from '../notice.js';
import { fetchRefused } from '../parser.js';

export const noReceiptLine = 'no receipt stored';
export const receiptLine = (id: string | null | undefined): string => id === null ? noReceiptLine : `receipt ${id ?? 'unavailable'}`;

const withValues = (text: string, values: Record<string, string | number | null | undefined>): string =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => name in values ? String(values[name]) : whole);

// ---- quota --fetch

export interface QuotaFetch { source: 'claudeUsage'; observedAt: string; readings: number }

type FetchFailure = ClaudeUsageFailure | { code: 'storeUnavailable' };

export interface QuotaFetchError { schema: 'aiplanaudit.quotaFetchError.v1'; code: FetchFailure['code']; message: string; claudeExitCode?: number | null }

export type QuotaFetchResult =
  | { kind: 'fetched'; fetch: QuotaFetch }
  | { kind: 'failed'; exitCode: number; error: QuotaFetchError }
  | { kind: 'interrupted'; signal: NodeJS.Signals };

const fetchExitCodes: Record<FetchFailure['code'], number> = {
  folderUnusable: 3, storeUnavailable: 3, claudeNotFound: 4, claudeTimedOut: 5, claudeFailed: 6, noUsageReport: 7, noLimits: 8, reportUnreadable: 9,
};

const fetchTexts: Record<Exclude<FetchFailure['code'], 'claudeFailed'> | 'claudeFailedExit' | 'claudeFailedSignal', string> = {
  folderUnusable: "Claude Code's working folder cannot be used: {folder}. Make sure this folder is empty, is not a link and can be created.",
  storeUnavailable: "The store cannot take new readings: another run holds its lock, the disk is full, a newer AI Plan Audit version created the store, or the store exceeds the WASM SQLite fallback driver's limit. Run aiplanaudit doctor for details.",
  claudeNotFound: 'Claude Code could not start. Set AIPLANAUDIT_CLAUDE to the absolute path of the Claude Code program; on Windows, claude.cmd alone is not enough.',
  claudeTimedOut: 'Claude Code exceeded the time limit of {seconds} seconds and was stopped with everything it started. Try again with a longer --timeout, up to 300 seconds.',
  claudeFailedExit: 'Claude Code ended with exit code {exitCode}. Check that Claude Code runs on its own, then try again.',
  claudeFailedSignal: 'Claude Code was stopped by signal {signal}. Try again and check that nothing else is stopping Claude Code.',
  noUsageReport: 'No usage report is available: Claude Code may not provide one, or may not be signed in with a plan. Update Claude Code or sign in to it, then try again.',
  noLimits: 'No plan limits are available. Open /usage in Claude Code to check that your plan shows limits, then try again.',
  reportUnreadable: 'AI Plan Audit could not use the report. Update AI Plan Audit with npm install -g aiplanaudit, then try again.',
};

function fetchFailed(failure: FetchFailure): QuotaFetchResult {
  const text = failure.code !== 'claudeFailed' ? fetchTexts[failure.code]
    : failure.signal === null ? fetchTexts.claudeFailedExit : fetchTexts.claudeFailedSignal;
  return { kind: 'failed', exitCode: fetchExitCodes[failure.code], error: { schema: 'aiplanaudit.quotaFetchError.v1', code: failure.code,
    message: withValues(text, { ...failure }), ...(failure.code === 'claudeFailed' ? { claudeExitCode: failure.exitCode } : {}) } };
}

export function checkFetchEnvironment(): void {
  const refusal = claudeUsageRefusal(process.env);
  if (refusal) throw fetchRefused(refusal);
}

// The notice, then the store looked at and let go, then Claude Code with no lock held, then all its readings or none.
export async function fetchQuota(storeOverride: string | undefined, timeoutSeconds: number): Promise<QuotaFetchResult> {
  const openWritable = (): ReturnType<typeof openStore> => openStore(storeOverride ? { storeOverride } : {});
  try {
    await showFirstRunNotice(storeOverride);
    await (await openWritable()).close();
  } catch { return fetchFailed({ code: 'storeUnavailable' }); }
  const outcome = await fetchClaudeUsage(timeoutSeconds);
  if (outcome.kind === 'interrupted') return outcome;
  if (outcome.kind === 'failed') return fetchFailed(outcome.failure);
  const { limits, observedAt } = outcome;
  try {
    const store = await openWritable();
    try {
      await store.transaction(async () => {
        for (const reading of claudeUsageObservations(limits, store.machineId, observedAt)) {
          // The insert passes over a row the table refuses, and a report is never stored in part.
          if (!store.insertQuotaObservation(reading)) throw new Error('a reading was not stored');
        }
      });
    } finally { await store.close(); }
  } catch { return fetchFailed({ code: 'storeUnavailable' }); }
  return { kind: 'fetched', fetch: { source: 'claudeUsage', observedAt, readings: limits.length } };
}

// ---- The gates

const gateTexts = {
  noReading: 'No stored reading for {vendor} is available to check. For Claude, run quota --fetch; for Codex, use Codex and scan again.',
  stale: 'The newest reading for {vendor} is {age} old; --max-age allows {limit}. For Claude, run quota --fetch; for Codex, use Codex and scan again.',
  inFuture: 'The newest reading for {vendor} is dated {observedAt}, more than five minutes ahead of your clock. Check your clock.',
  overPercent: '{vendor} limit {window} ({scope}) is {percent}% used, at or over your --fail-over threshold of {limit}%.',
  overSeverity: '{vendor} limit {window} ({scope}) has severity {severity}, which fails your --fail-on check for {limit}.',
  noSeverity: 'The newest reading for Claude limit {window} ({scope}) has no severity, so --fail-on cannot judge it. Run quota --fetch to get a new reading.',
  nothingLeft: 'Every reading for {vendor} is past its reset time or too old, leaving nothing to check. For Claude, run quota --fetch; for Codex, use Codex and scan again.',
};

const vendorNames = new Map([['claude', 'Claude'], ['codex', 'Codex']]);

// Whole minutes, rounded up, so that a reading past its limit never reads as if it were at it.
function ageText(milliseconds: number): string {
  const minutes = Math.ceil(milliseconds / 60_000);
  const parts = [[Math.floor(minutes / 1_440), 'd'], [Math.floor(minutes / 60) % 24, 'h'], [minutes % 60, 'm']] as const;
  return parts.filter(([count]) => count > 0).map(([count, unit]) => `${count}${unit}`).join(' ');
}

// Every reason on one line; two limits with the same thing to say say it once.
export function gateLine(verdict: QuotaVerdict, vendor: string, generatedAt: string, asked: QuotaGates & { maxAgeText?: string }): string {
  const text = (reason: QuotaGateReason, observedAt: string | null): string => {
    const values = { vendor: vendorNames.get(vendor) ?? vendor, window: reason.windowLabel, scope: reason.scope, percent: reason.usedPercent,
      severity: reason.severity, observedAt };
    switch (reason.code) {
      case 'missing': return withValues(verdict.held ? gateTexts.nothingLeft : gateTexts.noReading, values);
      case 'stale': return withValues(gateTexts.stale, { ...values, limit: asked.maxAgeText,
        age: ageText(Date.parse(generatedAt) - Date.parse(observedAt ?? generatedAt)) });
      case 'inFuture': return withValues(gateTexts.inFuture, values);
      case 'overPercent': return withValues(gateTexts.overPercent, { ...values, limit: asked.failOver });
      case 'overSeverity': return withValues(gateTexts.overSeverity, { ...values, limit: asked.failOn });
      case 'noSeverity': return withValues(gateTexts.noSeverity, values);
    }
  };
  return [...new Set(verdict.gate.reasons.map((reason, index) => text(reason, verdict.observedAt[index] ?? null)))].join('; ');
}

// ---- The document

export interface QuotaOutput extends QuotaDocument { freshness?: QuotaFreshness; gate?: QuotaVerdict['gate']; fetch?: QuotaFetch }

export async function quotaResult(storeOverride: string | undefined, options: QuotaOptions, warning?: (value: string) => void,
  noReceipt = false, gates?: QuotaGates): Promise<{ document: QuotaDocument; verdict: QuotaVerdict | undefined; claudeLimitsStored: boolean }> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let document: QuotaDocument;
  let verdict: QuotaVerdict | undefined;
  let claudeLimitsStored: boolean;
  try {
    const now = new Date();
    document = buildQuota(store, options, now);
    claudeLimitsStored = store.database.get("SELECT 1 AS found FROM quotaObservations WHERE vendor = 'claude' LIMIT 1") !== undefined;
    if (gates && options.vendor) verdict = judgeQuota(store, { ...options, vendor: options.vendor }, gates, now);
  } finally { await store.close(); }
  const { receiptId } = document;
  if (noReceipt || receiptId === null) return { document: { ...document, receiptId: null }, verdict, claudeLimitsStored };
  try {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.putReceipt({ id: receiptId, inputsHash: receiptId.slice(2),
      body: JSON.stringify({ schema: 'aiplanaudit.receipt.v1', kind: 'quota', id: receiptId, options, rows: document.rows }),
      createdAt: document.generatedAt }); } finally { await writable.close(); }
  } catch (error) { warning?.(`receipt ${receiptId} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return { document, verdict, claudeLimitsStored };
}

const cell = (row: QuotaRow): string[] => row.kind === 'gap'
  ? [row.vendor, row.windowLabel ?? '-', row.scope, 'gap', '-', '-', '-']
  : [row.vendor, row.windowLabel, row.scope, String(row.usedPercent), row.resetsAt ?? 'gap', row.observedAt,
    [...(row.resetSinceObserved ? ['reset since observed'] : []), ...(row.severity && row.severity !== 'normal' ? [row.severity] : [])].join(', ')];

export function quotaRowLines(rows: QuotaRow[]): string[] {
  const lines = [['Vendor', 'Window', 'Scope', 'Used %', 'Resets at', 'Observed at', 'State'], ...rows.map(cell)];
  const widths = lines[0]?.map((_, index) => Math.max(...lines.map((row) => row[index]?.length ?? 0))) ?? [];
  return lines.map((row) => row.map((value, index) => index === 3 ? value.padStart(widths[index] ?? 0) : value.padEnd(widths[index] ?? 0)).join('  '));
}

const noClaudeLimits = 'No Claude limits are stored; run aiplanaudit quota --fetch to start Claude Code once and store them. Or run aiplanaudit statusline install to store limits through Claude Code\'s status line (unavailable on native Windows).';

export function formatQuotaTable(document: QuotaDocument, sayNoClaudeLimits = false): string {
  return [...quotaRowLines(document.rows), ...(sayNoClaudeLimits ? [noClaudeLimits] : []), coverageLine(document.coverage), receiptLine(document.receiptId)].join('\n');
}

export const formatQuotaNdjson = (document: QuotaDocument): string => document.rows.map((row) => JSON.stringify(row)).join('\n');

export function formatQuotaCsv(document: QuotaDocument): string {
  const fields = ['kind', 'vendor', 'windowLabel', 'windowMinutes', 'usedPercent', 'resetsAt', 'observedAt', 'resetSinceObserved', 'scope', 'severity', 'source'];
  const quote = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [fields.join(','), ...document.rows.map((row) => fields.map((field) => quote((row as unknown as Record<string, unknown>)[field])).join(','))].join('\r\n');
}

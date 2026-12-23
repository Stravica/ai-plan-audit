import { buildDriftFromRate, type DriftDocument } from '../drift/index.js';
import { buildQuota, type QuotaDocument } from '../quota/report.js';
import { buildRate, type RateDocument, type RateOptions, type WeeklyRate } from '../rate/index.js';
import { coverageLine, CURSOR_CACHE_WRITE_MARKER, foldHtmlReportData, reportRowHasCursorCacheWrites, unpricedLine, unpricedUsage,
  type ReportDocument, type ReportOptions, type ReportRow } from '../report.js';
import { makeReceiptFromFacts, type ReportReceiptDocument } from '../receipts/index.js';
import { ALL_MODELS_SCOPE } from '../quota/index.js';
import type { QuotaObservation, Store } from '../store/index.js';

export const reportTokens = `:root, :root[data-theme="light"] {
  --sv-canvas: #F6F8FC;
  --sv-surface: #FFFFFF;
  --sv-raised: #EEF2F8;
  --sv-ink: #111927;
  --sv-muted: #536176;
  --sv-border: #D8DFEA;
  --sv-link: #2447EB;
  --sv-hover: #1737C7;
  
  
  
  --sv-warning: #895000;
  --sv-warningbg: #FFF3DC;
  
  --sv-focus: #2447EB;
}
:root[data-theme="dark"] {
  --sv-canvas: #0B111B;
  --sv-surface: #101925;
  --sv-raised: #182334;
  --sv-ink: #EDF2FA;
  --sv-muted: #AAB7CA;
  --sv-border: #2C3A4F;
  --sv-link: #A3B5FF;
  --sv-hover: #C0CDFF;
  
  
  
  --sv-warning: #F1CA7A;
  --sv-warningbg: #322712;
  
  --sv-focus: #A3B5FF;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) {
    --sv-canvas: #0B111B;
    --sv-surface: #101925;
    --sv-raised: #182334;
    --sv-ink: #EDF2FA;
    --sv-muted: #AAB7CA;
    --sv-border: #2C3A4F;
    --sv-link: #A3B5FF;
    --sv-hover: #C0CDFF;
    
    
    
    --sv-warning: #F1CA7A;
    --sv-warningbg: #322712;
    
    --sv-focus: #A3B5FF;
  }
}

:root {
  --sv-font: Arial, Helvetica, sans-serif;
  --sv-mono: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
  --sv-space-1: .25rem; --sv-space-2: .5rem; --sv-space-3: .75rem;
  --sv-space-4: 1rem; --sv-space-6: 1.5rem; --sv-space-8: 2rem;
  --sv-space-12: 3rem; --sv-space-16: 4rem; 
   --sv-sidebar: 17rem;
  --sv-reading: 46.5rem;  --sv-column-gap: 3rem;
  --sv-body-size: 1.125rem; --sv-body-leading: 1.65;
}
`;

const reportLayout = `:root { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
@media (prefers-color-scheme: dark) { :root:not([data-theme]) { color-scheme: dark; } }
* { box-sizing: border-box; }
html { background: var(--sv-canvas); color: var(--sv-ink); font-family: var(--sv-font); font-size: 100%; }
body { margin: 0; font-size: var(--sv-body-size); line-height: var(--sv-body-leading); }
.shell { max-width: calc(var(--sv-reading) + var(--sv-sidebar) + var(--sv-column-gap)); margin: auto; padding: var(--sv-space-6) var(--sv-space-8) var(--sv-space-16); }
.masthead { display: flex; align-items: center; justify-content: space-between; gap: var(--sv-space-6); margin-bottom: var(--sv-space-6); }
.brand { padding: var(--sv-space-3); margin-left: calc(-1 * var(--sv-space-3)); }
.brand svg { display: block; width: 170px; height: auto; }
.brand-dark { display: none; }
:root[data-theme="dark"] .brand-light { display: none; }
:root[data-theme="dark"] .brand-dark { display: block; }
@media (prefers-color-scheme: dark) { :root:not([data-theme]) .brand-light { display: none; } :root:not([data-theme]) .brand-dark { display: block; } }
.document { background: var(--sv-surface); border-top: var(--sv-space-1) solid var(--sv-link); padding: var(--sv-space-8); }
h1,h2,h3,p,figure,dl,dd { margin: 0; }
h1 { font-size: calc(var(--sv-body-size) * 2); line-height: 1.2; letter-spacing: -.025em; }
h2 { font-size: calc(var(--sv-body-size) * 1.333333); line-height: 1.3; }
h3 { font-size: var(--sv-body-size); line-height: 1.4; }
p + p { margin-top: var(--sv-space-2); }
.small, figcaption, caption, .note { font-size: calc(var(--sv-body-size) * .833333); line-height: 1.5; }
.muted, .note, figcaption { color: var(--sv-muted); }
.mono, .num, time, .row-key { font-family: var(--sv-mono); font-variant-numeric: tabular-nums; }
a { color: var(--sv-link); text-underline-offset: var(--sv-space-1); }
a:hover { color: var(--sv-hover); }
a:focus-visible, [tabindex]:focus-visible { outline: 2px solid var(--sv-focus); outline-offset: var(--sv-space-1); }
.title-row { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--sv-space-6); }
.eyebrow { font-weight: 700; margin-bottom: var(--sv-space-2); }
.period { margin-top: var(--sv-space-3); }
.fixture { max-width: 19ch; text-align: right; }
.metrics { display: grid; grid-template-columns: 1.3fr 1fr; margin-top: var(--sv-space-6); border-top: 1px solid var(--sv-border); border-bottom: 1px solid var(--sv-border); }
.metric { padding: var(--sv-space-4) var(--sv-space-6); min-width: 0; }
.metric:first-child { padding-left: 0; }
.metric + .metric { border-left: 1px solid var(--sv-border); }
.metric dt { font-size: calc(var(--sv-body-size) * .833333); font-weight: 700; }
.metric dd { margin-top: var(--sv-space-2); }
.metric .value { font-size: calc(var(--sv-body-size) * 1.777778); line-height: 1.2; }
.metric .currency { font-size: calc(var(--sv-body-size) * .833333); margin-right: var(--sv-space-2); }
.metric .state { font-size: calc(var(--sv-body-size) * 1.111111); font-weight: 700; line-height: 1.4; }
.metric .note { margin-top: var(--sv-space-2); }
.evidence { padding: var(--sv-space-4) 0; }
.coverage { overflow-wrap: anywhere; }
.receipt { margin-top: var(--sv-space-2); overflow-wrap: anywhere; }
.caveat { padding: var(--sv-space-3) var(--sv-space-4); color: var(--sv-warning); background: var(--sv-warningbg); border-left: var(--sv-space-1) solid var(--sv-warning); }
.contents { display: flex; flex-wrap: wrap; gap: var(--sv-space-2) var(--sv-space-6); margin-top: var(--sv-space-6); }
.section { margin-top: var(--sv-space-12); padding-top: var(--sv-space-6); border-top: 1px solid var(--sv-border); }
.section-head { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: var(--sv-space-2) var(--sv-space-4); margin-bottom: var(--sv-space-6); }
.spread { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: var(--sv-space-8); }
.spread > * { min-width: 0; }
.subsection { margin-top: var(--sv-space-6); }
.subsection > h3 { margin-bottom: var(--sv-space-3); }
.daily-bars { list-style: none; padding: 0; margin: var(--sv-space-4) 0; display: grid; gap: var(--sv-space-3); }
.bar-row { display: grid; grid-template-columns: max-content minmax(0,1fr) max-content; align-items: center; gap: var(--sv-space-3); font-size: calc(var(--sv-body-size) * .833333); }
.bar-row .row-key, .bar-value { white-space: nowrap; }
.bar-value { text-align: right; }
.bar-space { display: block; min-width: 0; border-left: 1px solid var(--sv-muted); }
.bar { display: block; height: var(--sv-space-3); background: var(--sv-link); }
table { width: 100%; border-collapse: collapse; font-size: calc(var(--sv-body-size) * .833333); line-height: 1.5; }
caption { text-align: left; color: var(--sv-muted); padding-bottom: var(--sv-space-3); }
th, td { padding: var(--sv-space-3) var(--sv-space-2); border-bottom: 1px solid var(--sv-border); vertical-align: top; }
th { font-weight: 700; text-align: left; }
thead th { background: var(--sv-raised); color: var(--sv-muted); }
thead th.num { font-family: var(--sv-font); }
th:first-child,td:first-child { padding-left: var(--sv-space-3); }
td.num, th.num { text-align: right; }
.num { white-space: nowrap; }
.group-name { white-space: nowrap; }
.table-scroll { max-width: 100%; overflow-x: auto; }
.usage-table { min-width: 32rem; }
th.row-key { white-space: nowrap; }
.key-note { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--sv-space-2) var(--sv-space-4); margin-top: var(--sv-space-4); }
.unpriced-sample { font-family: var(--sv-mono); font-weight: 700; }
.quota-row { display: grid; grid-template-columns: 1fr 1fr 1.2fr; gap: var(--sv-space-6); padding: var(--sv-space-4) 0; border-bottom: 1px solid var(--sv-border); }
.quota-value { font-size: calc(var(--sv-body-size) * 1.555556); }
.quota-times dd { font-size: calc(var(--sv-body-size) * .833333); overflow-wrap: anywhere; }
.quota-times dt { font-size: calc(var(--sv-body-size) * .833333); color: var(--sv-muted); }
.quota-times dt:not(:first-child) { margin-top: var(--sv-space-2); }
.status { color: var(--sv-warning); }
.rate-panel { min-width: 0; break-inside: avoid; }
.rate-panel .chart { display: block; width: 100%; height: auto; margin: var(--sv-space-3) 0; }
.chart text { font-family: var(--sv-mono); font-size: calc(var(--sv-body-size) * 1.111111); fill: var(--sv-ink); }
.chart .axis-label { fill: var(--sv-muted); }
.chart .reset-label { font-family: var(--sv-font); fill: var(--sv-muted); }
.chart .tick-label { fill: var(--sv-muted); font-size: calc(var(--sv-body-size) * .833333); }
.chart .trend-line { fill: none; stroke: var(--sv-link); stroke-width: 3; }
.chart .rate-dot { fill: var(--sv-link); }
.chart .missing-dot { fill: var(--sv-surface); stroke: var(--sv-muted); stroke-width: 2; }
.chart .baseline { stroke: var(--sv-muted); stroke-width: 1; }
.chart .reset-line { stroke: var(--sv-muted); stroke-dasharray: 4 5; stroke-width: 1; }
.rate-stats { display: flex; justify-content: space-between; gap: var(--sv-space-4); margin: var(--sv-space-4) 0; }
.rate-stats dd { font-family: var(--sv-mono); font-size: calc(var(--sv-body-size) * 1.333333); }
.rate-stats dd.rate-note { font-family: var(--sv-font); font-size: var(--sv-body-size); white-space: nowrap; }
.rate-stats:has(dd.rate-note) { flex-wrap: wrap; }
.rate-stats dt { color: var(--sv-muted); font-size: calc(var(--sv-body-size) * .833333); }
.drift { margin-top: var(--sv-space-6); }
.drift-line { font-family: var(--sv-mono); overflow-wrap: anywhere; }
.footer { margin-top: var(--sv-space-12); padding-top: var(--sv-space-6); border-top: 1px solid var(--sv-border); }
@media (max-width: 700px) {
 .shell { padding: var(--sv-space-4) var(--sv-space-3) var(--sv-space-8); }
 .document { padding: var(--sv-space-4); }
 .brand svg { width: 144px; }
 .masthead { gap: var(--sv-space-3); margin-bottom: var(--sv-space-3); }
 .title-row { display: block; }
 .fixture { max-width: none; text-align: left; margin-top: var(--sv-space-3); }
 h1 { font-size: calc(var(--sv-body-size) * 1.777778); }
 .metrics { grid-template-columns: 1.15fr 1fr; }
 .metric { padding: var(--sv-space-3) var(--sv-space-2); }
 .metric .value { font-size: var(--sv-body-size); }
 .metric .currency { display: block; margin: 0 0 var(--sv-space-1); }
 .metric .state { font-size: calc(var(--sv-body-size) * .888889); }
 .metric dt, .metric .note { font-size: calc(var(--sv-body-size) / 1.2); }
 .spread { grid-template-columns: minmax(0,1fr); gap: var(--sv-space-8); }
 .bar-row { grid-template-columns: max-content minmax(0,1fr) max-content; gap: var(--sv-space-2); font-size: calc(var(--sv-body-size) / 1.2); }
 .section { margin-top: var(--sv-space-8); }
 .quota-row { grid-template-columns: 1fr 1fr; }
 .quota-times { grid-column: 1 / -1; }
 .rate-stats { flex-wrap: wrap; }
}
@media print {
 :root, :root[data-theme], :root:not([data-theme]) { color-scheme: light; --sv-canvas: #F6F8FC; --sv-surface: #FFFFFF; --sv-raised: #EEF2F8; --sv-ink: #111927; --sv-muted: #536176; --sv-border: #D8DFEA; --sv-link: #2447EB; --sv-hover: #1737C7; --sv-warning: #895000; --sv-warningbg: #FFF3DC; --sv-focus: #2447EB; }
 @page { size: A4; margin: 12mm; }
 html, body { background: var(--sv-surface); }
 .shell { max-width: none; padding: 0; }
 .document { padding: var(--sv-space-4) 0 0; }
 .masthead { margin-bottom: var(--sv-space-3); }
 .brand-light { display: block !important; }
 .brand-dark { display: none !important; }
 .contents { display: none; }
 .overview, .evidence, .caveat, .quota-row, .rate-panel, .drift, .footer { break-inside: avoid; }
 .section { margin-top: var(--sv-space-6); padding-top: var(--sv-space-4); }
 #totals, #quota, #rates { break-before: page; }
 .section-head, h2, h3, caption { break-after: avoid; }
 tr { break-inside: avoid; }
 thead { display: table-header-group; }
 .spread { grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: var(--sv-space-6); }
 .table-scroll { overflow: visible; }
 .usage-table { min-width: 0; }
 table { table-layout: fixed; }
 .money { font-size: .75em; overflow-wrap: anywhere; }
 .metrics { grid-template-columns: 1.3fr 1fr; }
 .metric .value { font-size: calc(var(--sv-body-size) * 1.333333); }
 .metric .currency { display: inline; }
 .title-row { display: flex; }
 .fixture { text-align: right; max-width: 19ch; margin-top: 0; }
 .quota-row { grid-template-columns: 1fr 1fr 1.2fr; }
 .quota-times { grid-column: auto; }
 .caveat, thead th, .bar { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
 a { color: var(--sv-ink); text-decoration: none; }
}`;

const logoLight = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 180" width="760" height="180" role="img"><title>Stravica monochrome logo for light backgrounds</title><desc></desc><g transform="translate(0 0) scale(1.0)"><g transform="translate(0 0) scale(1.0)"><path fill="#080F19" d="M86 4 L10 48 Q4 51 4 58 L4 81 Q4 87 10 84 L80 45 Q86 42 86 35 Z"/><path fill="#080F19" d="M88 108 L129 125 L47 172 Q41 176 41 170 L41 142 Q41 136 47 133 Z"/><path fill="#080F19" d="M41 84 L74 65 Q78 63 83 66 L124 88 Q130 91 130 98 L130 121 Q130 126 124 123 Z"/></g><g fill="#080F19" fill-rule="evenodd" transform="translate(178 49) scale(1.036697247706422)"><path d="M56 0H22C8 0 1 9 1 20C1 31 9 38 22 38H34C40 38 42 40 42 44C42 47 39 49 34 49H6L0 62H34C49 62 57 54 57 43C57 32 50 25 36 25H23C17 25 15 23 15 19C15 15 18 13 23 13H51Z" transform="translate(0 0)"/><path d="M0 0H56V14H35V62H21V14H0Z" transform="translate(71 0)"/><path d="M0 0H32C48 0 56 8 56 20C56 29 51 35 44 38L60 62H42L28 40H15V62H0ZM15 13V27H31C38 27 41 25 41 20C41 15 38 13 31 13Z" transform="translate(140 0)"/><path d="M0 62L28 0H41L69 62H53L34.5 20L16 62Z" transform="translate(213 0)"/><path d="M0 0H16L35 42L54 0H70L42 62H28Z" transform="translate(295 0)"/><path d="M0 0H15V62H0Z" transform="translate(378 0)"/><path d="M57 0H31C12 0 0 13 0 31C0 49 12 62 31 62H55V48H31C21 48 15 41 15 31C15 21 21 14 31 14H51Z" transform="translate(406 0)"/><path d="M0 62L28 0H41L69 62H53L34.5 20L16 62Z" transform="translate(476 0)"/></g></g></svg>`;
const logoDark = logoLight.replaceAll('#080F19', '#F2F5FA').replace('light backgrounds', 'dark backgrounds');

const escapeHtml = (value: unknown): string => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const jsonForScript = (value: unknown): string => JSON.stringify(value, null, 2).replaceAll('<', '\\u003c')
  .replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
const integer = (value: number): string => value.toLocaleString('en-US');
const moneyValue = (microUnits: number | null | undefined): string => microUnits === null || microUnits === undefined
  ? 'No data' : (microUnits / 1_000_000).toFixed(6);
const moneySpan = (microUnits: number | null | undefined): string => microUnits === null || microUnits === undefined
  ? '<span class="muted">No data</span>' : `<span class="money mono">${moneyValue(microUnits)}</span>`;
// A cost with a + leaves out usage without a price.
interface Cost { microUnits: number | null; partial: boolean }
const costOf = (row: ReportRow): Cost => row.apiEquivalent
  ? { microUnits: row.apiEquivalent.microUnits, partial: false }
  : { microUnits: row.pricedPart?.microUnits ?? null, partial: Boolean(row.pricedPart) };
const costValue = ({ microUnits, partial }: Cost): string => `${moneyValue(microUnits)}${partial ? '+' : ''}`;
const costSpan = (cost: Cost): string => cost.microUnits === null ? moneySpan(null) : `<span class="money mono">${costValue(cost)}</span>`;
const cursorBilledSpan = (row: ReportRow): string => row.cursorBilled
  ? `<span class="money mono">${escapeHtml(row.cursorBilled.amount)}</span>` : '<span class="muted">No data</span>';
const rateValue = (value: number): string => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
// A side tick's compact number: no suffix below 1,000, k from 1,000, M from 1,000,000, at most four characters.
export function compactNumber(value: number): string {
  const shortest = (amount: number, digits: number): string => String(Number(amount.toFixed(digits)));
  if (Math.abs(value) < 1_000) {
    const digits = Math.max(0, 3 - String(Math.trunc(Math.abs(value))).length);
    const shown = shortest(value, digits);
    if (Number(shown) < 1_000) return shown;
  }
  if (Math.abs(value) < 999_500) {
    const thousands = value / 1_000;
    return Math.abs(thousands) < 9.95 ? `${shortest(thousands, 1)}k` : `${shortest(thousands, 0)}k`;
  }
  const millions = value / 1_000_000;
  return Math.abs(millions) < 9.95 ? `${shortest(millions, 1)}M` : `${shortest(millions, 0)}M`;
}
// Side ticks on the shared scale: zero, half and the report maximum. The half tick is left out when it would sit
// closer than 15 units to its neighbours, and a maximum of zero draws the zero tick alone.
export function rateTickValues(reportMaximum: number): number[] {
  const scale = reportMaximum <= 24 ? 6 : 144 / reportMaximum;
  if (reportMaximum <= 0) return [0];
  return scale * reportMaximum / 2 < 15 ? [0, reportMaximum] : [0, reportMaximum / 2, reportMaximum];
}
const scrollRegion = (name: string, table: string): string =>
  `<div class="table-scroll" role="region" aria-label="${name}" tabindex="0">${table}</div>`;
const titleCase = (value: string): string => `${value[0]?.toUpperCase() ?? ''}${value.slice(1)}`;
export const HTML_SHARE_SAFE_BY_DEFAULT = true;

export function resolveFullSessionIds(choice?: boolean): boolean {
  return choice ?? !HTML_SHARE_SAFE_BY_DEFAULT;
}

const shareSafeHoldsLine = 'This file contains daily, weekly and monthly usage totals and model summaries from this store. It also includes cache and idle-gap totals, quota windows, rate and drift, coverage and a receipt id. Quota windows include percentages and reset times. They also show scope and any severity other than normal. The embedded report data contains no machine ids. Session ids, prompts, paths and project names are not included.';
const fullIdsHoldsLine = 'This file contains daily, weekly and monthly usage totals and model summaries from this store. It also includes cache and idle-gap totals, quota windows, rate and drift, coverage and a receipt id. Quota windows include percentages and reset times. They also show scope and any severity other than normal. Session ids and parent session ids appear only in embedded report data, which also includes machine ids. Prompts, paths and project names are not included.';
const noRateYetLine = 'no rate for the selected week';

function totalCost(rows: ReportRow[]): Cost {
  const costs = rows.map(costOf);
  const partial = costs.some((cost) => cost.partial || cost.microUnits === null);
  return costs.some((cost) => cost.microUnits !== null)
    ? { microUnits: costs.reduce((sum, cost) => sum + (cost.microUnits ?? 0), 0), partial } : { microUnits: null, partial: false };
}

function periodTable(title: string, label: string, document: ReportDocument): string {
  const hasCursorBilled = document.rows.some((row) => row.cursorBilled);
  if (!hasCursorBilled) {
    const rows = document.rows.length === 0 ? '<tr><td colspan="4" class="muted">No data</td></tr>' : document.rows.map((row) =>
      `<tr><th scope="row"><span class="row-key">${escapeHtml(row.key)}</span></th><td class="num mono">${integer(row.inputTokens)}</td><td class="num mono">${integer(row.outputTokens)}</td><td class="num">${costSpan(costOf(row))}</td></tr>`).join('');
    return `<div class="subsection"><h3>${title}</h3><div class="table-scroll" role="region" aria-label="${title}" tabindex="0"><table class="usage-table"><caption>${label}</caption><thead><tr><th scope="col">Period</th><th scope="col" class="num">Input</th><th scope="col" class="num">Output</th><th scope="col" class="num">API value (USD)</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }
  const rows = document.rows.map((row) =>
    `<tr><th scope="row"><span class="row-key">${escapeHtml(row.key)}</span></th><td class="num mono">${integer(row.inputTokens)}</td><td class="num mono">${integer(row.outputTokens)}</td><td class="num">${cursorBilledSpan(row)}</td><td class="num">${costSpan(costOf(row))}</td></tr>`).join('');
  return `<div class="subsection"><h3>${title}</h3><div class="table-scroll" role="region" aria-label="${title}" tabindex="0"><table class="usage-table"><caption>${label}</caption><thead><tr><th scope="col">Period</th><th scope="col" class="num">Input</th><th scope="col" class="num">Output</th><th scope="col" class="num">Cursor billed (file)</th><th scope="col" class="num">API value (USD)</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

function dailyBars(document: ReportDocument): string {
  const maximum = Math.max(0, ...document.rows.map((row) => costOf(row).microUnits ?? 0));
  const rows = document.rows.length === 0 ? '<li class="muted">No data</li>' : document.rows.map((row) => {
    const cost = costOf(row);
    const amount = cost.microUnits;
    const width = maximum > 0 && amount !== null ? amount / maximum * 100 : 0;
    return `<li class="bar-row"><span class="date-track mono"><span class="row-key">${escapeHtml(row.key)}</span></span><span class="bar-space" aria-hidden="true"><span class="bar" style="width:${width.toFixed(8)}%"></span></span><span class="bar-value mono">${costValue(cost)}</span></li>`;
  }).join('');
  return `<figure id="daily-series" aria-labelledby="daily-title" aria-describedby="daily-caption"><h3 id="daily-title">By day</h3><ol class="daily-bars">${rows}</ol><figcaption id="daily-caption">API value by recorded day. Bar lengths share a zero baseline; dates without records are omitted.</figcaption></figure>`;
}

function modelSummary(document: ReportDocument): string {
  const rows = document.rows.length === 0 ? '<tr><td colspan="3" class="muted">No data</td></tr>' : document.rows.map((row) =>
    `<tr><th scope="row" class="group-name">${escapeHtml(row.key)}</th><td class="num mono">${integer(row.inputTokens)}</td><td class="num">${costSpan(costOf(row))}</td></tr>`).join('');
  const pricedText = document.coverage.includesUnpriced ? 'A + after a cost means usage without a price is excluded. A model with no price shows no cost in its row.' : 'All recorded models are priced.';
  return `<section id="model-summary"><h3>By model</h3>${scrollRegion('By model', `<table class="model-table subsection"><caption>Input tokens and API value in USD</caption><thead><tr><th scope="col">Model</th><th scope="col" class="num">Input</th><th scope="col" class="num">API value</th></tr></thead><tbody>${rows}</tbody></table>`)}<p id="unpriced-state" class="key-note small"><span class="unpriced-sample">Unpriced -</span><span class="muted">${pricedText}</span></p>${unpricedUsage(document.rows).map((item) => `<p class="small muted">${escapeHtml(unpricedLine(item))}</p>`).join('')}</section>`;
}

function cacheSection(report: ReportDocument, models: ReportDocument): string {
  const hasRecords = report.rows.length > 0;
  const sum = (field: 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWrite5mTokens' | 'cacheWrite1hTokens' | 'reasoningTokens'): string =>
    hasRecords ? integer(report.rows.reduce((total, row) => total + row[field], 0)) : 'No data';
  const cacheWrite5m = `${sum('cacheWrite5mTokens')}${report.rows.some(reportRowHasCursorCacheWrites) ? CURSOR_CACHE_WRITE_MARKER : ''}`;
  const modelRows = models.rows.length === 0 ? '<tr><td colspan="3" class="muted">No data</td></tr>' : [
    `<tr><th scope="row">All records</th><td class="num mono">${integer(report.rows.reduce((total, row) => total + row.idleGaps, 0))}</td><td class="num">${moneySpan(report.rows.every((row) => row.missCost) ? report.rows.reduce((total, row) => total + (row.missCost?.microUnits ?? 0), 0) : null)}</td></tr>`,
    ...models.rows.map((row) => `<tr><th scope="row" class="group-name">${escapeHtml(row.key)}</th><td class="num mono">${integer(row.idleGaps)}</td><td class="num">${moneySpan(row.missCost?.microUnits)}</td></tr>`),
  ].join('');
  return `<section id="cache" class="section" aria-labelledby="cache-heading"><div class="section-head"><h2 id="cache-heading">Cache and idle gaps</h2></div><div class="spread"><div><h3>Token counts</h3>${scrollRegion('Token counts', `<table class="subsection"><caption>All records</caption><thead><tr><th scope="col">Kind</th><th scope="col" class="num">Tokens</th></tr></thead><tbody><tr><th scope="row">Input</th><td class="num mono">${sum('inputTokens')}</td></tr><tr><th scope="row">Output</th><td class="num mono">${sum('outputTokens')}</td></tr><tr><th scope="row">Cache read</th><td class="num mono">${sum('cacheReadTokens')}</td></tr><tr><th scope="row">Cache write 5m</th><td class="num mono">${cacheWrite5m}</td></tr><tr><th scope="row">Cache write 1h</th><td class="num mono">${sum('cacheWrite1hTokens')}</td></tr><tr><th scope="row">Reasoning</th><td class="num mono">${sum('reasoningTokens')}</td></tr></tbody></table>`)}</div><div><h3>Idle gaps and miss cost</h3>${scrollRegion('Idle gaps and miss cost', `<table class="subsection"><caption>Miss cost in USD</caption><thead><tr><th scope="col">Grouping</th><th scope="col" class="num">Idle gaps</th><th scope="col" class="num">Miss cost</th></tr></thead><tbody>${modelRows}</tbody></table>`)}<p class="note subsection">Idle-gap counts differ between report groupings in this source. Miss cost values input and cache-write tokens at the input rate. It is included in API value.</p></div></div></section>`;
}

function quotaSection(document: QuotaDocument): string {
  const window = (row: { vendor: string; windowLabel: string | null }): string => JSON.stringify([row.vendor, row.windowLabel]);
  const windows = new Map<string, number>();
  for (const row of document.rows) if (row.kind === 'observation') windows.set(window(row), (windows.get(window(row)) ?? 0) + 1);
  // The scope is named where a reader could take one limit for another; a report without such a row stays as it was.
  const scope = (row: QuotaObservation): string => (windows.get(window(row)) ?? 0) > 1
    || (row.source === 'claudeUsage' && row.scope !== ALL_MODELS_SCOPE) ? `<p class="small muted">${escapeHtml(row.scope)}</p>` : '';
  const severity = (row: QuotaObservation): string => typeof row.severity === 'string' && row.severity !== 'normal'
    ? `<p class="small status">${escapeHtml(row.severity)}</p>` : '';
  const rows = document.rows.map((row) => row.kind === 'gap'
    ? `<article class="quota-row"><div><h3>${escapeHtml(titleCase(row.vendor))}</h3><p class="small muted">No reported window</p></div><div><p class="quota-value muted">No data</p></div><p class="quota-times small muted">No observation has been recorded.</p></article>`
    : `<article class="quota-row"><div><h3>${escapeHtml(titleCase(row.vendor))}</h3><p class="small muted">${escapeHtml(row.windowLabel)} window</p>${scope(row)}</div><div><p class="quota-value mono">${escapeHtml(row.usedPercent)}%</p><p class="small muted">Used at observation</p><p class="small ${row.resetSinceObserved ? 'status' : 'muted'}">${row.resetSinceObserved ? 'Reset since observation' : 'No reset since observation'}</p>${severity(row)}</div><dl class="quota-times"><dt>Observed at</dt><dd class="mono">${escapeHtml(row.observedAt)}</dd><dt>Resets at</dt><dd class="mono">${row.resetsAt ? escapeHtml(row.resetsAt) : 'No data'}</dd></dl></article>`).join('');
  return `<section id="quota" class="section" aria-labelledby="quota-heading"><div class="section-head"><h2 id="quota-heading">Quota windows</h2><p class="small status">History has gaps</p></div><p class="note">Latest observations as reported. A stored observation is never presented as a live value.</p>${rows}</section>`;
}

function sameSeries(left: WeeklyRate['series'], right: WeeklyRate['series']): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type ChartPoint = { x: number; y: number };

// The Reset label's box is estimated from its anchor: 60 units wide (5 characters x 0.6 x 20), 20 above y and 5 below.
function resetLabelBox(x: number, anchor: 'start' | 'end', y: number): { left: number; right: number; top: number; bottom: number } {
  return { left: anchor === 'end' ? x - 60 : x, right: anchor === 'end' ? x : x + 60, top: y - 20, bottom: y + 5 };
}

function distanceToBox(point: ChartPoint, box: ReturnType<typeof resetLabelBox>): number {
  return Math.hypot(Math.max(box.left - point.x, 0, point.x - box.right), Math.max(box.top - point.y, 0, point.y - box.bottom));
}

function distanceToSegment(point: ChartPoint, from: ChartPoint, to: ChartPoint): number {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / length));
  return Math.hypot(point.x - from.x - t * dx, point.y - from.y - t * dy);
}

function segmentsCross(a: ChartPoint, b: ChartPoint, c: ChartPoint, d: ChartPoint): boolean {
  const side = (p: ChartPoint, q: ChartPoint, r: ChartPoint): number => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b);
}

function segmentToBox(from: ChartPoint, to: ChartPoint, box: ReturnType<typeof resetLabelBox>): number {
  const corners = [{ x: box.left, y: box.top }, { x: box.right, y: box.top }, { x: box.right, y: box.bottom }, { x: box.left, y: box.bottom }];
  if (distanceToBox(from, box) === 0 || corners.some((corner, index) => segmentsCross(from, to, corner, corners[(index + 1) % 4] as ChartPoint))) return 0;
  return Math.min(distanceToBox(from, box), distanceToBox(to, box), ...corners.map((corner) => distanceToSegment(corner, from, to)));
}

// The Reset label sits beside its guide, 6 units off it: right of it under the point, else left of it (the line from the prior week
// is omitted), else the first of those places, from the baseline up, whose box is inside the plot and clear of every line and point.
function resetLabelPlace(resetX: number, resetY: number, lines: ChartPoint[][], points: ChartPoint[]): { x: number; anchor: 'start' | 'end'; y: number } {
  const clear = (x: number, anchor: 'start' | 'end', y: number): boolean => {
    const box = resetLabelBox(x, anchor, y);
    return box.left >= 40 && box.right <= 400 && box.top >= 0 && box.bottom <= 190
      && lines.every((line) => line.slice(1).every((to, index) => segmentToBox(line[index] as ChartPoint, to, box) >= 2.5))
      && points.every((point) => distanceToBox(point, box) >= 6);
  };
  const under = Number(Math.min((resetY + 190) / 2, 185).toFixed(2));
  const places = [under, ...Array.from({ length: 34 }, (_, index) => 185 - index * 5)].flatMap((y) =>
    [{ x: resetX + 6, anchor: 'start' as const, y }, { x: resetX - 6, anchor: 'end' as const, y }]);
  return places.find((place) => clear(place.x, place.anchor, place.y))
    ?? (resetX + 66 > 400 ? { x: resetX - 6, anchor: 'end', y: under } : { x: resetX + 6, anchor: 'start', y: under });
}

function ratePanel(rows: WeeklyRate[], rate: RateDocument, reportMaximum: number): string {
  const positions = rows.map((_, index) => rows.length === 1 ? 220 : 40 + index * 360 / (rows.length - 1));
  const scale = reportMaximum <= 24 ? 6 : 144 / reportMaximum;
  const points = rows.map((row, index) => ({ row, x: positions[index] ?? 40,
    y: 190 - (row.tokensPerPercent?.total ?? 0) * scale }));
  const resetIndex = rows.findIndex((row) => row.resetPairs > 0);
  const segments: typeof points[] = [];
  if (resetIndex >= 0) {
    if (resetIndex > 0) segments.push(points.slice(0, resetIndex));
    segments.push(points.slice(resetIndex));
  } else segments.push(points);
  const lines = segments.filter((segment) => segment.length > 1).map((segment) =>
    `<polyline class="trend-line" points="${segment.map((point) => `${point.x.toFixed(0)},${point.y.toFixed(2)}`).join(' ')}"/>`).join('');
  const resetPoint = resetIndex >= 0 ? points[resetIndex] : undefined;
  const resetX = resetPoint ? Number(resetPoint.x.toFixed(0)) : 0;
  const drawn = (point: { x: number; y: number }): ChartPoint => ({ x: Number(point.x.toFixed(0)), y: Number(point.y.toFixed(2)) });
  const label = resetPoint ? resetLabelPlace(resetX, Number(resetPoint.y.toFixed(2)),
    segments.filter((segment) => segment.length > 1).map((segment) => segment.map(drawn)), points.map(drawn)) : undefined;
  const reset = resetPoint && label ? `<line class="reset-line" x1="${resetX}" x2="${resetX}" y1="${Math.min(178, resetPoint.y + 12).toFixed(2)}" y2="190"/><text class="reset-label" x="${label.x}" text-anchor="${label.anchor}" y="${label.y.toFixed(2)}">Reset</text>` : '';
  const ticks = rateTickValues(reportMaximum).map((value) => `<text class="tick-label" x="36" y="${(190 - scale * value).toFixed(2)}" text-anchor="end">${compactNumber(value)}</text>`).join('');
  const series = rows[0]?.series;
  if (!series) return '';
  const id = `${series.vendor}-${series.windowLabel}`.replace(/[^a-z0-9-]/g, '-');
  const marks = points.map(({ row, x, y }) => {
    const value = row.tokensPerPercent?.total;
    return `<g class="rate-point" aria-label="${escapeHtml(row.week)} ${value === null || value === undefined ? 'No data' : escapeHtml(value)} tokens per quota percent"><circle class="${value === null || value === undefined ? 'missing-dot' : 'rate-dot'}" cx="${x.toFixed(0)}" cy="${y.toFixed(2)}" r="5"/><text class="axis-label" x="${x.toFixed(0)}" y="222" text-anchor="middle">${escapeHtml(row.week.slice(5))}</text></g>`;
  }).join('');
  const summary = rate.summaries.find((item) => item.model === null && sameSeries(item.series, series));
  const median = summary?.median?.tokensPerPercent.total;
  const trend = summary?.trendPercent;
  const trendText = trend === null || trend === undefined ? (summary?.median && !summary.current?.tokensPerPercent ? noRateYetLine : 'not enough data') : `${trend >= 0 ? '+' : ''}${trend.toFixed(1)}%`;
  const tableRows = rows.map((row) => `<tr><th scope="row" class="row-key">${escapeHtml(row.week)}</th><td class="num mono">${row.tokensPerPercent ? rateValue(row.tokensPerPercent.total) : 'No data'}</td><td class="num">${moneySpan(row.apiEquivalentPerPercent?.microUnits)}</td></tr>`).join('');
  return `<article class="rate-panel" id="rate-${id}"><h3>${escapeHtml(titleCase(series.vendor))} ${escapeHtml(series.windowLabel)}</h3><figure aria-labelledby="rate-title-${id}" aria-describedby="rate-desc-${id}"><svg class="chart" viewBox="0 0 440 240" role="img" aria-labelledby="rate-title-${id} rate-desc-${id}"><title id="rate-title-${id}">${escapeHtml(titleCase(series.vendor))} ${escapeHtml(series.windowLabel)} tokens per quota percent</title><desc id="rate-desc-${id}">Weekly points share a zero baseline and a scale within this exported report. A reset breaks the connecting line. Exact values follow in the table.</desc><line class="baseline" x1="40" x2="400" y1="190" y2="190"/>${ticks}${reset}${lines}${marks}</svg><figcaption>Weekly rate. A break marks a reported reset.</figcaption></figure><dl class="rate-stats"><div><dt>Four-week median</dt><dd>${median === undefined ? 'No data' : escapeHtml(Number(median.toFixed(2)))}</dd></div><div><dt>Change from median</dt><dd${trend === null || trend === undefined ? ' class="rate-note"' : ''}>${trendText}</dd></div></dl>${scrollRegion(`${escapeHtml(titleCase(series.vendor))} ${escapeHtml(series.windowLabel)} Exact weekly values`, `<table><caption>Exact weekly values</caption><thead><tr><th scope="col">Week</th><th scope="col" class="num">Tokens / %</th><th scope="col" class="num">USD / %</th></tr></thead><tbody>${tableRows}</tbody></table>`)}</article>`;
}

function ratesSection(rate: RateDocument, drift: DriftDocument): string {
  const grouped = new Map<string, WeeklyRate[]>();
  for (const row of rate.weeks.filter((item) => item.model === null)) {
    const key = JSON.stringify(row.series);
    const values = grouped.get(key) ?? [];
    values.push(row); grouped.set(key, values);
  }
  const panelRows = [...grouped.values()].map((rows) => rows.slice(-5)).sort((left, right) => {
    const leftSeries = left[0]?.series; const rightSeries = right[0]?.series;
    return (leftSeries?.vendor ?? '').localeCompare(rightSeries?.vendor ?? '')
      || (leftSeries?.windowMinutes ?? 0) - (rightSeries?.windowMinutes ?? 0);
  });
  const reportMaximum = Math.max(0, ...panelRows.flatMap((rows) =>
    rows.map((row) => row.tokensPerPercent?.total ?? 0)));
  const panels = panelRows.map((rows) => ratePanel(rows, rate, reportMaximum)).filter(Boolean);
  const driftLines = drift.rows.length === 0 ? '<p class="drift-line small">No data</p>' : drift.rows.map((row) => {
    const trend = row.trendPercent === null ? 'not enough data' : `${row.trendPercent >= 0 ? '+' : ''}${row.trendPercent.toFixed(1)}%`;
    return `<p class="drift-line small">${row.flagged ? 'ALERT ' : 'Status '}${escapeHtml(row.series.vendor)} ${escapeHtml(row.series.windowLabel)}: ${trend}${row.cause === trend ? '' : ` (${escapeHtml(row.cause)})`}</p>`;
  }).join('');
  return `<section id="rates" class="section" aria-labelledby="rates-heading"><div class="section-head"><h2 id="rates-heading">Exchange rate and drift</h2><p class="small muted">Tokens per quota percent</p></div><p class="note">Current week against the preceding four-week median. API value per quota percent is shown in USD.</p><div class="spread subsection">${panels.length ? panels.join('') : '<p class="muted">No rate data.</p>'}</div><aside class="drift caveat" aria-labelledby="drift-heading"><h3 id="drift-heading">Drift alerts</h3>${driftLines}</aside></section>`;
}

export interface HtmlReportResult {
  html: string;
  document: ReportDocument;
  receipt: ReportReceiptDocument;
}

export type HtmlReportWriter = (chunk: string) => void | Promise<void>;

interface PreparedHtmlReport {
  document: ReportDocument;
  embeddedDocument: unknown;
  receipt: ReportReceiptDocument;
  models: ReportDocument;
  weeks: ReportDocument;
  months: ReportDocument;
  tree: ReportDocument;
  quota: QuotaDocument;
  rate: RateDocument;
  drift: DriftDocument;
  period: string;
  total: Cost;
  coverage: string;
  recordCount: number;
  inputTokens: number;
  sessions: number;
  emptyCaveats: string;
  holdsLine: string;
}

function prepareHtmlReport(store: Store, options: RateOptions, now: Date, fullSessionIds: boolean): PreparedHtmlReport {
  const dayOptions: ReportOptions = { by: 'day', tree: false, ...options };
  const folded = foldHtmlReportData(store, options, fullSessionIds);
  const document = folded.day;
  document.generatedAt = now.toISOString();
  const receipt = makeReceiptFromFacts(document, dayOptions, folded.receiptFacts);
  document.receiptId = receipt.id;
  const models = folded.model;
  const weeks = folded.week;
  const months = folded.month;
  const tree = folded.tree;
  if (fullSessionIds) document.sessionRows = tree.rows;
  const quota = buildQuota(store, options, now);
  const rate = buildRate(store, options, now, false);
  const drift = buildDriftFromRate(rate, options, now);
  const first = folded.first;
  const last = folded.last;
  const period = first && last ? `<span class="mono">${first}</span> to <span class="mono">${last}</span> <span class="muted">UTC</span>` : '<span class="muted">No recorded activity</span>';
  const total = totalCost(document.rows);
  const coverage = coverageLine(document.coverage, document.rows.some(reportRowHasCursorCacheWrites));
  // The default form holds no machine id anywhere: not at the top of the coverage, nor in its Cursor coverage.
  const embeddedDocument = fullSessionIds ? document : {
    ...document,
    coverage: Object.fromEntries(Object.entries(document.coverage)
      .filter(([field]) => field !== 'machineIds' && field !== 'localMachineId')
      .map(([field, value]) => field === 'cursorCoverage' && value && typeof value === 'object'
        ? [field, Object.fromEntries(Object.entries(value).filter(([inner]) => inner !== 'machineIds'))] : [field, value])),
  };
  const recordCount = folded.recordCount;
  const inputTokens = folded.inputTokens;
  const sessions = folded.sessions;
  const emptyCaveats = [recordCount === 0 ? 'Recorded activity has no data.' : '', quota.rows.some((row) => row.kind === 'gap') ? 'Quota history has gaps.' : ''].filter(Boolean).join(' ');
  const holdsLine = fullSessionIds ? fullIdsHoldsLine : shareSafeHoldsLine;
  return { document, embeddedDocument, receipt, models, weeks, months, tree, quota, rate, drift,
    period, total, coverage, recordCount, inputTokens, sessions, emptyCaveats, holdsLine };
}

function htmlBeforeData(report: PreparedHtmlReport): string {
  const { document, receipt, models, weeks, months, quota, rate, drift,
    period, total, coverage, recordCount, inputTokens, sessions, emptyCaveats, holdsLine } = report;
  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>AI Plan Audit | Usage report</title>
<style id="report-tokens">${reportTokens}</style>
<style id="report-layout">${reportLayout}</style></head><body>
<div class="shell"><header class="masthead"><div class="brand" role="img" aria-label="Stravica"><div class="brand-light" aria-hidden="true">${logoLight}</div><div class="brand-dark" aria-hidden="true">${logoDark}</div></div><p class="small muted">Local usage report</p></header>
<main class="document"><section id="overview" class="overview" aria-labelledby="report-title"><div class="title-row"><div><p class="eyebrow small muted">AI Plan Audit</p><h1 id="report-title">Usage and API value</h1><p class="period small">${period}</p></div><p class="fixture small muted">Local store<br>Snapshot ${escapeHtml(document.coverage.priceSnapshotId)}</p></div>
<dl class="metrics" aria-label="Separate measures"><div class="metric"><dt>API value</dt><dd><span class="currency mono">USD</span><span class="value">${costSpan(total)}</span></dd><dd class="note">API-equivalent cost</dd></div><div class="metric"><dt>Quota percent</dt><dd class="state"><a href="#quota">See windows</a></dd><dd class="note">Reported separately</dd></div></dl>
<div class="evidence small"><p id="coverage-top" class="coverage">${escapeHtml(coverage)}</p><p id="receipt-top" class="receipt mono">receipt ${escapeHtml(receipt.id)}</p></div><p id="file-contents" class="small muted">${escapeHtml(holdsLine)}</p><p class="caveat small">${emptyCaveats}</p><p class="small muted subsection"><span class="mono count">${integer(inputTokens)}</span> input tokens · <span class="mono count">${integer(recordCount)}</span> records · <span class="mono count">${integer(sessions)}</span> sessions</p></section>
<nav class="contents small" aria-label="Report sections"><a href="#activity">Activity</a><a href="#totals">Totals</a><a href="#cache">Cache and gaps</a><a href="#quota">Quota</a><a href="#rates">Rate and drift</a></nav>
<section id="activity" class="section" aria-labelledby="activity-heading"><div class="section-head"><h2 id="activity-heading">Recorded activity</h2><p class="small muted">API value in USD</p></div><div class="spread">${dailyBars(document)}${modelSummary(models)}</div></section>
<section id="totals" class="section" aria-labelledby="totals-heading"><div class="section-head"><h2 id="totals-heading">Totals by period</h2><p class="small muted">USD · UTC</p></div><p class="note">These tables use the same filtered records as the rest of the report. Quota percent is not reported for these rows.</p>${periodTable('By day', 'Recorded periods only.', document)}${periodTable('By week', 'Weeks begin on the date shown.', weeks)}${periodTable('By month', 'Recorded periods only.', months)}</section>
${cacheSection(document, models)}${quotaSection(quota)}${ratesSection(rate, drift)}
<footer class="footer small"><h2>Coverage and receipt</h2><p class="note subsection">Local report data. Dated price snapshot. Missing values remain No data.</p><p class="coverage subsection" id="coverage-bottom">${escapeHtml(coverage)}</p><p class="receipt mono" id="receipt-bottom">receipt ${escapeHtml(receipt.id)}</p></footer></main></div>
<script type="application/json" id="report-data">`;
}

const htmlAfterData = '</script>\n</body></html>';

async function streamPrettyJson(value: unknown, write: HtmlReportWriter, depth = 0): Promise<void> {
  if (Array.isArray(value)) {
    if (value.length === 0) { await write('[]'); return; }
    await write('[');
    for (let index = 0; index < value.length; index += 1) {
      await write(`${index === 0 ? '' : ','}\n${'  '.repeat(depth + 1)}`);
      await streamPrettyJson(value[index], write, depth + 1);
    }
    await write(`\n${'  '.repeat(depth)}]`);
    return;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    if (entries.length === 0) { await write('{}'); return; }
    await write('{');
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (!entry) continue;
      await write(`${index === 0 ? '' : ','}\n${'  '.repeat(depth + 1)}${JSON.stringify(entry[0])}: `);
      await streamPrettyJson(entry[1], write, depth + 1);
    }
    await write(`\n${'  '.repeat(depth)}}`);
    return;
  }
  await write(jsonForScript(value));
}

export async function streamHtmlReport(store: Store, options: RateOptions = {}, write: HtmlReportWriter,
  now = new Date(), fullSessionIds?: boolean): Promise<Omit<HtmlReportResult, 'html'>> {
  const prepared = prepareHtmlReport(store, options, now, resolveFullSessionIds(fullSessionIds));
  await write(htmlBeforeData(prepared));
  await streamPrettyJson(prepared.embeddedDocument, write);
  await write(htmlAfterData);
  return { document: prepared.document, receipt: prepared.receipt };
}

export function buildHtmlReport(store: Store, options: RateOptions = {}, now = new Date(),
  fullSessionIds?: boolean): HtmlReportResult {
  const prepared = prepareHtmlReport(store, options, now, resolveFullSessionIds(fullSessionIds));
  const html = `${htmlBeforeData(prepared)}${jsonForScript(prepared.embeddedDocument)}${htmlAfterData}`;
  return { html, document: prepared.document, receipt: prepared.receipt };
}

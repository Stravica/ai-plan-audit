import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const count = (markup, pattern) => [...markup.matchAll(pattern)].length;
const element = (markup, id) => new RegExp(`<([a-z]+)[^>]+id="${id}"[^>]*>([\\s\\S]*?)<\\/\\1>`).exec(markup)?.[2] ?? '';
const stripTags = (value) => value.replace(/<[^>]+>/g, '').replaceAll('&amp;', '&').trim();
const reportData = (markup) => {
  const source = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(markup)?.[1];
  if (!source) throw new Error('missing embedded report');
  return JSON.parse(source);
};
const hasUnpricedEmptyState = (markup) => {
  const overview = element(markup, 'overview');
  const models = element(markup, 'model-summary');
  return /<dt>API value<\/dt><dd><span class="currency mono">USD<\/span><span class="value"><span class="muted">No data<\/span>/.test(overview)
    && /id="unpriced-state"[\s\S]*?<span class="unpriced-sample">Unpriced -<\/span>[\s\S]*?Unpriced models are listed in the rows\./.test(models);
};

const kinds = new Map([
  [2, 'fixture'], [10, 'fixture'], [13, 'fixture'], [14, 'fixture'], [21, 'fixture'], [24, 'fixture'], [25, 'fixture'],
]);

const check = (number, test, reason) => ({ number, kind: kinds.get(number) ?? 'structural', test, reason });

export const htmlChecks = [
  check(1, (markup) => {
    const positions = ['overview', 'activity', 'totals', 'cache', 'quota', 'rates', 'tree', 'reconcile']
      .map((id) => markup.indexOf(`id="${id}"`));
    return positions.every((position) => position >= 0)
      && positions.every((position, index) => index === 0 || position > positions[index - 1])
      && markup.indexOf('class="footer') > positions.at(-1);
  }, 'Section order is independent of store values.'),
  check(2, (markup) => /<h1 id="report-title">Usage and API value<\/h1>/.test(markup)
    && /id="coverage-top"/.test(markup) && /id="receipt-top"/.test(markup)
    && /\.document\s*\{[^}]*background: var\(--sv-surface\)/.test(markup)
    && !/box-shadow|linear-gradient/.test(markup), 'The viewport claim belongs to the fixed design fixture.'),
  check(3, (markup) => count(markup, /class="metric"/g) === 3
    && ['API value', 'Quota percent', 'Subscription'].every((label) => markup.includes(`>${label}<`))
    && /See windows/.test(markup) && /aria-label="No subscription data">-</.test(markup),
  'The three measures and their empty states do not depend on totals.'),
  check(4, (markup) => {
    const model = element(markup, 'model-summary');
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(model)?.[1] ?? '';
    const rows = [...body.matchAll(/<tr><th[^>]*>([^<]+)<\/th><td[^>]*>([\d,]+)<\/td><td[^>]*>[\s\S]*?(?:money mono">([\d.]+)|No data)/g)];
    const data = reportData(markup);
    const input = rows.reduce((sum, row) => sum + Number((row[2] ?? '0').replaceAll(',', '')), 0);
    const expectedInput = data.rows.reduce((sum, row) => sum + row.inputTokens, 0);
    return /id="unpriced-state"[\s\S]*?Unpriced -/.test(markup)
      && /recorded models are priced|unpriced models are listed/i.test(model)
      && (data.rows.length === 0 || rows.length > 0) && input === expectedInput;
  }, 'Model rows are checked against this file own embedded total, not fixture model names.'),
  check(5, (markup) => stripTags(element(markup, 'coverage-top')) === stripTags(element(markup, 'coverage-bottom'))
    && stripTags(element(markup, 'receipt-top')) === stripTags(element(markup, 'receipt-bottom'))
    && /^receipt r-[0-9a-f]{24}$/.test(stripTags(element(markup, 'receipt-top')))
    && /\.coverage[^}]*overflow-wrap: anywhere/.test(markup), 'Evidence equality is store-independent.'),
  check(6, (markup) => {
    const tokens = /<style id="report-tokens">([\s\S]*?)<\/style>/.exec(markup)?.[1] ?? '';
    return ['--sv-canvas', '--sv-surface', '--sv-ink', '--sv-muted', '--sv-link', '--sv-warning', '--sv-font', '--sv-mono']
      .every((token) => tokens.includes(token));
  }, 'The exported token subset is structural; source-file byte identity remains covered by the fixture test.'),
  check(7, (markup) => /font-family: var\(--sv-font\)/.test(markup)
    && /\.mono[^}]*font-family: var\(--sv-mono\)/.test(markup)
    && /thead th\.num[^}]*font-family: var\(--sv-font\)/.test(markup) && !/@font-face/.test(markup),
  'Font stacks are fixed report structure.'),
  check(8, (markup) => count(markup, /<script\b/g) === 1
    && /<script type="application\/json" id="report-data">/.test(markup)
    && !/<(?:link|iframe)\b|\b(?:src|srcset)="|@import|url\(|fetch\s*\(/i.test(markup)
    && [...markup.matchAll(/href="([^"]+)"/g)].every((match) => /^#/.test(match[1] ?? '')),
  'Self-containment is required for every export.'),
  check(9, (markup) => {
    const report = reportData(markup);
    return report.schema === 'aiplanaudit.report.v1' && typeof report.generatedAt === 'string'
      && Array.isArray(report.rows) && report.coverage && /^r-[0-9a-f]{24}$/.test(report.receiptId ?? '')
      && report.rows.every((row) => row.apiEquivalent === null
        || (row.apiEquivalent.currency === 'USD' && Number.isInteger(row.apiEquivalent.microUnits)));
  }, 'The embedded document is validated from this file rather than against sample-data.json.'),
  check(10, (markup) => /class="brand" role="img" aria-label="Stravica"/.test(markup)
    && count(markup, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 760 180"/g) === 2
    && /\.brand svg[^}]*width: 170px/.test(markup) && /\.brand[^}]*padding: var\(--sv-space-3\)/.test(markup),
  'Exact kit logo bytes and render geometry are fixed fixture evidence.'),
  check(11, (markup) => /@media \(max-width: 700px\)/.test(markup)
    && /\.table-scroll[^}]*overflow-x: auto/.test(markup) && count(markup, /class="table-scroll"/g) === 3
    && /overflow-wrap: anywhere/.test(markup), 'Narrow overflow rules apply to every store.'),
  check(12, (markup) => /\.spread\s*\{\s*grid-template-columns: minmax\(0,1fr\)/.test(markup)
    && /\.quota-times\s*\{\s*grid-column: 1 \/ -1/.test(markup)
    && /\.metric dt, \.metric \.note[^}]*font-size: calc\(var\(--sv-body-size\) \/ 1\.2\)/.test(markup)
    && /\.chart text[^}]*1\.111111/.test(markup), 'Responsive stack and type rules are store-independent.'),
  check(13, (markup) => /@media print/.test(markup) && /@page \{ size: A4; margin: 12mm; \}/.test(markup)
    && /\.contents \{ display: none; \}/.test(markup) && /--sv-surface: #FFFFFF/.test(markup),
  'Printed page placement is verified against the fixed render fixture.'),
  check(14, (markup) => /#totals, #quota, #rates, #tree \{ break-before: page; \}/.test(markup)
    && /thead \{ display: table-header-group; \}/.test(markup)
    && /tr, \.tree-list > li \{ break-inside: avoid; \}/.test(markup),
  'Page split evidence is fixture-render specific.'),
  check(15, (markup) => {
    const money = [...markup.matchAll(/class="money mono">([^<]+)/g)].map((match) => match[1]);
    return money.every((value) => /^\d+\.\d{6}$/.test(value ?? ''))
      && (money.length > 0 || hasUnpricedEmptyState(markup))
      && /API value in USD|API value \(USD\)|USD \/ %/.test(markup) && /td\.num[^}]*text-align: right/.test(markup);
  }, 'Money format is validated from every visible amount in the file.'),
  check(16, (markup) => {
    const report = reportData(markup);
    const daily = element(markup, 'daily-series');
    const bars = [...daily.matchAll(/class="bar-row"[\s\S]*?class="row-key">([^<]+)[\s\S]*?width:([\d.]+)%[\s\S]*?class="bar-value mono">([^<]+)/g)];
    const maximum = Math.max(0, ...report.rows.map((row) => row.apiEquivalent?.microUnits ?? 0));
    return bars.length === report.rows.length && bars.every((bar, index) => {
      const row = report.rows[index];
      const amount = row?.apiEquivalent?.microUnits;
      const expectedWidth = maximum > 0 && amount != null ? amount / maximum * 100 : 0;
      return bar[1] === row?.key && Number(bar[2]).toFixed(8) === expectedWidth.toFixed(8)
        && bar[3] === (amount == null ? 'No data' : (amount / 1_000_000).toFixed(6));
    });
  }, 'Bars are derived from this file own embedded daily rows, not fixture dates or amounts.'),
  check(17, (markup) => /\.bar-row[^}]*grid-template-columns: max-content minmax\(0,1fr\) max-content/.test(markup)
    && /\.bar-row[^}]*align-items: center/.test(markup)
    && /\.bar-row \.row-key, \.bar-value[^}]*white-space: nowrap/.test(markup),
  'Daily alignment CSS is structural.'),
  check(18, (markup) => {
    const charts = [...markup.matchAll(/<svg class="chart"([\s\S]*?)<\/svg>/g)].map((match) => match[1] ?? '');
    const chartPoints = charts.map((chart) =>
      [...chart.matchAll(/aria-label="([^"]+) ([\d.]+) tokens per quota percent"[\s\S]*?cx="(\d+)" cy="([\d.-]+)"/g)]);
    const reportMaximum = Math.max(0, ...chartPoints.flatMap((points) => points.map((point) => Number(point[2]))));
    const scale = reportMaximum <= 24 ? 6 : 144 / reportMaximum;
    return charts.every((chart, chartIndex) => {
      const points = chartPoints[chartIndex] ?? [];
      const expectedX = points.map((_, index) => points.length === 1 ? 220
        : Number((40 + index * 360 / (points.length - 1)).toFixed(0)));
      return points.every((point, index) => Number(point[3]) === expectedX[index]
        && Number(point[4]) >= 46 && Number(point[4]) <= 190
        && Number(point[4]).toFixed(2) === (190 - scale * Number(point[2])).toFixed(2))
        && /text-anchor="middle"/.test(chart);
    }) && (charts.length === 0 || /Exact weekly values/.test(markup));
  }, 'Chart points are checked against their own count and named values using one shared in-plot scale.'),
  check(19, (markup) => {
    const charts = [...markup.matchAll(/<svg class="chart"([\s\S]*?)<\/svg>/g)].map((match) => match[1] ?? '');
    return charts.length === 0 || (charts.every((chart) => {
      const reset = /class="reset-line" x1="(\d+)"/.exec(chart);
      if (!reset) return true;
      const resetX = Number(reset[1]);
      const pointXs = [...chart.matchAll(/class="rate-point"[\s\S]*?<circle[^>]+cx="(\d+)"/g)]
        .map((point) => Number(point[1]));
      const resetIndex = pointXs.indexOf(resetX);
      if (resetIndex < 0 || !new RegExp(`class="reset-label" x="${resetX}"[^>]*>Reset<\\/text>`).test(chart)) return false;
      if (resetIndex === 0) return true;
      const previousX = pointXs[resetIndex - 1];
      return [...chart.matchAll(/<polyline[^>]+points="([^"]+)"/g)].every((line) => {
        const lineXs = (line[1] ?? '').split(' ').map((point) => Number(point.split(',')[0]));
        return !lineXs.some((point, index) => point === resetX && lineXs[index - 1] === previousX);
      });
    })
      && /Four-week median/.test(markup) && /[+-]\d+\.\d%|not enough data/.test(markup));
  }, 'Reset breaks and trend formatting are checked from each generated plot without fixture weeks.'),
  check(20, (markup) => !/<svg class="chart"/.test(markup) || (/<svg class="chart"[^>]+role="img" aria-labelledby="[^"]+"/.test(markup)
    && /<title id="rate-title-/.test(markup) && /<desc id="rate-desc-/.test(markup)
    && /<figcaption>Weekly rate/.test(markup) && /<figcaption id="daily-caption">/.test(markup)),
  'Accessible chart alternatives are structural.'),
  check(21, (markup) => ['#111927', '#FFFFFF', '#536176', '#EEF2F8', '#2447EB', '#895000', '#FFF3DC', '#EDF2FA', '#101925']
    .every((value) => markup.includes(value)), 'Exact canonical contrast pairs belong to the design fixture.'),
  check(22, (markup) => {
    const quota = element(markup, 'quota');
    const observations = [...quota.matchAll(/class="quota-row"[\s\S]*?window<\/p>[\s\S]*?class="quota-value mono">[^<]+%[\s\S]*?Used at observation[\s\S]*?Observed at[\s\S]*?Resets at/g)];
    const gaps = count(quota, /No reported window/g);
    return /History has gaps/.test(quota) && observations.length + gaps > 0
      && !/Current percent|Live percentage/i.test(quota);
  }, 'Quota rows are checked for complete stored observations and gaps without fixture timestamps.'),
  check(23, (markup) => {
    const cache = element(markup, 'cache');
    return ['Cache read', 'Cache write 5m', 'Cache write 1h', 'Idle gaps', 'Miss cost']
      .every((label) => cache.includes(label)) && !/unit price/i.test(cache);
  }, 'Cache bucket separation is structural.'),
  check(24, (markup) => /\.caveat[^}]*var\(--sv-warning\)/.test(markup)
    && !/<aside class="drift caveat"[\s\S]*?(?:brand|cobalt|chat share caused)[\s\S]*?<\/aside>/i.test(markup),
  'Exact alert strings and named causes are fixed by the fixture evidence.'),
  check(25, (markup) => {
    const tree = element(markup, 'tree');
    return /Claude|Codex/.test(tree) && /\d{4}-W\d{2}/.test(tree) && /Parent not in report/.test(tree)
      && /Child session/.test(tree);
  }, 'The supplied child and missing parent relationship is a fixture literal.'),
  check(26, (markup) => {
    const reconcile = element(markup, 'reconcile');
    return ['Subagents', 'Rewritten transcripts', 'Price table', 'Forks and resumes', 'Unknown']
      .every((label) => reconcile.includes(label)) && count(reconcile, />No data</g) === 6
      && !/>0(?:\.0+)?</.test(reconcile);
  }, 'Reconcile empty states apply to every current HTML report.'),
  check(27, (markup) => {
    const visible = stripTags(markup.replace(/<script[\s\S]*?<\/script>/, ''));
    return !/[\u2013\u2014]|&(?:ndash|mdash);/.test(visible) && /lang="en-GB"/.test(markup);
  }, 'Visible prose rules apply to any exported file.'),
  check(28, (markup) => {
    const report = reportData(markup);
    const daily = element(markup, 'daily-series');
    return report.rows.every((row) => daily.includes(String(row.key))
      && (row.apiEquivalent === null || daily.includes((row.apiEquivalent.microUnits / 1_000_000).toFixed(6))));
  }, 'Visible daily values trace to this file own embedded rows.'),
  check(29, (markup) => count(markup, /<h1\b/g) === 1 && count(markup, /<h2\b/g) >= 8
    && count(markup, /<caption>/g) >= 6 && count(markup, /scope="col"/g) >= 6
    && count(markup, /scope="row"/g) >= 6
    && count(markup, /class="table-scroll"[^>]+role="region"[^>]+tabindex="0"/g) === 3,
  'Document structure is independent of store values.'),
  check(30, (markup) => (/class="money mono"/.test(element(markup, 'overview')) || hasUnpricedEmptyState(markup))
    && /class="mono count"/.test(element(markup, 'overview'))
    && /font-variant-numeric: tabular-nums/.test(markup), 'Exact fixture figure nodes remain covered by the fixture suite.'),
];

export function runHtmlChecks(markup) {
  return htmlChecks.map((definition) => {
    try { return { ...definition, pass: definition.test(markup) === true }; }
    catch { return { ...definition, pass: false }; }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file || process.argv.length !== 3) {
    process.stderr.write('usage: node scripts/html-checks.mjs <report.html>\n');
    process.exitCode = 1;
  } else {
    const markup = await readFile(file, 'utf8');
    const results = runHtmlChecks(markup);
    for (const result of results) process.stdout.write(`check ${String(result.number).padStart(2, '0')} ${result.pass ? 'pass' : 'fail'} ${result.kind}\n`);
    process.exitCode = results.some((result) => result.kind === 'structural' && !result.pass) ? 2 : 0;
  }
}

import { once } from 'node:events';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

async function main() {
const [storeArgument, outputArgument, generatedAtArgument, moduleRootArgument, mode = 'cli', since, until] = process.argv.slice(2);
if (!storeArgument || !outputArgument || !generatedAtArgument || !moduleRootArgument) {
  throw new Error('usage: node scripts/measure-export-memory.mjs <store-folder> <output-file> <generated-at> <module-root> [cli|stream|buffered|refusal|show|report-json|report-table|scan] [since|vendor] [until]');
}
const generatedAt = new Date(generatedAtArgument);
if (Number.isNaN(generatedAt.getTime()) || !['cli', 'stream', 'buffered', 'refusal', 'show', 'report-json', 'report-table', 'scan'].includes(mode)) throw new Error('invalid measurement argument');

if (mode === 'scan') {
  const started = process.hrtime.bigint();
  let stdout = '';
  let stderr = '';
  const cliPath = path.resolve(moduleRootArgument, 'packages', 'cli', 'dist', 'main.js');
  const { runCli } = await import(pathToFileURL(cliPath).href);
  const originalWrite = process.stdout.write;
  const originalErrorWrite = process.stderr.write;
  process.stdout.write = ((chunk) => { stdout += String(chunk); return true; });
  process.stderr.write = ((chunk) => { stderr += String(chunk); return true; });
  let exitCode;
  try {
    // In scan mode the argument after the mode names one vendor; without it the whole scan runs.
    exitCode = await runCli(['scan', '--json', ...(since ? ['--vendor', since] : []), '--store', path.resolve(storeArgument)]);
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrorWrite;
  }
  if (exitCode !== 0) throw new Error(`CLI scan exited ${exitCode}: ${stderr}`);
  const document = JSON.parse(stdout);
  const recordsAdded = document.vendors.reduce((sum, vendor) => sum + vendor.recordsAdded, 0);
  const enginePath = path.resolve(moduleRootArgument, 'packages', 'engine', 'dist', 'index.js');
  const engine = await import(pathToFileURL(enginePath).href);
  const store = await engine.openStore({ storeOverride: path.resolve(storeArgument), readonly: true });
  const driver = store.database.driver;
  await store.close();
  process.stdout.write(`${JSON.stringify({
    mode, exitCode, recordsAdded, driver,
    peakMiB: process.resourceUsage().maxRSS / 1024,
    wallSeconds: Number(process.hrtime.bigint() - started) / 1_000_000_000,
  })}\n`);
  return;
}

if (mode === 'report-json' || mode === 'report-table') {
  const started = process.hrtime.bigint();
  let stdout = '';
  let receiptId;
  let exitCode = 0;
  const cliPath = path.resolve(moduleRootArgument, 'packages', 'cli', 'dist', 'main.js');
  const { runCli } = await import(pathToFileURL(cliPath).href);
  const originalWrite = process.stdout.write;
  const originalErrorWrite = process.stderr.write;
  let stderr = '';
  process.stdout.write = ((chunk) => { stdout += String(chunk); return true; });
  process.stderr.write = ((chunk) => { stderr += String(chunk); return true; });
  try {
    exitCode = await runCli(['report', '--by', 'day', ...(mode === 'report-json' ? ['--json'] : []),
      '--no-scan', '--store', path.resolve(storeArgument)]);
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrorWrite;
  }
  if (exitCode !== 0) throw new Error(`CLI report exited ${exitCode}: ${stderr}`);
  if (mode === 'report-json') {
    const document = JSON.parse(stdout);
    document.generatedAt = generatedAt.toISOString();
    stdout = `${JSON.stringify(document)}\n`;
    receiptId = document.receiptId;
  } else receiptId = /(?:^|\n)receipt (r-[0-9a-f]+)(?:\n|$)/.exec(stdout)?.[1];
  process.stdout.write(`${JSON.stringify({
    mode, exitCode, receiptId, bytes: Buffer.byteLength(stdout),
    outputSha256: createHash('sha256').update(stdout).digest('hex'),
    peakMiB: process.resourceUsage().maxRSS / 1024,
    wallSeconds: Number(process.hrtime.bigint() - started) / 1_000_000_000,
  })}\n`);
  return;
}

if (mode === 'show') {
  const started = process.hrtime.bigint();
  const cliPath = path.resolve(moduleRootArgument, 'packages', 'cli', 'bin', 'aiplanaudit.js');
  let stdout = '';
  let stderr = '';
  const originalArguments = process.argv;
  const originalWrite = process.stdout.write;
  const originalErrorWrite = process.stderr.write;
  process.argv = [process.execPath, cliPath, 'telemetry', 'show', '--json', '--store', path.resolve(storeArgument)];
  process.stdout.write = ((chunk) => { stdout += String(chunk); return true; });
  process.stderr.write = ((chunk) => { stderr += String(chunk); return true; });
  try {
    await import(pathToFileURL(cliPath).href);
  } finally {
    process.argv = originalArguments;
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrorWrite;
  }
  const exitCode = Number(process.exitCode ?? 0);
  if (exitCode !== 0) throw new Error(`CLI telemetry show exited ${exitCode}: ${stderr}`);
  const payload = JSON.parse(stdout);
  process.stdout.write(`${JSON.stringify({
    mode: 'show', exitCode, schema: payload.schema,
    peakMiB: process.resourceUsage().maxRSS / 1024,
    wallSeconds: Number(process.hrtime.bigint() - started) / 1_000_000_000,
  })}\n`);
  return;
}

const enginePath = path.resolve(moduleRootArgument, 'packages', 'engine', 'dist', 'index.js');
const engine = await import(pathToFileURL(enginePath).href);
const storeFolder = path.resolve(storeArgument);
const receiptCount = async () => {
  const store = await engine.openStore({ storeOverride: storeFolder, readonly: true, forceWasm: false });
  try { return Number(store.database.get('SELECT COUNT(*) AS count FROM receipts')?.count ?? 0); }
  finally { await store.close(); }
};
const receiptsBefore = mode === 'refusal' ? await receiptCount() : undefined;
let result;
let driver;
let records;
let sessions;
let storeInputTokens;
let usedMode;
const output = createWriteStream(path.resolve(outputArgument), { encoding: 'utf8' });
const write = async (chunk) => { if (!output.write(chunk)) await once(output, 'drain'); };
if (mode === 'cli' || mode === 'refusal') {
  const cliPath = path.resolve(moduleRootArgument, 'packages', 'cli', 'dist', 'main.js');
  const { runCli } = await import(pathToFileURL(cliPath).href);
  const originalWrite = process.stdout.write;
  const originalErrorWrite = process.stderr.write;
  let stderr = '';
  process.stdout.write = ((chunk, encoding, callback) => {
    output.write(chunk, encoding);
    if (typeof callback === 'function') process.nextTick(callback);
    return true;
  });
  if (mode === 'refusal') {
    process.stderr.write = ((chunk, encoding, callback) => {
      stderr += String(chunk);
      if (typeof callback === 'function') process.nextTick(callback);
      return true;
    });
  }
  let code;
  try {
    code = await runCli(['export', '--format', 'html', '--no-scan', '--store', storeFolder,
      ...(since ? ['--since', since] : []), ...(until ? ['--until', until] : [])]);
    if (mode === 'cli' && code !== 0) throw new Error(`CLI export exited ${code}`);
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrorWrite;
    output.end();
    await once(output, 'finish');
  }
  if (mode === 'refusal') {
    const receiptsAfter = await receiptCount();
    const bytes = (await stat(path.resolve(outputArgument))).size;
    process.stdout.write(`${JSON.stringify({
      driver: 'sql.js', mode: 'refusal', exitCode: code, bytes, stderr, receiptsBefore, receiptsAfter,
      peakMiB: process.resourceUsage().maxRSS / 1024,
    })}\n`);
    return;
  }
  usedMode = 'cli';
} else {
  const store = await engine.openStore({ storeOverride: storeFolder, readonly: true });
  try {
    if (mode === 'stream' && typeof engine.streamHtmlReport === 'function') {
      usedMode = 'stream';
      result = await engine.streamHtmlReport(store, {}, write, generatedAt);
    } else {
      usedMode = 'buffered';
      result = engine.buildHtmlReport(store, {}, generatedAt);
      await write(result.html);
    }
  } finally {
    output.end();
    await once(output, 'finish');
    await store.close();
  }
  await engine.storeReceipt(storeFolder, result.receipt);
}
const store = await engine.openStore({ storeOverride: storeFolder, readonly: true });
try {
  driver = store.database.driver;
  const clauses = [];
  const params = [];
  if (since) { clauses.push('localDay >= ?'); params.push(since); }
  if (until) { clauses.push('localDay <= ?'); params.push(until); }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  records = Number(store.database.get(`SELECT COUNT(*) AS count FROM records${where}`, params)?.count ?? 0);
  sessions = Number(store.database.get(`SELECT COUNT(DISTINCT vendor || ':' || sessionId) AS count FROM records${where}`, params)?.count ?? 0);
  storeInputTokens = Number(store.database.get(`SELECT COALESCE(SUM(inputTokens), 0) AS count FROM records${where}`, params)?.count ?? 0);
} finally {
  await store.close();
}
const html = await readFile(path.resolve(outputArgument), 'utf8');
const embeddedSource = /id="report-data">([\s\S]*?)<\/script>/.exec(html)?.[1];
if (!embeddedSource) throw new Error('HTML export has no embedded report');
const embedded = JSON.parse(embeddedSource);
const embeddedInputTokens = embedded.rows.reduce((sum, row) => sum + row.inputTokens, 0);
const bytes = (await stat(path.resolve(outputArgument))).size;
process.stdout.write(`${JSON.stringify({
  records, sessions, driver, mode: usedMode, bytes,
  peakMiB: process.resourceUsage().maxRSS / 1024,
  totalsEqual: embeddedInputTokens === storeInputTokens,
})}\n`);
}

await main();

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { withSettingsEnvironment } from '../../../engine/src/test-helpers.js';
import { runCli } from '../main.js';
import { buildPricesDocument } from '../../../engine/src/prices/index.js';
import { formatPricesTable } from './prices.js';

test('unreachable price sources write one stderr line in table and JSON formats', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const server = createServer((_request, response) => { response.statusCode = 503; response.end(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const previousEnv = process.env;
    const originalOut = process.stdout.write.bind(process.stdout);
    const originalErr = process.stderr.write.bind(process.stderr);
    try {
      process.env = { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config,
        CODEX_HOME: `${root}/codex`, AIPLANAUDIT_HOME: `${root}/store`,
        AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: `http://127.0.0.1:${address.port}` };
      for (const format of [[], ['--json']] as const) {
        let stdout = ''; let stderr = '';
        process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
        process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
        const code = await runCli(['prices', '--check', '--no-scan', ...format]);
        assert.equal(code, 3);
        assert.match(stderr, /LiteLLM: unreachable/);
        assert.match(stderr, /models\.dev: unreachable/);
        // Literal: main.ts writes this warning inline and exports no constant for it.
        assert.doesNotMatch(stderr, /Update check failed/);
        if (format.length) assert.doesNotThrow(() => JSON.parse(stdout));
      }
    } finally {
      process.env = previousEnv;
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('recognised price shapes with no shipped model are operational failures', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(request.url === '/litellm' ? JSON.stringify({ invented: { input_cost_per_token: 1 } })
      : JSON.stringify({ invented: { models: { invented: { cost: { input: 1 } } } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const previousEnv = process.env;
  try {
    process.env = { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config,
      CODEX_HOME: `${root}/codex`, AIPLANAUDIT_HOME: `${root}/store`,
      AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: `http://127.0.0.1:${address.port}` };
    const originalOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try { assert.equal(await runCli(['prices', '--check', '--no-scan']), 2); }
    finally { process.stdout.write = originalOut; }
  } finally {
    process.env = previousEnv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  });
});

test('price table distinguishes context conditions for the same model and tier', () => {
  const table = formatPricesTable(buildPricesDocument([]));
  const rows = table.split('\n').filter((line) => line.includes('claude-haiku-5-5') && line.includes('standard'));
  assert.equal(rows.length, 2);
  assert.ok(rows.some((line) => line.includes('promptTokensAtMost=100000')));
  assert.ok(rows.some((line) => line.includes('promptTokensOver=100000')));
});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { ManualClock } from '../clock.js';
import {
  checkPriceSnapshot, PRICE_CHECK_MAX_BYTES, PRICE_CHECK_TIMEOUT_MS, priceCheckExit, priceCheckUrls,
} from './check.js';

const MEASURED_PRICE_CHECK_MAX_BYTES = 16 * 1024 * 1024;
const MEASURED_PRICE_CHECK_TIMEOUT_MS = 25_000;

function sizedSyntheticJson(prefix: string, bytes: number): string {
  const suffix = '"}';
  const paddingLength = bytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  assert.ok(paddingLength >= 0);
  return `${prefix}${'x'.repeat(paddingLength)}${suffix}`;
}

async function withLoopbackPriceCheckServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: () => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const previousBaseUrl = process.env.AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL;
  process.env.AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL = `http://127.0.0.1:${address.port}`;
  try { await run(); }
  finally {
    if (previousBaseUrl === undefined) delete process.env.AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL;
    else process.env.AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL = previousBaseUrl;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('external prices without a context condition do not compare conditional shipped rows', async () => {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/litellm') response.end(JSON.stringify({ 'claude-haiku-5-5': {
      input_cost_per_token: 9, output_cost_per_token: 9,
    } }));
    else response.end(JSON.stringify({ invented: { models: { invented: { cost: { input: 1 } } } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const result = await checkPriceSnapshot({ litellm: `${base}/litellm`, modelsDev: `${base}/models-dev` });
    assert.equal(result.differences.some((row) => row.model === 'claude-haiku-5-5'), false);
    assert.equal(result.sources.find((source) => source.name === 'LiteLLM')?.rowsCompared, 0);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('price check accepts a synthetic body just under the measured limit and refuses one just over it', async () => {
  assert.equal(PRICE_CHECK_MAX_BYTES, MEASURED_PRICE_CHECK_MAX_BYTES);
  const accepted = sizedSyntheticJson(
    '{"_fixture":{"synthetic":true},"claude-sonnet-4-5":{"input_cost_per_token":0.000003},"padding":"',
    MEASURED_PRICE_CHECK_MAX_BYTES - 1,
  );
  const refused = sizedSyntheticJson(
    '{"_fixture":{"synthetic":true},"padding":"',
    MEASURED_PRICE_CHECK_MAX_BYTES + 1,
  );
  await withLoopbackPriceCheckServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(request.url === '/litellm' ? accepted : refused);
  }, async () => {
    const result = await checkPriceSnapshot();
    assert.equal(result.sources.find((source) => source.name === 'LiteLLM')?.status, 'ok');
    assert.equal(result.sources.find((source) => source.name === 'models.dev')?.status, 'unreachable');
    assert.equal(priceCheckExit(result), 3);
  });
});

test('price check accepts a synthetic response just inside the measured deadline and refuses one past it', async () => {
  assert.equal(PRICE_CHECK_TIMEOUT_MS, MEASURED_PRICE_CHECK_TIMEOUT_MS);
  const wallStarted = process.hrtime.bigint();
  const acceptedClock = new ManualClock();
  const acceptedResponses: Array<{ request: IncomingMessage; response: ServerResponse }> = [];
  let acceptedStarted!: () => void;
  const acceptedRequestsStarted = new Promise<void>((resolve) => { acceptedStarted = resolve; });
  await withLoopbackPriceCheckServer((request, response) => {
    acceptedResponses.push({ request, response });
    if (acceptedResponses.length === 2) acceptedStarted();
  }, async () => {
    const resultPromise = checkPriceSnapshot(undefined, acceptedClock);
    await acceptedRequestsStarted;
    acceptedClock.advanceBy(MEASURED_PRICE_CHECK_TIMEOUT_MS - 1_000);
    for (const { request, response } of acceptedResponses) {
      response.setHeader('content-type', 'application/json');
      response.end(request.url === '/litellm'
        ? '{"_fixture":{"synthetic":true},"claude-sonnet-4-5":{"input_cost_per_token":0.000003}}'
        : '{"_fixture":{"synthetic":true},"anthropic":{"models":{"claude-sonnet-4-5":{"cost":{"input":3}}}}}');
    }
    const result = await resultPromise;
    assert.equal(result.sources.every((source) => source.status === 'ok'), true);
    assert.equal(priceCheckExit(result), 0);
  });

  const refusedClock = new ManualClock();
  let refusedCount = 0;
  let refusedStarted!: () => void;
  const refusedRequestsStarted = new Promise<void>((resolve) => { refusedStarted = resolve; });
  await withLoopbackPriceCheckServer((_request, _response) => {
    refusedCount += 1;
    if (refusedCount === 2) refusedStarted();
  }, async () => {
    const resultPromise = checkPriceSnapshot(undefined, refusedClock);
    await refusedRequestsStarted;
    refusedClock.advanceBy(MEASURED_PRICE_CHECK_TIMEOUT_MS + 1_000);
    const result = await resultPromise;
    assert.equal(result.sources.every((source) => source.status === 'unreachable'), true);
    assert.equal(priceCheckExit(result), 3);
  });
  const wallMilliseconds = Number(process.hrtime.bigint() - wallStarted) / 1_000_000;
  assert.ok(wallMilliseconds < 1_000, `deadline path took ${wallMilliseconds.toFixed(1)} ms`);
});

test('price check refuses redirects without requesting the redirect target', async () => {
  let targetRequests = 0;
  const targetServer = createServer((_request, response) => {
    targetRequests += 1;
    response.setHeader('content-type', 'application/json');
    response.end('{}');
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  try {
    const targetAddress = targetServer.address();
    assert.ok(targetAddress && typeof targetAddress !== 'string');
    const redirectServer = createServer((request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${targetAddress.port}${request.url ?? '/'}` });
      response.end();
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
    try {
      const redirectAddress = redirectServer.address();
      assert.ok(redirectAddress && typeof redirectAddress !== 'string');
      const base = `http://127.0.0.1:${redirectAddress.port}`;
      const result = await checkPriceSnapshot({ litellm: `${base}/litellm`, modelsDev: `${base}/models-dev` });
      assert.equal(targetRequests, 0);
      assert.equal(result.sources.every((source) => source.status === 'unreachable'), true);
    } finally { await new Promise<void>((resolve) => redirectServer.close(() => resolve())); }
  } finally { await new Promise<void>((resolve) => targetServer.close(() => resolve())); }
});

test('the test price source override accepts loopback only', () => {
  const remote = priceCheckUrls({ AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: 'https://example.invalid' });
  assert.notEqual(remote.litellm, 'https://example.invalid/litellm');
  assert.deepEqual(priceCheckUrls({ AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: 'http://127.0.0.1:3210' }), {
    litellm: 'http://127.0.0.1:3210/litellm', modelsDev: 'http://127.0.0.1:3210/models-dev',
  });
  assert.deepEqual(priceCheckUrls({ AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: 'http://[::1]:3210' }), {
    litellm: 'http://[::1]:3210/litellm', modelsDev: 'http://[::1]:3210/models-dev',
  });
});

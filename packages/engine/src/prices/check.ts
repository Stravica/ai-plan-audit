import { priceSnapshot, type PriceCheckDocument, type PriceCheckSource, type PriceDifference, type PriceRow } from './index.js';
import { systemClock, type Clock } from '../clock.js';

export const PRICE_CHECK_URLS = {
  litellm: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
  modelsDev: 'https://models.dev/api.json',
} as const;

export interface PriceCheckUrls { litellm: string; modelsDev: string }

// Measured 2026-11-15: 25,000 ms is over 3x the 7,033 ms slowest fetch.
export const PRICE_CHECK_TIMEOUT_MS = 25_000;
// Measured 2026-11-15: 16 MiB is over 2x the 6,655,179 byte largest body.
export const PRICE_CHECK_MAX_BYTES = 16 * 1024 * 1024;

type ComparableField = 'input' | 'output' | 'cacheRead' | 'cacheWrite5m';
type ExternalPrice = Partial<Record<ComparableField, number>>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const numeric = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const scaled = (value: unknown, multiplier: number): number | undefined => {
  const found = numeric(value);
  return found === undefined ? undefined : Math.round(found * multiplier);
};

function externalPrice(values: Array<[ComparableField, number | undefined]>): ExternalPrice {
  const result: ExternalPrice = {};
  for (const [field, value] of values) if (value !== undefined) result[field] = value;
  return result;
}

function liteLlmPrices(value: unknown): Map<string, ExternalPrice> | undefined {
  if (!isObject(value)) return undefined;
  const result = new Map<string, ExternalPrice>();
  for (const [key, entry] of Object.entries(value)) {
    if (!isObject(entry)) continue;
    const price = externalPrice([
      ['input', scaled(entry.input_cost_per_token, 1_000_000_000_000)],
      ['output', scaled(entry.output_cost_per_token, 1_000_000_000_000)],
      ['cacheRead', scaled(entry.cache_read_input_token_cost, 1_000_000_000_000)],
      ['cacheWrite5m', scaled(entry.cache_creation_input_token_cost, 1_000_000_000_000)],
    ]);
    if (Object.values(price).some((item) => item !== undefined)) result.set(key.split('/').at(-1) ?? key, price);
  }
  return result.size > 0 ? result : undefined;
}

function modelsDevPrices(value: unknown): Map<string, ExternalPrice> | undefined {
  if (!isObject(value)) return undefined;
  const result = new Map<string, ExternalPrice>();
  for (const provider of Object.values(value)) {
    if (!isObject(provider) || !isObject(provider.models)) continue;
    for (const [model, entry] of Object.entries(provider.models)) {
      if (!isObject(entry) || !isObject(entry.cost)) continue;
      const price = externalPrice([
        ['input', scaled(entry.cost.input, 1_000_000)],
        ['output', scaled(entry.cost.output, 1_000_000)],
        ['cacheRead', scaled(entry.cost.cache_read, 1_000_000)],
        ['cacheWrite5m', scaled(entry.cost.cache_write, 1_000_000)],
      ]);
      if (Object.values(price).some((item) => item !== undefined)) result.set(model, price);
    }
  }
  return result.size > 0 ? result : undefined;
}

async function fetchJson(url: string, clock: Clock): Promise<{ reachable: true; value: unknown } | { reachable: false; detail: string }> {
  const controller = new AbortController();
  const timeout = clock.setTimeout(() => controller.abort(), PRICE_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: controller.signal });
    if (!response.ok) return { reachable: false, detail: `HTTP ${response.status}` };
    if (!response.body) return { reachable: false, detail: 'response has no body' };
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
      size += bytes.byteLength;
      if (size > PRICE_CHECK_MAX_BYTES) {
        controller.abort();
        return { reachable: false, detail: `response exceeds ${PRICE_CHECK_MAX_BYTES} bytes` };
      }
      chunks.push(bytes);
    }
    const body = new TextDecoder().decode(Buffer.concat(chunks));
    try { return { reachable: true, value: JSON.parse(body) as unknown }; }
    catch { return { reachable: true, value: undefined }; }
  } catch (error) {
    const detail = controller.signal.aborted ? `request exceeded ${PRICE_CHECK_TIMEOUT_MS} ms`
      : error instanceof Error ? error.message : 'request failed';
    return { reachable: false, detail };
  } finally { timeout.cancel(); }
}

async function compareSource(
  name: PriceCheckSource['name'],
  url: string,
  parse: (value: unknown) => Map<string, ExternalPrice> | undefined,
  clock: Clock,
): Promise<{ source: PriceCheckSource; differences: PriceDifference[] }> {
  const fetched = await fetchJson(url, clock);
  if (!fetched.reachable) {
    return { source: { name, url, status: 'unreachable', rowsCompared: 0, notInSource: 0, detail: fetched.detail }, differences: [] };
  }
  const prices = parse(fetched.value);
  if (!prices || !priceSnapshot.rows.some((row) => prices.has(row.model))) {
    return { source: { name, url, status: 'shapeNotRecognised', rowsCompared: 0, notInSource: 0 }, differences: [] };
  }
  let rowsCompared = 0;
  let notInSource = 0;
  const differences: PriceDifference[] = [];
  for (const row of priceSnapshot.rows as PriceRow[]) {
    const external = prices.get(row.model);
    if (!external || row.tier !== 'standard' || row.condition !== null) { notInSource += 1; continue; }
    rowsCompared += 1;
    for (const field of ['input', 'output', 'cacheRead', 'cacheWrite5m'] as const) {
      const externalValue = external[field];
      if (externalValue === undefined || row.unitPrices[field] === externalValue) continue;
      differences.push({ source: name, model: row.model, tier: row.tier, field,
        snapshot: row.unitPrices[field], external: externalValue });
    }
  }
  return { source: { name, url, status: 'ok', rowsCompared, notInSource }, differences };
}

export function priceCheckUrls(environment: NodeJS.ProcessEnv = process.env): PriceCheckUrls {
  const base = environment.AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL;
  if (!base) return PRICE_CHECK_URLS;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' || !['127.0.0.1', '::1', '[::1]'].includes(parsed.hostname)) return PRICE_CHECK_URLS;
    const root = parsed.toString().replace(/\/$/, '');
    return { litellm: `${root}/litellm`, modelsDev: `${root}/models-dev` };
  } catch { return PRICE_CHECK_URLS; }
}

export async function checkPriceSnapshot(
  urls: PriceCheckUrls = priceCheckUrls(),
  clock: Clock = systemClock,
): Promise<PriceCheckDocument> {
  const [litellm, modelsDev] = await Promise.all([
    compareSource('LiteLLM', urls.litellm, liteLlmPrices, clock),
    compareSource('models.dev', urls.modelsDev, modelsDevPrices, clock),
  ]);
  return { sources: [litellm.source, modelsDev.source], differences: [...litellm.differences, ...modelsDev.differences] };
}

export function priceCheckExit(check: PriceCheckDocument): 0 | 2 | 3 {
  if (check.sources.some((source) => source.status === 'unreachable')) return 3;
  if (check.sources.some((source) => source.status === 'shapeNotRecognised')) return 2;
  return 0;
}

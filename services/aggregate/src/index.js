const TOP_LEVEL_FIELDS = [
  'schema',
  'installId',
  'calendarDay',
  'cliVersion',
  'osFamily',
  'vendorsPresent',
  'models',
  'quotaExchangeRateBuckets',
  'daysHistoryHeld',
];
const MODEL_FIELDS = ['vendor', 'model', 'tokenBucket', 'apiUsdBucket'];
const QUOTA_FIELDS = ['vendor', 'windowLabel', 'model', 'tokensPerPercentBucket'];
const TOKEN_BUCKETS = new Set(['<10k', '10k-100k', '100k-1m', '1m-10m', '10m+']);
const USD_BUCKETS = new Set(['<1', '1-10', '10-50', '50-200', '200-1k', '1k+']);
const OS_FAMILIES = new Set(['aix', 'darwin', 'freebsd', 'linux', 'openbsd', 'sunos', 'win32']);
const VENDORS = new Set(['claude', 'codex', 'cursor']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEMANTIC_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PLAIN_MODEL_NAME = /^[a-z0-9.-]{1,64}$/;
const WINDOW_LABEL = /^\d{1,4}[mhd]$/;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_VENDORS = 8;
const MAX_MODEL_ROWS = 200;
const MAX_QUOTA_ROWS = 200;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactFields(value, fields) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === fields.length && keys.every((key) => fields.includes(key));
}

function isSemanticVersion(value) {
  if (typeof value !== 'string') return false;
  const match = SEMANTIC_VERSION.exec(value);
  if (!match) return false;
  return match[4] === undefined || match[4].split('.').every((identifier) => (
    !/^\d+$/.test(identifier) || identifier === '0' || !identifier.startsWith('0')
  ));
}

function isVendor(value) {
  return VENDORS.has(value);
}

function isModelName(value) {
  return typeof value === 'string' && PLAIN_MODEL_NAME.test(value);
}

function validModel(value) {
  return hasExactFields(value, MODEL_FIELDS)
    && isVendor(value.vendor)
    && isModelName(value.model)
    && TOKEN_BUCKETS.has(value.tokenBucket)
    && (value.apiUsdBucket === null || USD_BUCKETS.has(value.apiUsdBucket));
}

function validQuota(value) {
  return hasExactFields(value, QUOTA_FIELDS)
    && isVendor(value.vendor)
    && typeof value.windowLabel === 'string'
    && WINDOW_LABEL.test(value.windowLabel)
    && (value.model === null || isModelName(value.model))
    && TOKEN_BUCKETS.has(value.tokensPerPercentBucket);
}

function validPayload(value) {
  return hasExactFields(value, TOP_LEVEL_FIELDS)
    && value.schema === 'aiplanaudit.telemetry.v1'
    && typeof value.installId === 'string'
    && UUID.test(value.installId)
    && validCalendarDay(value.calendarDay)
    && isSemanticVersion(value.cliVersion)
    && OS_FAMILIES.has(value.osFamily)
    && Array.isArray(value.vendorsPresent)
    && value.vendorsPresent.length <= MAX_VENDORS
    && value.vendorsPresent.every(isVendor)
    && Array.isArray(value.models)
    && value.models.length <= MAX_MODEL_ROWS
    && value.models.every(validModel)
    && Array.isArray(value.quotaExchangeRateBuckets)
    && value.quotaExchangeRateBuckets.length <= MAX_QUOTA_ROWS
    && value.quotaExchangeRateBuckets.every(validQuota)
    && Number.isSafeInteger(value.daysHistoryHeld)
    && value.daysHistoryHeld >= 0;
}

function projectPayload(payload) {
  return {
    schema: payload.schema,
    installId: payload.installId,
    calendarDay: payload.calendarDay,
    cliVersion: payload.cliVersion,
    osFamily: payload.osFamily,
    vendorsPresent: payload.vendorsPresent.map((vendor) => vendor),
    models: payload.models.map((model) => ({
      vendor: model.vendor,
      model: model.model,
      tokenBucket: model.tokenBucket,
      apiUsdBucket: model.apiUsdBucket,
    })),
    quotaExchangeRateBuckets: payload.quotaExchangeRateBuckets.map((quota) => ({
      vendor: quota.vendor,
      windowLabel: quota.windowLabel,
      model: quota.model,
      tokensPerPercentBucket: quota.tokensPerPercentBucket,
    })),
    daysHistoryHeld: payload.daysHistoryHeld,
  };
}

function calendarDay() {
  return new Date().toISOString().slice(0, 10);
}

function validCalendarDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const valueTime = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(valueTime) || new Date(valueTime).toISOString().slice(0, 10) !== value) return false;
  const todayTime = Date.parse(`${calendarDay()}T00:00:00.000Z`);
  return valueTime >= todayTime - 30 * 86_400_000 && valueTime <= todayTime + 86_400_000;
}

function notFound() {
  return new Response(null, { status: 404 });
}

async function readRequestBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let byteLength = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > MAX_REQUEST_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function acceptAggregate(request, env) {
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    return new Response(null, { status: 413 });
  }
  let payload;
  try {
    const body = await readRequestBody(request);
    if (body === null) return new Response(null, { status: 413 });
    payload = await new Response(body).json();
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!validPayload(payload)) return new Response(null, { status: 400 });
  const storedPayload = projectPayload(payload);
  const result = await env.DB.prepare(`
    INSERT INTO daily_payloads (install_id, calendar_day, payload, received_day)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (install_id, calendar_day) DO UPDATE SET payload = excluded.payload, received_day = excluded.received_day
  `).bind(storedPayload.installId, storedPayload.calendarDay, JSON.stringify(storedPayload), calendarDay()).run();
  if (!result.success) return new Response(null, { status: 500 });
  return new Response(null, { status: 202 });
}

// The date 13 calendar months before the scheduled time, in UTC. A day of month the earlier month lacks is clamped
// to that month's last day.
function retentionCutoff(scheduledTime) {
  const now = new Date(scheduledTime);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() - 13;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(now.getUTCDate(), lastDay))).toISOString().slice(0, 10);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/api/v1/aggregate') {
      // Closed unless ACCEPTING is exactly "true": no body is read and no D1 statement runs.
      if (env.ACCEPTING !== 'true') return new Response(null, { status: 503 });
      return acceptAggregate(request, env);
    }
    return notFound();
  },

  // Retention only: every row more than 13 calendar months old goes, whatever ACCEPTING says.
  async scheduled(controller, env) {
    await env.DB.prepare('DELETE FROM daily_payloads WHERE calendar_day < ?')
      .bind(retentionCutoff(controller.scheduledTime)).run();
  },
};

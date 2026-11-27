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
const CONTRIBUTOR_FLOOR = 20;
const PUBLISHED_PATH = 'aggregate/daily.json';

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
    INSERT INTO daily_payloads (install_id, calendar_day, payload)
    VALUES (?, ?, ?)
    ON CONFLICT (install_id, calendar_day) DO UPDATE SET payload = excluded.payload
  `).bind(storedPayload.installId, storedPayload.calendarDay, JSON.stringify(storedPayload)).run();
  if (!result.success) return new Response(null, { status: 500 });
  return new Response(null, { status: 202 });
}

async function readPublished(env) {
  const row = await env.DB.prepare('SELECT body FROM published_documents WHERE path = ?')
    .bind(PUBLISHED_PATH).first();
  if (!row) return notFound();
  return new Response(row.body, { headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function addCell(cells, installId, cell) {
  const key = JSON.stringify(cell);
  const found = cells.get(key) ?? { cell, installIds: new Set() };
  found.installIds.add(installId);
  cells.set(key, found);
}

function partitionKey(cell) {
  return JSON.stringify({
    vendor: cell.vendor,
    model: cell.model,
    windowLabel: cell.windowLabel,
    field: cell.field,
  });
}

function complementarySuppress(entries, contributorIds) {
  const partitions = new Map();
  for (const entry of entries) {
    const key = partitionKey(entry.cell);
    const partition = partitions.get(key) ?? [];
    partition.push(entry);
    partitions.set(key, partition);
  }
  const suppressed = new Set();
  for (const partition of partitions.values()) {
    const absentContributorIds = new Set(contributorIds);
    for (const entry of partition) {
      for (const installId of entry.installIds) absentContributorIds.delete(installId);
    }
    while (true) {
      const hidden = partition.filter((entry) => entry.installIds.size < CONTRIBUTOR_FLOOR || suppressed.has(entry));
      const hiddenBucketCount = hidden.length + (absentContributorIds.size > 0 ? 1 : 0);
      const shown = partition.filter((entry) => entry.installIds.size >= CONTRIBUTOR_FLOOR && !suppressed.has(entry));
      if (hiddenBucketCount === 0 || shown.length === 0) break;
      const hiddenContributorIds = new Set(absentContributorIds);
      for (const entry of hidden) {
        for (const installId of entry.installIds) hiddenContributorIds.add(installId);
      }
      if (hiddenBucketCount !== 1 && hiddenContributorIds.size >= CONTRIBUTOR_FLOOR) break;
      shown.sort((left, right) => left.installIds.size - right.installIds.size
        || JSON.stringify(left.cell).localeCompare(JSON.stringify(right.cell)));
      suppressed.add(shown[0]);
    }
  }
  return suppressed;
}

function cellsFromRows(calendarDayValue, rows) {
  const cells = new Map();
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    for (const [field, bucket] of [
      ['cliVersion', payload.cliVersion],
      ['osFamily', payload.osFamily],
      ['daysHistoryHeld', String(payload.daysHistoryHeld)],
    ]) {
      addCell(cells, row.install_id, {
        calendarDay: calendarDayValue,
        vendor: null,
        model: null,
        windowLabel: null,
        field,
        bucket,
      });
    }
    for (const vendor of payload.vendorsPresent) {
      addCell(cells, row.install_id, {
        calendarDay: calendarDayValue,
        vendor,
        model: null,
        windowLabel: null,
        field: 'vendorsPresent',
        bucket: 'present',
      });
    }
    for (const model of payload.models) {
      addCell(cells, row.install_id, {
        calendarDay: calendarDayValue,
        vendor: model.vendor,
        model: model.model,
        windowLabel: null,
        field: 'tokenBucket',
        bucket: model.tokenBucket,
      });
      if (model.apiUsdBucket !== null) {
        addCell(cells, row.install_id, {
          calendarDay: calendarDayValue,
          vendor: model.vendor,
          model: model.model,
          windowLabel: null,
          field: 'apiUsdBucket',
          bucket: model.apiUsdBucket,
        });
      }
    }
    for (const quota of payload.quotaExchangeRateBuckets) {
      addCell(cells, row.install_id, {
        calendarDay: calendarDayValue,
        vendor: quota.vendor,
        model: quota.model,
        windowLabel: quota.windowLabel,
        field: 'tokensPerPercentBucket',
        bucket: quota.tokensPerPercentBucket,
      });
    }
  }
  const entries = [...cells.values()];
  const suppressed = complementarySuppress(entries, rows.map((row) => row.install_id));
  return entries
    .filter((entry) => entry.installIds.size >= CONTRIBUTOR_FLOOR && !suppressed.has(entry))
    .map((entry) => ({ ...entry.cell, contributors: entry.installIds.size }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

async function publishDaily(env, scheduledTime) {
  const completeDay = new Date(scheduledTime);
  completeDay.setUTCDate(completeDay.getUTCDate() - 1);
  const day = completeDay.toISOString().slice(0, 10);
  const result = await env.DB.prepare('SELECT install_id, payload FROM daily_payloads WHERE calendar_day = ? ORDER BY install_id')
    .bind(day).all();
  const document = {
    schema: 'aiplanaudit.aggregate-daily.v1',
    calendarDay: day,
    contributorFloor: CONTRIBUTOR_FLOOR,
    cells: cellsFromRows(day, result.results),
  };
  await env.DB.prepare(`
    INSERT INTO published_documents (path, calendar_day, body)
    VALUES (?, ?, ?)
    ON CONFLICT (path) DO UPDATE SET calendar_day = excluded.calendar_day, body = excluded.body
  `).bind(PUBLISHED_PATH, day, JSON.stringify(document)).run();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/api/v1/aggregate') return acceptAggregate(request, env);
    if (request.method === 'GET' && url.pathname === `/${PUBLISHED_PATH}`) return readPublished(env);
    return notFound();
  },

  async scheduled(controller, env) {
    await publishDaily(env, controller.scheduledTime);
  },
};

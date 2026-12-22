import {
  buildTelemetryPayload,
  capTelemetrySnapshots,
  clearTelemetryQueue,
  ensureInstallId,
  environmentOptOut,
  isTelemetryPayload,
  queueTelemetrySnapshot,
  readTelemetryChoice,
  readTelemetryQueue,
  resetInstallId,
  setTelemetryChoice,
  telemetryCalendarDay,
  type TelemetryPayload,
} from '../../../engine/src/telemetry/index.js';
import { systemClock, type Clock } from '../../../engine/src/clock.js';
import { openStore } from '../../../engine/src/store/index.js';

export type TelemetryAction = 'status' | 'show' | 'off' | 'on';

export interface TelemetryStatusDocument {
  schema: 'aiplanaudit.telemetry-status.v1';
  choice: 'on' | 'off';
  effective: 'on' | 'off';
  reason: 'sendSwitch' | 'choice' | 'environment:DO_NOT_TRACK=1' | 'environment:AIPLANAUDIT_TELEMETRY=off';
  queueCount: number;
}

// What `telemetry show` prints when more than one document is due. `schema` is never set; it keeps
// `document.schema` readable on every form of the result.
export type TelemetryPayloadList = TelemetryPayload[] & { readonly schema?: never };

export interface TelemetryCommandResult {
  action: TelemetryAction;
  document: TelemetryPayload | TelemetryPayloadList | TelemetryStatusDocument;
}

export interface TodayTelemetrySnapshot {
  calendarDay: string;
  payload: TelemetryPayload;
}

// Today's snapshot built exactly as the send run builds it (maybeSendDailyTelemetry): the UTC day, the store read in
// UTC. It never copies a queued day and never claims the send run's day.
export async function buildTodayTelemetrySnapshot(
  storeOverride: string | undefined,
  cliVersion: string,
  clock: Clock = systemClock,
): Promise<TodayTelemetrySnapshot> {
  await ensureInstallId(storeOverride);
  const calendarDay = telemetryCalendarDay(clock, 'UTC');
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  try { return { calendarDay, payload: buildTelemetryPayload(store, { cliVersion, clock, timeZone: 'UTC' }) }; }
  finally { await store.close(); }
}

// Every document the next send run would post, in send order and as posted: the kept snapshots oldest first, with
// today's build added when today is not queued, under the send's cap, skipping what the send would skip.
export async function nextSendDocuments(
  storeOverride: string | undefined,
  cliVersion: string,
  clock: Clock = systemClock,
): Promise<TelemetryPayload[]> {
  const today = await buildTodayTelemetrySnapshot(storeOverride, cliVersion, clock);
  const queued = (await readTelemetryQueue(storeOverride, clock.now())).snapshots;
  const snapshots = queued.some((snapshot) => snapshot.calendarDay === today.calendarDay) ? queued : [...queued, today];
  return capTelemetrySnapshots(snapshots, clock.now())
    .map((snapshot) => ({ ...snapshot.payload, calendarDay: snapshot.calendarDay }))
    .filter(isTelemetryPayload);
}

export async function telemetryCommand(
  action: TelemetryAction,
  storeOverride: string | undefined,
  cliVersion: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<TelemetryCommandResult> {
  if (action === 'show') {
    if (environmentOptOut(environment)) await setTelemetryChoice(storeOverride, false);
    const documents = await nextSendDocuments(storeOverride, cliVersion);
    return { action, document: documents.length === 1 && documents[0] ? documents[0] : documents };
  }

  await ensureInstallId(storeOverride);
  const environmentReason = environmentOptOut(environment);
  if (action === 'off') {
    await setTelemetryChoice(storeOverride, false);
    await clearTelemetryQueue(storeOverride);
    await resetInstallId(storeOverride);
  } else if (action === 'on') {
    await setTelemetryChoice(storeOverride, true);
  }
  if (environmentReason) await setTelemetryChoice(storeOverride, false);
  const choice = await readTelemetryChoice(storeOverride);
  if (choice.enabled) {
    const today = await buildTodayTelemetrySnapshot(storeOverride, cliVersion);
    await queueTelemetrySnapshot(storeOverride, today.payload, today.calendarDay);
  }
  const queue = await readTelemetryQueue(storeOverride);
  const reason = environmentReason ? `environment:${environmentReason}` as const : 'choice' as const;
  return {
    action,
    document: {
      schema: 'aiplanaudit.telemetry-status.v1',
      choice: choice.enabled ? 'on' : 'off',
      effective: choice.enabled && !environmentReason ? 'on' : 'off',
      reason,
    queueCount: queue.snapshots.length,
    },
  };
}

export function formatTelemetry(result: TelemetryCommandResult): string {
  if (Array.isArray(result.document) || result.document.schema === 'aiplanaudit.telemetry.v1') {
    return `These are all documents your next send run would post, byte for byte, oldest day first, with today defined in UTC.\n${JSON.stringify(result.document, null, 2)}`;
  }
  if (result.action === 'off') {
    return 'Telemetry is off. Queued snapshots were cleared and the install id was replaced.';
  }
  if (result.action === 'on') {
    return result.document.reason.startsWith('environment:')
      ? 'Telemetry stays off because an environment opt-out is set.'
      : 'Your telemetry choice is on. At most one send run per UTC day posts one snapshot for each UTC day (today and any kept days) after ordinary command output, never by telemetry commands.';
  }
  const reason = result.document.reason === 'choice' ? 'choice'
    : result.document.reason.startsWith('environment:') ? result.document.reason.slice('environment:'.length)
      : 'sending status';
  return [
    `Telemetry choice: ${result.document.choice}`,
    `Telemetry sending: ${result.document.effective} (${reason})`,
    `Queued snapshots: ${result.document.queueCount}`,
  ].join('\n');
}

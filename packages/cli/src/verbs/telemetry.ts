import {
  TELEMETRY_SEND_ENABLED,
  buildTelemetryPayload,
  clearTelemetryQueue,
  ensureInstallId,
  environmentOptOut,
  queueTelemetrySnapshot,
  readTelemetryChoice,
  readTelemetryQueue,
  resetInstallId,
  sendTelemetryQueue,
  setTelemetryChoice,
  type TelemetryPayload,
} from '../../../engine/src/telemetry/index.js';
import { openStore } from '../../../engine/src/store/index.js';

export type TelemetryAction = 'status' | 'show' | 'off' | 'on';

export interface TelemetryStatusDocument {
  schema: 'aiplanaudit.telemetry-status.v1';
  choice: 'on' | 'off';
  effective: 'on' | 'off';
  reason: 'sendSwitch' | 'choice' | 'environment:DO_NOT_TRACK=1' | 'environment:AIPLANAUDIT_TELEMETRY=off';
  queueCount: number;
}

export interface TelemetryCommandResult {
  action: TelemetryAction;
  document: TelemetryPayload | TelemetryStatusDocument;
}

async function nextPayload(storeOverride: string | undefined, cliVersion: string): Promise<TelemetryPayload> {
  await ensureInstallId(storeOverride);
  const queued = (await readTelemetryQueue(storeOverride)).snapshots[0];
  if (queued) return queued.payload;
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  try { return buildTelemetryPayload(store, { cliVersion }); }
  finally { await store.close(); }
}

export async function telemetryCommand(
  action: TelemetryAction,
  storeOverride: string | undefined,
  cliVersion: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<TelemetryCommandResult> {
  if (action === 'show') {
    if (environmentOptOut(environment)) await setTelemetryChoice(storeOverride, false);
    return { action, document: await nextPayload(storeOverride, cliVersion) };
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
    await queueTelemetrySnapshot(storeOverride, await nextPayload(storeOverride, cliVersion));
    await sendTelemetryQueue({ ...(storeOverride ? { storeOverride } : {}), enabled: TELEMETRY_SEND_ENABLED, environment });
  }
  const queue = await readTelemetryQueue(storeOverride);
  const reason = environmentReason ? `environment:${environmentReason}` as const
    : !choice.enabled ? 'choice' as const : 'sendSwitch' as const;
  return {
    action,
    document: {
      schema: 'aiplanaudit.telemetry-status.v1',
      choice: choice.enabled ? 'on' : 'off',
      effective: choice.enabled && TELEMETRY_SEND_ENABLED ? 'on' : 'off',
      reason,
    queueCount: queue.snapshots.length,
    },
  };
}

export function formatTelemetry(result: TelemetryCommandResult): string {
  if (result.document.schema === 'aiplanaudit.telemetry.v1') {
    return `This telemetry data stays local in this build.\n${JSON.stringify(result.document, null, 2)}`;
  }
  if (result.action === 'off') {
    return 'Telemetry is off. Queued snapshots were cleared and the install id was replaced.';
  }
  if (result.action === 'on') {
    return result.document.reason.startsWith('environment:')
      ? 'Telemetry stays off because an environment opt-out is set.'
      : 'Telemetry choice is on. Sending remains off in this build.';
  }
  const reason = result.document.reason === 'choice' ? 'choice'
    : result.document.reason.startsWith('environment:') ? result.document.reason.slice('environment:'.length)
      : 'send switch';
  return [
    `Telemetry choice: ${result.document.choice}`,
    `Telemetry sending: ${result.document.effective} (${reason})`,
    `Queued snapshots: ${result.document.queueCount}`,
  ].join('\n');
}

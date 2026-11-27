import { spawn } from 'node:child_process';
import os from 'node:os';
import { captureStatuslineBytes, countCaptureFailure, readInstallRecord } from '../../../engine/src/statusline/index.js';

const INPUT_BUDGET_MS = 200;
const CANCEL_GRACE_MS = 100;
const CANCEL_DEADLINE_MS = 300;

const pause = async (milliseconds: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, milliseconds);
  timer.unref();
});

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  return 128 + (os.constants.signals[signal] ?? 0);
}

export async function runStatuslineHook(storeOverride?: string): Promise<number> {
  const record = await readInstallRecord(storeOverride).catch(() => undefined);
  if (!record) {
    await countCaptureFailure(storeOverride, 'missingInstallRecord').catch(() => undefined);
    return 0;
  }
  let interrupted: NodeJS.Signals | null = null;
  let finishInput: (() => void) | undefined;
  let finishCancellation: (() => void) | undefined;
  const endChildInput = (): void => {
    if (!child?.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    try { child.stdin.end(); } catch { /* the chained command may already have exited */ }
  };
  const signalChild = (signal: NodeJS.Signals): void => {
    if (!child || child.pid === undefined) return;
    if (process.platform !== 'win32') {
      try { process.kill(-child.pid, signal); return; } catch { /* fall back to the direct child */ }
    }
    try { child.kill(signal); } catch { /* the child already ended */ }
  };
  const forward = (signal: NodeJS.Signals): void => {
    interrupted = signal === 'SIGHUP' ? 'SIGTERM' : signal;
    endChildInput();
    signalChild(signal === 'SIGHUP' ? 'SIGTERM' : signal);
    finishInput?.();
    finishCancellation?.();
  };
  const term = (): void => forward('SIGTERM');
  const interrupt = (): void => forward('SIGINT');
  const hangup = (): void => forward('SIGHUP');
  process.once('SIGTERM', term);
  process.once('SIGINT', interrupt);
  if (process.platform !== 'win32') process.once('SIGHUP', hangup);
  const child = record.previousCommand ? spawn(record.previousCommand, {
    shell: true,
    env: process.env,
    stdio: ['pipe', 'inherit', 'inherit'],
    detached: process.platform !== 'win32',
  }) : undefined;
  child?.stdin?.on('error', () => undefined);
  const writeChildInput = (bytes: Buffer): void => {
    if (!child?.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    try { child.stdin.write(bytes); } catch { /* the chained command may close stdin without reading */ }
  };
  const childOutcome = child ? new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => resolve({ code: 1, signal: null }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  }) : undefined;
  const chunks: Buffer[] = [];
  const cancelled = new Promise<void>((resolve) => { finishCancellation = resolve; });
  const onData = (chunk: Buffer | string): void => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(bytes);
    writeChildInput(bytes);
  };
  process.stdin.on('data', onData);
  const inputEnded = new Promise<void>((resolve) => {
    finishInput = resolve;
    process.stdin.once('end', () => { endChildInput(); resolve(); });
    process.stdin.once('error', () => { endChildInput(); resolve(); });
  });
  const first = await Promise.race([
    inputEnded.then(() => ({ kind: 'input' as const })),
    childOutcome?.then((outcome) => ({ kind: 'child' as const, outcome })) ?? new Promise<never>(() => undefined),
    pause(INPUT_BUDGET_MS).then(() => ({ kind: 'budget' as const })),
  ]);
  const removeListeners = (): void => {
    process.stdin.off('data', onData);
    process.stdin.pause();
    process.off('SIGTERM', term);
    process.off('SIGINT', interrupt);
    if (process.platform !== 'win32') process.off('SIGHUP', hangup);
  };
  if (first.kind === 'child' && !interrupted) {
    endChildInput();
    removeListeners();
    return first.outcome.code ?? signalExitCode(first.outcome.signal);
  }
  if (first.kind === 'budget' && !interrupted) {
    endChildInput();
    finishInput?.();
  }
  if (!interrupted && first.kind === 'input') await captureStatuslineBytes(Buffer.concat(chunks), storeOverride).catch(() => undefined);
  if (!child) {
    removeListeners();
    return interrupted ? signalExitCode(interrupted) : 0;
  }
  let outcome: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  if (!interrupted) {
    const next = await Promise.race([
      childOutcome!.then((value) => ({ kind: 'child' as const, value })),
      cancelled.then(() => ({ kind: 'cancelled' as const })),
    ]);
    if (next.kind === 'child') outcome = next.value;
  }
  if (interrupted) {
    const graceful = await Promise.race([childOutcome!.then((value) => ({ value })), pause(CANCEL_GRACE_MS).then(() => undefined)]);
    if (graceful) outcome = graceful.value;
    else {
      signalChild('SIGKILL');
      outcome = await Promise.race([childOutcome!, pause(CANCEL_DEADLINE_MS).then(() => ({ code: null, signal: 'SIGKILL' as NodeJS.Signals }))]);
    }
  }
  outcome ??= await childOutcome!;
  removeListeners();
  return interrupted ? signalExitCode(interrupted) : outcome.code ?? signalExitCode(outcome.signal);
}

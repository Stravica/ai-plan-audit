import os from 'node:os';
import { createInterface } from 'node:readline/promises';
import { installStatusline, previewStatuslineInstall, removeStatusline, SettingsError, type SettingsOperationResult } from '../../../engine/src/statusline/settings.js';

export interface StatuslineSettingsDocument {
  schema: 'aiplanaudit.statusline-settings.v1';
  action: string;
  path?: string;
  before?: string | null;
  after?: string | null;
  findings: Array<{ kind: string; message: string }>;
}

// The text form shows where the bytes go: a linked settings path is followed by the file it resolves to.
export interface StatuslineSettingsOutcome { code: number; result: StatuslineSettingsDocument; linkedTo?: string; changeShown?: boolean }

const attributesNotKept = {
  kind: 'settingsAttributesNotKept',
  message: 'On this system the settings file\'s extended attributes and access-control entries, if it has any, cannot be kept.',
};

function document(result: SettingsOperationResult): StatuslineSettingsDocument {
  return { schema: 'aiplanaudit.statusline-settings.v1', action: result.action, path: result.path,
    before: result.before, after: result.after, findings: result.attributesNotKept ? [attributesNotKept] : [] };
}

const outcome = (code: number, result: SettingsOperationResult, action?: string): StatuslineSettingsOutcome => ({
  code, result: { ...document(result), ...(action ? { action } : {}) }, ...(result.linkedTo ? { linkedTo: result.linkedTo } : {}),
});

// The change itself: where it goes, the entry before and after, and what the user should know before saying yes.
function changeLines(result: StatuslineSettingsDocument, linkedTo?: string): string[] {
  const lines = [`Settings: ${result.path}${linkedTo ? ` -> ${linkedTo}` : ''}`, `Before: ${result.before ?? 'absent'}`, `After: ${result.after ?? 'absent'}`];
  if (result.action === 'installed' || result.action === 'consentRequired') lines.push('Claude Code hides most footer hints while any status line is configured.');
  return [...lines, ...result.findings.map((finding) => finding.message)];
}

// A refusal is its findings; otherwise the change and how it ended. When the change was already shown before the
// terminal question it is not shown again: a no ends with the nothing-written line, a yes with the outcome and any note.
export function formatStatuslineSettings(result: StatuslineSettingsDocument, options: { linkedTo?: string; changeShown?: boolean } = {}): string {
  if (result.action === 'refused') return result.findings.map((finding) => `${finding.kind}: ${finding.message}`).join('\n');
  if (result.action === 'consentRequired') {
    return [...(options.changeShown ? [] : changeLines(result, options.linkedTo)), 'Nothing was written. To make this change, run the same command with --yes.'].join('\n');
  }
  const lines = options.changeShown ? result.findings.map((finding) => finding.message) : changeLines(result, options.linkedTo);
  if (options.changeShown || result.action !== 'installed') lines.push(`Statusline: ${result.action}`);
  return lines.join('\n');
}

// With --json the change and the question go to stderr, so stdout carries only the one document.
async function terminalConsent(show: string, output: NodeJS.WriteStream): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output });
  try {
    output.write(`${show}\n`);
    return (await terminal.question('Write this change? [y/N] ')).trim().toLowerCase() === 'y';
  }
  finally { terminal.close(); }
}

const input = (storeOverride: string | undefined, yes: boolean) => ({
  env: process.env, home: os.homedir(), platform: process.platform, ...(storeOverride ? { storeOverride } : {}), yes,
});

// On a terminal without --yes the change is shown first, then the question; --json keeps its one document on stdout.
export async function statuslineInstallCommand(storeOverride: string | undefined, yesFlag: boolean, json = false): Promise<StatuslineSettingsOutcome> {
  try {
    const preview = await previewStatuslineInstall(input(storeOverride, false));
    if (preview.action === 'nothing') return outcome(0, preview);
    const changeShown = !yesFlag && process.stdin.isTTY === true;
    const refused = outcome(1, preview, 'consentRequired');
    const yes = yesFlag || (changeShown
      && await terminalConsent(changeLines(refused.result, refused.linkedTo).join('\n'), json ? process.stderr : process.stdout));
    if (!yes) return { ...refused, changeShown };
    return { ...outcome(0, await installStatusline(input(storeOverride, true))), changeShown };
  } catch (error) {
    if (error instanceof SettingsError) return { code: error.exitCode, result: { schema: 'aiplanaudit.statusline-settings.v1',
      action: 'refused', findings: [{ kind: error.kind, message: error.message }] } };
    throw error;
  }
}

export async function statuslineRemoveCommand(storeOverride: string | undefined): Promise<StatuslineSettingsOutcome> {
  try { return outcome(0, await removeStatusline(input(storeOverride, true))); }
  catch (error) {
    if (error instanceof SettingsError) return { code: error.exitCode, result: { schema: 'aiplanaudit.statusline-settings.v1',
      action: 'refused', findings: [{ kind: error.kind, message: error.message }] } };
    throw error;
  }
}

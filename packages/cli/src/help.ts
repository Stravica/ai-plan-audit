import path from 'node:path';
import { resolveOwnFolders } from '../../engine/src/platform/index.js';
import { environmentDefinitions, exitCodeLine, globalFlags, verbRegistry, type FlagDefinition, type VerbDefinition } from './registry.js';

const formatFlag = (flag: FlagDefinition): string => {
  const label = `${flag.name}${flag.value ? ` ${flag.value}` : ''}`;
  return label.length > 20
    ? `  ${label}\n    ${flag.description}`
    : `  ${label.padEnd(20)}  ${flag.description}`;
};

export function renderRootHelp(): string {
  const environmentWidth = Math.max(...environmentDefinitions.map((item) => item.name.length)) + 2;
  const verbs = verbRegistry.map((verb) => `  ${verb.name.padEnd(20)}${verb.summary}`).join('\n');
  const flags = globalFlags.map(formatFlag).join('\n');
  return [
    'AI Plan Audit',
    '',
    'Usage:',
    '  aiplanaudit <verb> [args] [flags]',
    '',
    'Verbs:',
    verbs,
    '',
    'Global flags:',
    flags,
    '',
    'Environment:',
    ...environmentDefinitions.map((item) => `  ${item.name.padEnd(environmentWidth)}${item.description}`),
    '',
    'Exit codes:',
    `  ${exitCodeLine}`,
  ].join('\n');
}

export function renderVerbHelp(verb: VerbDefinition, storeOverride?: string, manual = false): string {
  const storePath = path.resolve(resolveOwnFolders(storeOverride).data);
  const lines = [
    `aiplanaudit ${verb.name}: ${verb.summary}`,
    '',
    'Usage:',
    ...verb.forms.map((form) => `  ${form}`),
    '',
    'Flags:',
    ...verb.flags.map(formatFlag),
    'Exit codes:',
    `  ${exitCodeLine}`,
    `Source of truth: the store at ${storePath}; https://github.com/Stravica/ai-plan-audit/blob/HEAD/docs/reference.md#${verb.name.replaceAll(' ', '-')}`,
  ];
  if (manual) {
    lines.push('', 'Notes:', ...verb.notes.map((note) => `  ${note}`));
    lines.push('', 'Examples:', ...verb.examples.map((example) => `  ${example}`));
  }
  return lines.join('\n');
}

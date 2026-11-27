import { isUnknownKind } from './claude/schema.js';
import { knownCodexKind } from './codex/schema.js';
import { knownCursorKind } from './cursor/schema.js';

export function isUnknownEvent(vendor: string, kind: string): boolean {
  return vendor === 'codex' ? !knownCodexKind(kind) : vendor === 'claude' ? isUnknownKind(kind)
    : vendor === 'cursor' ? !knownCursorKind(kind) : true;
}

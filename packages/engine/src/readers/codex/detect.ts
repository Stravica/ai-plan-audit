import type { PlatformInput } from '../../platform/paths.js';
import { pathForPlatform } from '../../platform/paths.js';
import type { LocationRow } from '../claude/detect.js';

export function codexLocationTable(input: PlatformInput): LocationRow[] {
  const platformPath = pathForPlatform(input.platform);
  const configured = (input.env.CODEX_HOME ?? '').split(platformPath.delimiter).map((entry) => entry.trim()).filter(Boolean);
  const hasConfigured = configured.length > 0;
  const verification: LocationRow['verification'] = input.platform === 'win32' ? 'unprobed' : 'specified';
  const rows: LocationRow[] = [{
    vendor: 'codex', environment: input.platform, path: platformPath.join(input.home, '.codex'), source: 'default',
    verification, readByThisVersion: !hasConfigured,
  }];
  rows.push(...configured.map((entry) => ({
    vendor: 'codex' as const, environment: input.platform, path: entry, source: 'CODEX_HOME' as const,
    verification, readByThisVersion: true,
  })));
  rows.push({
    vendor: 'codex', environment: 'wsl',
    path: input.platform === 'win32' ? '\\\\wsl.localhost\\<distribution>\\home\\<user>\\.codex' : platformPath.join(input.home, '.codex'),
    source: 'default', verification: 'unprobed', readByThisVersion: false,
  });
  return rows;
}

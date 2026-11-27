import { access } from 'node:fs/promises';
import os from 'node:os';
import type { PlatformInput, SupportedPlatform, VendorLocation } from '../../platform/paths.js';
import { pathForPlatform } from '../../platform/paths.js';

export interface LocationRow extends VendorLocation {
  readByThisVersion: boolean;
}

export function claudeLocationTable(input: PlatformInput): LocationRow[] {
  const platformPath = pathForPlatform(input.platform);
  const verification = input.platform === 'win32' ? 'unprobed' : 'specified';
  const hasConfiguredHomes = Boolean(input.env.CLAUDE_CONFIG_DIR?.trim());
  const defaults: LocationRow[] = [
    {
      vendor: 'claude', environment: input.platform, path: platformPath.join(input.home, '.claude', 'projects'),
      source: 'default', verification, readByThisVersion: !hasConfiguredHomes,
    },
    {
      vendor: 'claude', environment: input.platform, path: platformPath.join(input.home, '.config', 'claude', 'projects'),
      source: 'default', verification, readByThisVersion: !hasConfiguredHomes,
    },
  ];
  const configured = (input.env.CLAUDE_CONFIG_DIR ?? '')
    .split(platformPath.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map<LocationRow>((entry) => ({
      vendor: 'claude', environment: input.platform, path: platformPath.join(entry, 'projects'),
      source: 'CLAUDE_CONFIG_DIR', verification, readByThisVersion: true,
    }));
  const wsl: LocationRow = {
    vendor: 'claude',
    environment: 'wsl',
    path: input.platform === 'win32'
      ? '\\\\wsl.localhost\\<distribution>\\home\\<user>\\.claude\\projects'
      : platformPath.join(input.home, '.claude', 'projects'),
    source: 'default',
    verification: 'unprobed',
    readByThisVersion: false,
  };
  return [...defaults, ...configured, wsl];
}

export function currentPlatformInput(env: NodeJS.ProcessEnv = process.env): PlatformInput {
  const platform = (['darwin', 'linux', 'win32'].includes(process.platform) ? process.platform : 'linux') as SupportedPlatform;
  return { platform, home: os.homedir(), tmpdir: os.tmpdir(), env };
}

export async function detectedLocations(env: NodeJS.ProcessEnv = process.env): Promise<LocationRow[]> {
  const { codexLocationTable } = await import('../codex/detect.js');
  const { cursorLocationTable } = await import('../cursor/detect.js');
  const input = currentPlatformInput(env);
  const rows = [...claudeLocationTable(input), ...codexLocationTable(input), ...cursorLocationTable(input)];
  return Promise.all(rows.map(async (row) => {
    if (!row.readByThisVersion) {
      if (row.verification === 'unprobed') return { ...row, status: 'unprobed' as const };
      return { ...row, status: 'not read' as const };
    }
    try {
      await access(row.path);
      return { ...row, status: 'found' as const };
    } catch {
      return { ...row, status: 'missing' as const };
    }
  }));
}

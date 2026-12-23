import os from 'node:os';
import path from 'node:path';
import envPaths from 'env-paths';
import isWsl from 'is-wsl';
import type { OwnFolders } from './paths.js';

export * from './paths.js';

export interface PlatformDetails {
  platform: NodeJS.Platform;
  release: string;
  arch: string;
  home: string;
  tmpdir: string;
  isWsl: boolean;
}

const collapseFolders = (folder: string): OwnFolders => ({
  data: folder,
  config: folder,
  cache: folder,
  log: folder,
  temp: folder,
});

export function resolveOwnFolders(storeOverride?: string): OwnFolders {
  if (storeOverride) return collapseFolders(path.resolve(storeOverride));
  if (process.env.AIPLANAUDIT_HOME) {
    return collapseFolders(path.resolve(process.env.AIPLANAUDIT_HOME));
  }
  const folders = envPaths('aiplanaudit', { suffix: '' });
  return {
    data: folders.data,
    config: folders.config,
    cache: folders.cache,
    log: folders.log,
    temp: folders.temp,
  };
}

// The data folder of a run with neither --store nor AIPLANAUDIT_HOME, whatever this run has.
export const defaultDataFolder = (): string => envPaths('aiplanaudit', { suffix: '' }).data;

export function getPlatformDetails(): PlatformDetails {
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    home: os.homedir(),
    tmpdir: os.tmpdir(),
    isWsl,
  };
}

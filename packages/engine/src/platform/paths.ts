import path from 'node:path';

export type SupportedPlatform = 'darwin' | 'linux' | 'win32';

export interface PlatformInput {
  platform: SupportedPlatform;
  home: string;
  tmpdir: string;
  env: NodeJS.ProcessEnv;
}

export interface OwnFolders {
  data: string;
  config: string;
  cache: string;
  log: string;
  temp: string;
}

export interface VendorLocation {
  vendor: 'claude' | 'codex' | 'cursor';
  environment: SupportedPlatform | 'wsl';
  path: string;
  source: 'default' | 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  verification: 'specified' | 'unprobed';
  status?: 'found' | 'missing' | 'not read' | 'not yet' | 'unprobed';
}

export const pathForPlatform = (platform: SupportedPlatform): typeof path.posix =>
  platform === 'win32' ? path.win32 : path.posix;

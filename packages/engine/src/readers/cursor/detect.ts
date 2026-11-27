import type { PlatformInput } from '../../platform/paths.js';
import { pathForPlatform } from '../../platform/paths.js';
import type { LocationRow } from '../claude/detect.js';

export function cursorLocationTable(input: PlatformInput): LocationRow[] {
  const platformPath = pathForPlatform(input.platform);
  const verification: LocationRow['verification'] = input.platform === 'win32' ? 'unprobed' : 'specified';
  let cursorHome: string;
  if (input.platform === 'darwin') cursorHome = platformPath.join(input.home, 'Library', 'Application Support', 'Cursor');
  else if (input.platform === 'win32') cursorHome = platformPath.join(input.env.APPDATA ?? platformPath.join(input.home, 'AppData', 'Roaming'), 'Cursor');
  else cursorHome = platformPath.join(input.env.XDG_CONFIG_HOME ?? platformPath.join(input.home, '.config'), 'Cursor');
  return [{
    vendor: 'cursor', environment: input.platform, path: cursorHome, source: 'default', verification,
    readByThisVersion: true,
  }];
}

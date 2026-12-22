import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { inspectStore } from '../../../engine/src/store/index.js';
import { checkForUpdate, FEED_CHECK_ENABLED, type FeedCheckResult } from '../../../engine/src/update/index.js';

interface PackageManifest { version: string }

export interface VersionResult {
  schema: 'aiplanaudit.version.v1';
  version: string;
  nodeVersion: string;
  os: string;
  storeSchema: number | 'no store yet';
  storePath: string;
  check?: FeedCheckResult;
}

export async function packageVersion(): Promise<string> {
  const manifestUrl = new URL('../package.json', import.meta.url);
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8')) as PackageManifest;
  return manifest.version;
}

export async function versionResult(store?: string, check = false): Promise<VersionResult> {
  const inspected = await inspectStore(store);
  return {
    schema: 'aiplanaudit.version.v1', version: await packageVersion(), nodeVersion: process.version,
    os: `${os.platform()} ${os.release()} (${os.arch()})`,
    storeSchema: inspected.schemaVersion ?? 'no store yet', storePath: inspected.path,
    ...(check ? { check: await checkForUpdate({ currentVersion: await packageVersion(), enabled: FEED_CHECK_ENABLED, environment: process.env }) } : {}),
  };
}

export function formatVersion(result: VersionResult): string {
  return [
    `AI Plan Audit ${result.version}`,
    `Node: ${result.nodeVersion}`,
    `OS: ${result.os}`,
    `Store schema: ${result.storeSchema}`,
    `Store: ${result.storePath}`,
    ...(result.check ? [`Update: ${result.check.detail}`] : []),
  ].join('\n');
}

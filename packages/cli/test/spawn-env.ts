// Typed entry to the shared spawn environment (spawn-env.mjs), which test scripts import directly.
// Compiled tests run from dist-test, so the module is loaded from the repository root, where every runner starts.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

interface SpawnEnvironmentHelper {
  TELEMETRY_OVERRIDE_VARIABLE: string;
  TELEMETRY_SINK_URL: string;
  NETWORK_GUARD_IMPORT: string;
  spawnEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  sinkRequests(): Promise<number>;
}

const helper = await import(pathToFileURL(path.resolve('packages', 'cli', 'test', 'spawn-env.mjs')).href) as SpawnEnvironmentHelper;

export const { TELEMETRY_OVERRIDE_VARIABLE, TELEMETRY_SINK_URL, NETWORK_GUARD_IMPORT, spawnEnv, sinkRequests } = helper;

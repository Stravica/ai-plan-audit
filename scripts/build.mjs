import { mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('packages/engine/dist', { recursive: true });
await mkdir('packages/cli/dist', { recursive: true });

await build({
  entryPoints: ['packages/engine/src/index.ts'],
  outfile: 'packages/engine/dist/index.js',
  bundle: true,
  platform: 'node',
  target: 'node22.15',
  format: 'esm',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  packages: 'external',
  sourcemap: true,
});

await build({
  entryPoints: ['packages/cli/src/main.ts'],
  outfile: 'packages/cli/dist/main.js',
  bundle: true,
  platform: 'node',
  target: 'node22.15',
  format: 'esm',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  external: ['better-sqlite3', 'sql.js'],
  sourcemap: true,
});

console.log('build: 2 bundles written');

// Packs the repository's root README with the CLI package: prepack copies it byte for byte, postpack removes the copy.
// Usage: node scripts/copy-readme.mjs [--remove] [<source> <target>]
import { existsSync } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const remove = args[0] === '--remove';
const [source = path.resolve(packageRoot, '..', '..', 'README.md'), target = path.join(packageRoot, 'README.md')] =
  remove ? args.slice(1) : args;

if (remove) {
  await rm(target, { force: true });
} else if (!existsSync(source)) {
  console.error(`copy-readme: no README at ${source}`);
  process.exit(1);
} else {
  await copyFile(source, target);
}

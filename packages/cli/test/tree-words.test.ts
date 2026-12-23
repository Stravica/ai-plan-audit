// Issue 59 of the numbered list, and the one test that reads source files: no tracked text file points a reader at a
// numbered decision that they cannot see. A comment says what it guards instead.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve('.');
const listed = existsSync(path.join(root, '.git')) ? spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }) : undefined;
const files = listed?.status === 0 ? listed.stdout.split('\0').filter(Boolean) : [];

// Written in parts, so that this file does not hold what it looks for.
const word = ['ru', 'ling'].join('');
const patterns = [new RegExp(`\\b${word}s?(?:\\s+entr(?:y|ies))?\\s+#?\\d`, 'i'), new RegExp(['claude', 'session'].join('-'))];

test('IS59: no tracked text file names a numbered decision', { skip: files.length === 0 && 'this folder has no git folder' }, () => {
  const found: string[] = [];
  for (const file of files) {
    const target = path.join(root, file);
    if (!existsSync(target) || !lstatSync(target).isFile()) continue;
    const bytes = readFileSync(target);
    if (bytes.includes(0)) continue;
    for (const [index, line] of bytes.toString('utf8').split('\n').entries()) if (patterns.some((pattern) => pattern.test(line))) found.push(`${file}:${index + 1}`);
  }
  assert.deepEqual(found, []);
});

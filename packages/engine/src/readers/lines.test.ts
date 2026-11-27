import assert from 'node:assert/strict';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../test-helpers.js';
import { forEachLine } from './lines.js';

// tailOffset is null when there is no tail: the readers read it only for a tail.
interface Read { lines: Array<{ text: string; offset: number }>; tail: string; tailOffset: number | null; end: number }

// What a whole-file read gave: split at LF from start, the bytes after the last LF as the tail.
function wholeRead(bytes: Buffer, start: number): Read {
  const lines: Read['lines'] = [];
  let at = start;
  for (let lf = bytes.indexOf(10, at); lf !== -1; lf = bytes.indexOf(10, at)) {
    lines.push({ text: bytes.toString('latin1', at, lf), offset: at });
    at = lf + 1;
  }
  const tail = bytes.toString('latin1', at);
  return { lines, tail, tailOffset: tail ? at : null, end: Math.max(start, bytes.length) };
}

async function pieceRead(file: string, start: number, pieceBytes: number): Promise<Read> {
  const handle = await open(file, 'r');
  try {
    const lines: Read['lines'] = [];
    const result = await forEachLine(handle, start, Buffer.alloc(pieceBytes), (line, offset) => {
      lines.push({ text: line.toString('latin1'), offset });
    });
    return { lines, tail: result.tail.toString('latin1'), tailOffset: result.tail.length > 0 ? result.tailOffset : null, end: result.end };
  } finally { await handle.close(); }
}

async function withFile(content: string, run: (file: string, bytes: Buffer) => Promise<void>): Promise<void> {
  await withTempFolder(async (folder) => {
    const file = path.join(folder, 'session.jsonl');
    const bytes = Buffer.from(content, 'latin1');
    await writeFile(file, bytes);
    await run(file, bytes);
  });
}

test('forEachLine: an LF exactly at a piece edge ends the line there and starts the next piece clean', async () => {
  await withFile('abc\ndefgh\nij', async (file, bytes) => {
    const read = await pieceRead(file, 0, 4);
    assert.deepEqual(read.lines, [{ text: 'abc', offset: 0 }, { text: 'defgh', offset: 4 }]);
    assert.deepEqual(read, wholeRead(bytes, 0));
  });
});

test('forEachLine: a line across three pieces is joined once, with the offset of its first byte', async () => {
  await withFile('a\n0123456789\nb\n', async (file, bytes) => {
    const read = await pieceRead(file, 0, 4);
    assert.deepEqual(read.lines, [{ text: 'a', offset: 0 }, { text: '0123456789', offset: 2 }, { text: 'b', offset: 13 }]);
    assert.deepEqual(read, wholeRead(bytes, 0));
  });
});

test('forEachLine: a CR at a piece edge stays with its line, as a whole read left it for the reader to drop', async () => {
  await withFile('abc\r\nde\r\n', async (file, bytes) => {
    const read = await pieceRead(file, 0, 4);
    assert.deepEqual(read.lines, [{ text: 'abc\r', offset: 0 }, { text: 'de\r', offset: 5 }]);
    assert.deepEqual(read, wholeRead(bytes, 0));
  });
});

test('forEachLine: an empty file gives no line, an empty tail and the end at the start', async () => {
  await withFile('', async (file, bytes) => {
    const read = await pieceRead(file, 0, 4);
    assert.deepEqual(read, { lines: [], tail: '', tailOffset: null, end: 0 });
    assert.deepEqual(read, wholeRead(bytes, 0));
  });
});

test('forEachLine: a start past the end gives no line and the end at the start', async () => {
  await withFile('abc\n', async (file, bytes) => {
    const read = await pieceRead(file, 9, 4);
    assert.deepEqual(read, { lines: [], tail: '', tailOffset: null, end: 9 });
    assert.deepEqual(read, wholeRead(bytes, 9));
  });
});

test('forEachLine: every piece size and start splits as a whole read did, partial last line included', async () => {
  await withFile('one\r\n\ntwo two\n\r\nthree three three\nfour\rfour\npartial', async (file, bytes) => {
    for (let start = 0; start <= bytes.length + 1; start += 1) {
      for (let pieceBytes = 1; pieceBytes <= bytes.length + 1; pieceBytes += 1) {
        assert.deepEqual(await pieceRead(file, start, pieceBytes), wholeRead(bytes, start), `start ${start}, pieces of ${pieceBytes}`);
      }
    }
  });
});

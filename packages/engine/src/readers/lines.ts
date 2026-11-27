import type { FileHandle } from 'node:fs/promises';

// Session files are read from their cursor in pieces of this size, never whole. On macOS every freed large Buffer
// (and every external string made from one) stays resident in malloc's large-allocation cache, so whole-file reads
// of a heavy user's history kept hundreds of MiB after the bytes were done with.
export const READ_CHUNK_BYTES = 1024 * 1024;

// A read of the file itself failed, told apart from an error thrown by onLine, so a reader skips that file as it
// skipped a file whose whole read failed, and the scan goes on.
export class FileReadError extends Error {}

// Calls onLine for every LF-terminated line from start, with the line's bytes (LF excluded) and its file offset,
// splitting exactly as a whole-file read split at LF. A line that spans pieces is joined first. Returns the bytes
// after the last LF (empty when the file ends with LF), their offset when there are any (with none, tailOffset is
// no position to read: both readers read it only for a tail), and the end position.
export async function forEachLine(handle: FileHandle, start: number, buffer: Buffer,
  onLine: (line: Buffer, offset: number) => void): Promise<{ tail: Buffer; tailOffset: number; end: number }> {
  const pieces: Buffer[] = [];
  let piecesOffset = start;
  let position = start;
  for (;;) {
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.length, position));
    } catch (error) {
      throw new FileReadError(`read failed at ${position}`, { cause: error });
    }
    if (bytesRead === 0) break;
    const data = buffer.subarray(0, bytesRead);
    let relative = 0;
    for (let lf = data.indexOf(10); lf !== -1; lf = data.indexOf(10, relative)) {
      const head = data.subarray(relative, lf);
      onLine(pieces.length > 0 ? Buffer.concat([...pieces, head]) : head, pieces.length > 0 ? piecesOffset : position + relative);
      pieces.length = 0;
      relative = lf + 1;
    }
    if (relative < bytesRead) {
      if (pieces.length === 0) piecesOffset = position + relative;
      pieces.push(Buffer.from(data.subarray(relative)));
    }
    position += bytesRead;
  }
  return { tail: Buffer.concat(pieces), tailOffset: piecesOffset, end: position };
}

# Synthetic Cursor 3.30.14 log fixture

This fixture is entirely made up. It mirrors only the probed folder layout and
per-call log structure. The two window folders have no identifier fields in
common. Each token-bearing log also contains a non-usage JSON line and a plain
text line, and each window contains a log with no per-call lines.

The outer log level is the four-letter `info` value required by the probe's
recorded prefix shape. The JSON object's `level` remains `debug`.

The clock-change record uses a made-up local time in `Europe/London`. Tests set
that zone in a child process and never change the test runner's zone.

`../build-store.mjs` builds the synthetic `state.vscdb` files with the
repository's SQLite driver. It checkpoints the first conversation, writes the
other three with automatic checkpoints off, and copies the main file, WAL and
shared-memory sidecar while the connection remains open.

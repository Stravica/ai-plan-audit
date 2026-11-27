# Reader maintainer issues

The reader maintainer runs only when its GitHub Actions workflow is dispatched. A clean run opens no issue. A run with an unknown-event count above a committed fixture baseline opens one issue for each failing synthetic fixture.

## Issue contract

Title: `maintainer: <vendor> reader break on <fixture>`

Labels: `maintainer` and `reader-break`

The body fields are:

- Vendor: the reader family.
- Reader version: the version built from this repository.
- Vendor CLI version: the latest installed CLI version reported by its version command.
- Fixture: the committed synthetic fixture name.
- Unknown events: the count from the copied fixture after the check.
- Baseline: the count from that fixture's committed totals file.
- Run: the GitHub Actions run URL.

The estate morning task reads these exact fields. It groups open issues by vendor and fixture, compares the unknown count with the baseline, and links the run when preparing reader repair work. Runner paths, host names, people, accounts and process identifiers are never issue fields.

## Capture and runtime

The workflow installs the latest Claude Code and Codex CLIs into the runner's temporary prefix. Neither CLI can create usage files without an account in this workflow, so the check runs their version commands only. It does not sign in or make a model call. The real readers then scan temporary copies of all six committed synthetic fixtures through temporary SQLite stores.

A planted break names one fixture. The script appends one unknown event to that fixture's temporary copy, leaving the committed corpus unchanged. Tests send the resulting issue only to a loopback sink. The workflow uses its GitHub-provided token and no repository secret.

One run is estimated at 3 minutes on an Ubuntu runner: dependency install and build about 2 minutes, latest CLI install about 30 seconds, and six fixture scans under 30 seconds.

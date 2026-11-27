# Aggregate telemetry fields

Telemetry choice is on by default. With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Sending is off, so queued snapshots stay in `telemetry-queue.json` beside `store.db`. Run `telemetry show` to view the earliest queued snapshot, or a payload built from your store if the queue is empty. It does not queue or send a snapshot. `telemetry off` saves the off choice, clears queued snapshots and replaces the random install id.

The top-level payload allow-list is defined by `telemetryFields` in `packages/engine/src/telemetry/index.ts`:

| JSON key | Value |
| --- | --- |
| `schema` | `aiplanaudit.telemetry.v1` |
| `installId` | A random resettable install id from the store `meta` table |
| `calendarDay` | The snapshot UTC calendar date in `YYYY-MM-DD` form, with no time |
| `cliVersion` | The AI Plan Audit CLI version |
| `osFamily` | The operating system family |
| `vendorsPresent` | Sorted vendor names represented in the store |
| `models` | Token and API-equivalent USD ranges for each vendor and model. Model names are kept if listed in the shipped price snapshot or matching `[a-z0-9.-]{1,64}`. Other names use `other`. Missing models use `unknown`. USD is `null` if any row is unpriced. |
| `quotaExchangeRateBuckets` | A tokens-per-percent range for each reported quota series and model |
| `daysHistoryHeld` | The exact inclusive span of local calendar days held in the store, using your machine's time zone |

`models` rows contain only `vendor`, `model`, `tokenBucket` and `apiUsdBucket`. An unpriced model has a null API-equivalent USD bucket. The readers do not store a plan name, so this version never adds one to a payload.

`quotaExchangeRateBuckets` rows contain only `vendor`, `windowLabel`, `model` and `tokensPerPercentBucket`.

The queue keeps `calendarDay` beside each payload to enforce the limit of one snapshot per UTC calendar day. The queue contains no clock time. Nothing is sent in this build.

Token totals and quota exchange rates use these buckets:

- `<10k`
- `10k-100k`
- `100k-1m`
- `1m-10m`
- `10m+`

API-equivalent USD uses integer micro-USD internally and these buckets:

- `<1`
- `1-10`
- `10-50`
- `50-200`
- `200-1k`
- `1k+`

The telemetry payload excludes prompts, code, file and project names, branch names, keys and clock times. Token counts and USD amounts are grouped into ranges. `daysHistoryHeld` is an exact count of days.

# Aggregate service

A Cloudflare Worker with one D1 database. It takes `POST /api/v1/aggregate` from the site's forward, checks the
telemetry payload's shape, and keeps one row per install id and calendar day. It has no public read route.

- `ACCEPTING` must be exactly `"true"`, or every post gets 503 with no body before any database statement. The
  committed `wrangler.toml` sets it to `"false"` at the top level and in `[env.preview]`; a deploy that should take
  posts sets it with `--var ACCEPTING:true`.
- Each row holds `install_id`, `calendar_day` (the client's UTC day), `payload` (the checked projection) and
  `received_day` (the UTC day the service last wrote the row; the service sets it, the client never sends it).
- The cron trigger runs once a day and deletes every row whose `calendar_day` is more than 13 calendar months before
  the run's UTC date. It does nothing else, and it runs whatever `ACCEPTING` says.
- The database ids in `wrangler.toml` are placeholders. Real ids go only in the deploy's working copy, never in a
  commit.
- `workers_dev` is on, so the Worker also answers on its own `workers.dev` address. That address is not rate limited:
  posts sent to it directly skip any rule on the site in front.

Tests: `pnpm test:aggregate` from the repository root.

## Recovery: a junk fill

Use this when the table fills with rows that should not be kept (a flood of junk posts, for example). Run every
command from `services/aggregate/`, with `<database>` the database name from `wrangler.toml`. For the preview
service, add `--env preview` to each `wrangler` command and use the preview database name.

Any deploy resets `ACCEPTING` to the value that deploy gives (the committed value is `"false"`). So a deploy made
during a flood carries `--var ACCEPTING:false`, and only the reopen step below carries `--var ACCEPTING:true`.

1. Close the service. Deploy the head that is deployed now, with the switch off:

   ```sh
   npx wrangler@4.116.0 deploy --var ACCEPTING:false
   ```

   Or set `ACCEPTING` to `false` on the Worker in the Cloudflare dashboard. From here every post gets 503, and the
   clients keep their snapshots for a later day.
   For about a second after deployment, the old version can still accept a post.

2. Find the received days of the fill, and count the rows on each:

   ```sh
   npx wrangler@4.116.0 d1 execute <database> --remote --command "SELECT received_day, COUNT(*) AS rows FROM daily_payloads GROUP BY received_day ORDER BY received_day"
   ```

3. Count the rows you will delete, naming each day of the fill:

   ```sh
   npx wrangler@4.116.0 d1 execute <database> --remote --command "SELECT COUNT(*) AS rows FROM daily_payloads WHERE received_day IN ('<YYYY-MM-DD>', '<YYYY-MM-DD>')"
   ```

4. Delete those rows. The result's `changes` must equal the count from step 3:

   ```sh
   npx wrangler@4.116.0 d1 execute <database> --remote --command "DELETE FROM daily_payloads WHERE received_day IN ('<YYYY-MM-DD>', '<YYYY-MM-DD>')"
   ```

5. Confirm the count. Step 3's command must now give 0, and step 2's command must show every other day unchanged.

6. Reopen the service, deploying the same head with the switch on:

   ```sh
   npx wrangler@4.116.0 deploy --var ACCEPTING:true
   ```

   Or set `ACCEPTING` back to `true` in the dashboard.

A delete by received day also removes good rows written on those days. Their clients do not send them again, so
those days are lost for those installs; the 13-month delete is not affected.

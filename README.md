<p align="center">
  <a href="https://aiplanaudit.app/"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/mark.svg" width="52" height="52" alt="Stravica mark"></a>
</p>

<h1 align="center">AI Plan Audit</h1>

<p align="center">A free command-line tool for AI coding usage: tokens, API-equivalent costs and reported quota use, with receipts.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/aiplanaudit"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/button-install-dark.png"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/button-install-light.png" width="220" height="52" alt="Install"></picture></a>
  <a href="https://aiplanaudit.app/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/button-site-dark.png"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/button-site-light.png" width="220" height="52" alt="Visit the site"></picture></a>
</p>

## Quick start

Install AI Plan Audit from npm.

```text
npm install -g aiplanaudit
aiplanaudit --help
```

First, run `aiplanaudit report --by week` to see tokens and API-equivalent cost by week. It scans your local usage first.

```text
aiplanaudit report --by week
```

These figures are a made-up sample.

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/terminal-sample-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/terminal-sample-light.svg" width="1032" alt="The output of aiplanaudit report --by week shows weekly tokens and API-equivalent cost from a made-up sample."></picture>

<details>
<summary>Sample output as text</summary>

```text
Group           Input     Output   Cache read   Write 5m   Write 1h  Idle gaps  Cursor billed   Miss cost  API equivalent
2026-10-26    516,480  1,208,370  110,622,986  2,417,829    325,823         13              -   $9.463206      $47.053735
2026-11-02  1,710,721  3,947,653  376,199,980  7,778,512  1,071,033         12              -  $32.174016     $163.193044
2026-11-09    646,320  2,696,228  265,199,645  5,766,657    777,203         17              -  $23.014968     $118.011157
2026-11-16  1,636,089  3,001,796  276,227,353  5,827,194    792,206         19              -  $27.702674     $138.427225
2026-11-23    384,485    773,503   62,736,712  1,528,809    198,850         10              -   $5.623932      $26.881928
Claude, Codex held from 2026-10-28 on this machine; 0 unknown event types (see doctor); prices 2026-11-14 snapshot p-0002
receipt r-91c47456c05b6d0f342095cb
```

</details>

<sub>Requires Node 22.15 or later. Windows: tested in CI, not yet on a real machine.</sub>

## What it shows

See your AI coding usage with receipts.

<table>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-report-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-report-light.svg" width="48" height="48" alt="Tokens and API-equivalent cost"></picture><br>
<strong>Tokens and API-equivalent cost</strong><br>
Group reports by day, week, month, model, session or project.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-quota-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-quota-light.svg" width="48" height="48" alt="Reported quota use"></picture><br>
<strong>Reported quota use</strong><br>
See quota windows exactly as each vendor reported them.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-receipt-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-receipt-light.svg" width="48" height="48" alt="Stored receipts"></picture><br>
<strong>Stored receipts</strong><br>
Reprint any saved receipt or reproduce a report receipt. Report receipts list date coverage, price sources, unpriced models and totals. Saved quota, rate and drift receipts also print their figures. A receipt saved without figures by an older version prints without them until that receipt is made again with figures.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-html-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-html-light.svg" width="48" height="48" alt="Local HTML report"></picture><br>
<strong>Local HTML report</strong><br>
Build a self-contained local HTML report. The HTML report is one local file with no network requests or executable script.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-drift-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-drift-light.svg" width="48" height="48" alt="Weekly rate comparison"></picture><br>
<strong>Weekly rate comparison</strong><br>
See tokens and API cost for each 1% of reported quota use. Compare that rate this week with your personal four-week median.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-tools-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-tools-light.svg" width="48" height="48" alt="Coding tool usage"></picture><br>
<strong>Claude Code, Codex and Cursor</strong><br>
Cursor token counts come from its local log and are not billed figures. A Cursor usage export can add billed figures for the period it covers.
</td>
</tr>
</table>

## How it works

AI Plan Audit reads usage logged on your machine.

1. **Install from npm**<br>
   Use Node 22.15 or later.
2. **Start your usage history**<br>
   Your history begins when `aiplanaudit scan` first stores usage.
3. **Report with a receipt**<br>
   Read tokens and API-equivalent cost by group, with coverage, the dated price snapshot and a receipt id.

## What it reads, keeps and sends

AI Plan Audit stores your Claude Code, Codex and Cursor usage in a local SQLite store.

<table>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-reads-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-reads-light.svg" width="40" height="40" alt="Local usage files"></picture><br>
<strong>Local usage files</strong><br>
It reads local usage files written by supported coding tools.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-store-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-store-light.svg" width="40" height="40" alt="Local usage store"></picture><br>
<strong>Local usage store</strong><br>
It does not save prompt or response text to its store. It never saves credentials to its store or sends them.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-network-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-network-light.svg" width="40" height="40" alt="Network requests"></picture><br>
<strong>Price and update checks</strong><br>
The <code>prices --check</code> command makes network requests when you run it. After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set <code>AIPLANAUDIT_UPDATE_CHECK=off</code> or <code>DO_NOT_TRACK=1</code>.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-settings-dark.svg"><img src="https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-settings-light.svg" width="40" height="40" alt="Statusline settings"></picture><br>
<strong>Claude quota capture</strong><br>
Claude quota comes from the status line hook or <code>quota --fetch</code> when you run it. In a terminal without <code>--yes</code>, <code>statusline install</code> shows the change and asks before writing.
</td>
</tr>
</table>

### Telemetry

Telemetry is on by default and starts sending on a later run, after you have seen the first-run notice. Telemetry has at most one send run per UTC day, posting one aggregate snapshot for each UTC day: today's and any kept ones, oldest first. To stop telemetry, run `aiplanaudit telemetry off`, or set `AIPLANAUDIT_TELEMETRY=off` or `DO_NOT_TRACK=1`. `aiplanaudit telemetry show` prints exactly what the next send run would post, without sending it.

## Remove the tool and its data

1. If you installed the Claude status line hook, run `aiplanaudit statusline remove` first. It needs the installed command.
2. Run `aiplanaudit sources` to find the store, then delete the data folder that holds it. Deleting this folder permanently deletes your stored usage history and receipts. If you set `AIPLANAUDIT_HOME` and used `quota --fetch`, also delete the empty `claude-usage` folder that command creates in the default data folder.
3. Run `npm uninstall -g aiplanaudit` last to remove the command.

## Docs

- [Privacy](https://github.com/Stravica/ai-plan-audit/blob/HEAD/docs/privacy.md): What your store, exports and telemetry contain.
- [Data sources](https://github.com/Stravica/ai-plan-audit/blob/HEAD/docs/data-sources.md): What AI Plan Audit reads and keeps.
- [Reference](https://github.com/Stravica/ai-plan-audit/blob/HEAD/docs/reference.md): Commands, setup and technical details.

## Report a problem

Report problems on the [issues page](https://github.com/Stravica/ai-plan-audit/issues). The page is public, so leave out anything you want to keep to yourself.

## More on the site

[Visit the AI Plan Audit site](https://aiplanaudit.app/)

## Licence

[Made by Stravica](https://stravica.ai)

AI Plan Audit uses the MIT licence.

Thank you for your interest, but AI Plan Audit does not accept contributions.

[Read the licence](https://github.com/Stravica/ai-plan-audit/blob/HEAD/LICENSE)

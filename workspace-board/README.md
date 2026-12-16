# Workspace Board

## Features

Open **Workspace Board** in the right sidebar to review local and paired workspaces. Machine totals include permanent checkouts. Use **Show permanent** to reveal them. The board groups workspaces by Waiting, Stopped, Done and Running. Each row shows the reason, next step, terminal signal, PR and minutes since last output. The timestamp is UTC. A dash means no value is available.

Click a row to focus the relevant terminal or open its workspace. The status bar counts waiting and stopped workspaces. Click it, choose **Refresh Workspace Board** or press **Refresh** to start a full scan. Source failures and list limits appear above the groups.

## Read-only behavior

The worker reads Orca workspace and live agent screen data, local directories, GitHub PR metadata and optionally ledger files. It keeps results in memory. Only a row click can change the active workspace or terminal. Local navigation uses the Host API. Paired navigation uses the selected environment's terminal switch or worktree activation.

The board never sends input, starts agents, closes or renames workspaces, or executes suggestions. **Copy** writes the suggested command to your clipboard. If the frame blocks both clipboard methods, press ⌘C or Ctrl+C on the selected text. Check the command before pasting it into a shell.

## Classification

The first matching rule wins. The terminal and PR columns remain independent.

| Rule | Evidence | Result and next step |
| --- | --- | --- |
| R0 | Main checkout, then missing local folder | Permanent, or Done and remove the stale listing |
| R1 | Resume prompt, approval, usage limit, five-hour pause, then custom patterns | Waiting for a choice or approval, or Stopped until you switch accounts or wait |
| R2 | Working, then blocked or waiting | Running, or Waiting for terminal input |
| R3 | Matching open PR | Billing issue, merge conflict or failed CI means Stopped. Pending CI means Running. Passing CI or no checks means Waiting for review. Missing detail means fetch failed. |
| R3 | Merged or closed PR | Done. Check unmerged work before cleanup. |
| R4 | Closure marker, then recent ledger | Done or Running |
| R5 | Live agent with a running terminal screen | Stopped awaiting instructions or a report |
| R6 | Old ledger, failed source or no evidence | Stopped. Inspect the last line, refresh a failed source or review output history. |

## Settings

Use plugin settings in Orca. Array and object fields take JSON text.

| Key | Default | Purpose |
| --- | --- | --- |
| `environments` | `[]` | Discover omitted hosts automatically, or specify names such as `["dev-box"]`. Local is always included. Names can contain spaces and parentheses. Blank JSON settings use their defaults. |
| `sshHosts` | `{}` | Map a paired environment to a trusted SSH alias, e.g. `{"dev-box":"dev-ssh"}`. |
| `ledgerPath` | empty | Opt in with an absolute or home-relative path such as `~/notes/<name>/ledger.md`. Use a dedicated trusted directory. |
| `ledgerName` | `^(.+)$` | First regex capture from the folder name. For example `^(.+)-coord$` extracts topic from topic-coord. Use letters, digits, dots, underscores or hyphens. |
| `ledgerClosed` | empty | Multiline regex over the last eight nonempty lines. `^Closed$` matches any complete line. |
| `freshHours` | 2 | Treat updates within this many hours as recent, including the boundary. |
| `patterns` | `[]` | Up to 20 rules, e.g. `[{"pattern":"HOLD-XYZ","state":"Waiting","reason":"Hold","next":"Ask"}]`. States are Waiting and Stopped. |
| `cleanup` | empty | Copy-only template such as `tidy <name>`. Use simple command words and a final standalone placeholder for the quoted folder name. |
| `interval` | 300 | Seconds after a full scan finishes, minimum 30. |
| `limit` | 100 | Workspaces per machine, up to 1000. |

## Installation

Use Orca Desktop with Host API 1.7 or later, the Orca CLI and an authenticated GitHub CLI on the worker's PATH. From the repository root run `orca plugin dev load ./workspace-board --json` and review the trusted worker permissions. For remote ledgers configure a known SSH host with noninteractive access and Python 3. The fixed reader receives path data on stdin. SSH prompts, host enrollment and forwarding are disabled.

To run one full scan without loading the plugin, use Node 24 or later from the repository root.

```sh
node workspace-board/once.mjs
```

Optionally pass a private JSON file path as the first argument with the settings above. Keep that file outside the repository. The script prints anonymized machine, state, rule and failure counts. It does not navigate or copy.

## Limitations

- Only PRs from the same head repository and branch qualify. Output more than two hours after merge or closure suggests branch reuse. The PR stays visible but no longer marks the workspace Done.
- Successful repository lookups are cached by path until the worker restarts. Restart it after changing a remote.
- Agent events settle for 500 ms and refresh only Orca data. Other evidence is reused for unchanged workspaces until a full scan. New or changed workspaces show “Not checked yet” in the PR column until then. Use Refresh to check sooner. A CLI call times out after 20 seconds, or 60 seconds for workspace and PR lists.
- Main checkouts are always Permanent, so the board skips their PR and ledger reads and leaves their PR column blank.
- Each repository contributes the latest 300 PRs. Open PRs take precedence over merged and closed ones, then newest update and highest number. A paired repository needs one unambiguous local match. Failed Actions annotations can hide billing issues. The board retains known failures.
- Screens are limited to the last 40 lines. Ledgers use the last 64 KiB and up to eight nonempty lines. Each line is capped at 500 characters. The last ledger line may be visible in the panel. Keep sensitive information out of ledgers.
- Screen prompts and running terminal status are heuristics. Use trusted, inexpensive regular expressions of at most 200 characters. Complex patterns can delay a scan. Check the workspace before cleanup.

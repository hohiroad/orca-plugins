# Workspace Board

## Features

The sidebar UI is in Japanese. Open **ワークスペース一覧** to see, at the top, how many workspaces wait for you (**件があなた待ち**). Each of them is a card that says what is asked of you (choose how to resume, approve, answer, decide on a merge), the work's title and the agent's last words. Prompts on the screen come first.

The title is the workspace comment in Orca, else the agent's task title or conversation name; titles that only name a worker step are skipped. The last words are Orca's last assistant message, or, when Orca has none, the last paragraph the agent printed on a Claude Code screen. They keep the first two sentences, up to 160 characters, and show two lines; hover to read the rest.

Below the cards, **止まっている** (stopped) shows one folded line per cause with its count and next step. **見なくてよい** (no need to look) folds the workspaces a coordinator is watching, the running ones, the ones you can clean up and the permanent checkouts. A workspace is left to its coordinator when Orca lists a parent workspace that is itself running or waiting for you, and no prompt is open on its own screen. Read failures fold into one line at the bottom; failures that leave the whole board unread stay at the top.

Click a card or a row to focus its terminal or open the workspace. The board prefers a matching screen, then a waiting agent, a running screen and finally the first live agent. A paired workspace without a terminal uses worktree activation. **詳細** reveals the reason, next step, terminal signal, PR, age and any copy action. Times are local.

The status bar counts the workspaces waiting for you and shows stopped workspaces when present. Click it, choose **Workspace Board を更新** or press **更新** for a full scan.

## Read-only behavior

The worker reads Orca workspace and live agent screen data, local directories, GitHub PR metadata and optionally ledger files. It keeps results in memory. Only a row click can change the active workspace or terminal. Local navigation uses the Host API. Paired navigation uses the selected environment's terminal switch or worktree activation.

The board never sends input, starts agents, closes or renames workspaces, or executes suggestions. **コピー** writes the suggested command to your clipboard. If the frame blocks both clipboard methods, press ⌘C or Ctrl+C on the selected text. Check the command before pasting it into a shell.

## Classification

The first matching rule wins. Working agents ignore built-in and custom Stopped patterns but still match Waiting prompts. The terminal and PR columns remain independent.

| Rule | Evidence | Result and next step |
| --- | --- | --- |
| R0 | Main checkout, then missing local folder | Permanent, or Done and remove the stale listing |
| R1 | Resume prompt, approval, usage limit, five-hour pause, then custom patterns | Waiting for a choice or approval, or Stopped until you switch accounts or wait |
| R2 | Working, then blocked or waiting | Running, or Waiting for terminal input |
| R3 | Matching open PR | Billing issue, merge conflict or failed CI means Stopped. Pending CI means Running. Passing CI or no checks means Waiting for review. Missing detail means fetch failed. |
| R3 | Merged or closed PR | Done. Check unmerged work before cleanup. With output more than two hours after the merge or closure, Stopped instead: check whether work continued before cleaning up. |
| R3 | PR list or PR that cannot be read | Stopped as fetch failed, before the ledger rules, so no cleanup is offered. |
| R4 | Closure marker, then recent ledger | Done or Running |
| R5 | Live agent with a running terminal screen | Stopped awaiting instructions or a report |
| R6 | Old ledger, failed source or no evidence | Stopped. Inspect the last line, refresh a failed source or review output history. |

## Settings

Use plugin settings in Orca. Array and object fields take JSON text.

| Key | Default | Purpose |
| --- | --- | --- |
| `environments` | `[]` | Discover omitted hosts automatically, or specify names such as `["dev-box"]`. Local is always included. Names can contain spaces and parentheses, but not ` · `, which the board uses to separate the machine from the message. Blank JSON settings use their defaults. |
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

Optionally pass a private JSON file path as the first argument with the settings above. Keep that file outside the repository. The script prints anonymized per-machine state and rule counts, and the total failure and note counts. It omits assistant messages and does not navigate or copy.

## Limitations

- Only PRs from the same head repository and branch qualify. Output more than two hours after merge or closure suggests branch reuse. The PR stays visible but no longer marks the workspace Done, and the board offers no cleanup command for it.
- Successful local repository lookups are cached by path, worktree ID and repository name until the worker restarts. Restart it after changing a remote.
- Agent events settle for 500 ms and refresh only workspace and terminal data. Other evidence is reused for unchanged workspaces until a full scan. New or changed workspaces show “未確認” in the PR column until then. Use **更新** to check sooner. A CLI call times out after 20 seconds, or 60 seconds for workspace and PR lists.
- Main checkouts are always Permanent, so the board skips their PR and ledger reads and leaves their PR column blank.
- Each repository contributes the latest 300 PRs. Open PRs take precedence over merged and closed ones, then newest update and highest number. Full scans match each paired workspace’s repository ID against that environment’s Orca repository list. Missing matches and identities outside github.com/owner/name show a PR lookup failure. Failed Actions annotations can hide billing issues. The board retains known failures.
- Screens are limited to the last 40 lines, so a long final reply may show only its end. Last words appear only on the cards. Ledgers use the last 64 KiB and up to eight nonempty lines. Each line is capped at 500 characters (UTF-16 code units). A longer line, or fewer than eight lines in the last 64 KiB of a larger file, never marks the work closed. The last ledger line may be visible in the panel. Keep sensitive information out of ledgers.
- Screen prompts and running terminal status are heuristics. Use trusted, inexpensive regular expressions of at most 200 characters. Complex patterns can delay a scan. Check the workspace before cleanup.

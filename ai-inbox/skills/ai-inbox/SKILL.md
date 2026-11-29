---
name: ai-inbox
description: >-
  Leave handoff notes, review requests, blockers, or completion summaries in the user's Orca
  AI Inbox right-sidebar panel (works from both local and remote workspaces). Use when an AI
  agent needs to notify the user asynchronously, record a decision or follow-up item, or leave
  a clickable pointer to a workspace/file without interrupting their current flow.
---

# Orca AI Inbox

Use `orca-inbox-send` to pin structured notes into the user's **AI Inbox** sidebar panel in Orca Desktop.

## When to send a note

- **Blocker (`--level blocker`)**: You are blocked on a human decision, missing credential, or destructive migration approval.
- **Review / Question (`--level warn`)**: Work is ready for review, or there is a non-trivial trade-off the user should inspect.
- **Done (`--level done`)**: A long-running task finished and has a concise summary or file to inspect.
- **Info (`--level info`)**: Useful context or a follow-up reminder.

Keep titles short (under 80 chars) and put details, commands, or checklists in `--body`.

## Commands

Standard note (uses `ORCA_INBOX_URL` HTTP Push if configured, otherwise appends to `~/.orca/ai-inbox.jsonl` for local watch or SSH Pull):

```bash
orca-inbox-send \
  --level warn \
  --title "DB migration needs review" \
  --body "Added NOT NULL column to users. Please confirm default value before applying." \
  --file-path db/schema.sql \
  --tags db,review
```

Long Markdown body from stdin (avoids shell quoting issues):

```bash
orca-inbox-send --level done --title "Refactor complete" --body-stdin < summary.md
```

Zero-network terminal marker mode (for CLI agents inside an Orca terminal when no SSH Pull or HTTP tunnel is configured):

```bash
orca-inbox-send --marker --level warn --title "Ready for review" --body "All 42 tests passed."
```

## Notes

- `cwd`, Git `branch`, `workspace`, and `host` are auto-detected so clicking **Jump** in Orca opens the exact local or remote workspace.
- Pass `--file-path <relative/path>` whenever a specific file should open with one click (**Open File**).
- Pass `--key <stable-id>` if you update the same status repeatedly so the note updates in place instead of creating duplicates.

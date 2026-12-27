---
name: ai-inbox
description: >-
  Read and write handoff notes, review requests, blockers, or completion summaries in the user's
  Orca AI Inbox right-sidebar panel (works from both local and remote workspaces). Use before
  repeating reminders or status updates to check what the user has already seen, or to leave a
  clickable pointer to a workspace/file without interrupting their current flow.
---

# Orca AI Inbox

Use `orca-inbox-list` to check what is already in the user's **AI Inbox** and `orca-inbox-send` to pin structured notes into it.

## Rule: Check Before Repeating Yourself

Before reminding the user about a blocker, review item, or follow-up (either in chat or via `orca-inbox-send`):

1. Run `orca-inbox-list --json` (defaults to the current workspace/branch, or pass `--all-workspaces`).
2. Respect the existing state:
   - **`UNREAD` / `PINNED`**: Already visible in the sidebar. Do **not** repeat the same reminder. If there is genuinely new progress, update it in place using the same `--key`.
   - **`READ`**: The user has already seen it (it may still be open: `"read": false` in `--json`), or it needed no action (`"unseen": "note"`: never opened), or it was closed with your answer not opened yet (`"unseen": "reply"`). Do **not** re-notify unless new facts require action (pass `--reopen` only if the user truly needs to look again).
   - **`ARCHIVED`**: The user dismissed it. Do **not** bring it up again unless the user explicitly asks.

## Reading Existing Notes

```bash
# Current workspace (unread, read, pinned, and archived)
orca-inbox-list

# Search across all workspaces in JSON
orca-inbox-list --all-workspaces --q "migration" --json
```

Environment variables supported by `orca-inbox-list`:
- `ORCA_INBOX_URL` (e.g. `http://127.0.0.1:39421/notes`) + optional `ORCA_INBOX_TOKEN`
- `ORCA_INBOX_STATE_FILE` (defaults to `~/.orca/ai-inbox-state.json`; on WSL, point to `/mnt/c/Users/<user>/.orca/ai-inbox-state.json` to read live read/archived state from Windows Orca Desktop)

## Sending Notes

- **Blocker (`--level blocker`)**: Blocked on a human decision, missing credential, or destructive approval.
- **Review / Question (`--level warn`)**: Ready for review, or a non-trivial trade-off needs inspection.
- **Done (`--level done`)**: Long-running task finished. A done note arrives **already read** (a closed item: it is not in the user's Open list, is not counted as unread and raises no notification). Add `--reopen` if the user should still look at the summary or file.
- **Info (`--level info`)**: Useful context or follow-up reminder.

- **No action needed (`--read`)**: Any level; the note arrives already read, or marks the matching `--key` note read. It never makes a note unread, and `--reopen` wins over it. A note whose latest answer the user has not seen stays unread.

Say what the user would approve with `--approval`:
- `pr`: the pull request the note links to. The button approves it on GitHub as the user, then sends you `approved`. When it cannot (your user opened the pull request, or `gh` is not signed in there), you get only `approved`, so check GitHub (`gh pr view --json reviewDecision`) if you need the review itself. Link to exactly that one pull request, push before you send, and answer in the thread after any later push: the button is off while there are commits newer than your last word.
- `content`: what the note says (a design, a plan). The button only sends you `approved`.
- `none`: nothing to approve, such as a question that needs an answer in words, or a step the user must do. No button is shown.

Keep titles short (under 80 chars) and put details or checklists in `--body`. Always pass a stable `--key` for recurring topics so updates merge cleanly in place.

```bash
orca-inbox-send \
  --key db-migration-users \
  --level warn \
  --title "DB migration needs review" \
  --body "Added NOT NULL column to users. Please confirm default value before applying." \
  --file-path db/schema.sql \
  --tags db,review
```

Long Markdown body from stdin:

```bash
orca-inbox-send --key refactor-summary --level done --reopen --title "Refactor complete" --body-stdin < summary.md  # done, but ask the user to read it
```

Zero-network terminal marker mode (CLI agents inside an Orca terminal):

```bash
orca-inbox-send --marker --key tests-green --level info --title "Ready for review" --body "All 42 tests passed."
```

## Replies From the Inbox

The user can answer a note from the panel. The answer is typed into the terminal that sent the note (`ORCA_TERMINAL_HANDLE`, or `--terminal`) as one line:

```
[AI Inbox reply key=<your --key> id=<note id>] <the user's answer> (answer in the inbox: orca-inbox-reply --id <note id> --body-stdin)
```

`key=` is present only when the note had a `--key`. Treat that line as the user's answer to that note; line breaks the user typed arrive as spaces.

Answer in the note's thread (not with a new note), so the question and answer stay together:

```bash
orca-inbox-reply --id <note id> --body "Done: switched to Postgres."
orca-inbox-reply --key <your --key> --body-stdin < answer.md   # Markdown, code blocks render
```

The answer marks the note unread and notifies the user; it does not change the note's level, title or body (send an updated note with `orca-inbox-send --key` for that). It uses the same `ORCA_INBOX_URL` / token / JSONL fallback as `orca-inbox-send`. A 404 means the user's Orca has no such note: do not retry with the same id.

## Notes

- `cwd`, Git `branch`, `workspace`, `host`, and `ORCA_TERMINAL_HANDLE` are auto-detected so clicking **Jump** in Orca switches directly to the local, WSL, or remote workspace/terminal.
- Inside an Orca terminal, `orca-inbox-send` also records the terminal's title (or pass `--terminal-title`). If Orca recreates your terminal under a new handle, the user can still reply: the panel suggests the new terminal with that title in the same workspace, and the user picks it before sending, so you do not need to resend the note.
- If the plugin suppresses a duplicate or already-read note, `POST /notes` returns `suppressed_read`, `suppressed_archived`, or `deduplicated`—treat that as confirmation not to repeat the reminder.

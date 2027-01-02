# AI Inbox — Orca Plugin

Keep handoff notes, review requests, and blocked-agent alerts from **local and remote AI agents** pinned in Orca's right sidebar and status bar.

Requires the **Orca desktop app 1.4.291 or later** (the panel is an HTML frame that keeps its page while hidden).

See [docs/architecture-diagram.html](./docs/architecture-diagram.html) for an interactive architecture diagram.

## Features (Hybrid Architecture)

1. **Right-Sidebar Panel (`AI Inbox`) + Status Bar Badge**
   - Open / All / Pinned / Archived tabs, search, host filter (`local`, `ssh:...`, `runtime:...`), and [labels](#pull-request-labels) that show what each pull request is about.
   - The panel is an HTML page in Orca's isolated plugin frame, so it runs in the **Orca desktop app**. Orca opened in a web browser (`orca serve`) cannot load its script and shows a short notice instead. See [The Panel Frame](#the-panel-frame).
   - Clicking **Jump** opens the exact local or remote workspace (`workspace.open`) or focuses its terminal (`terminal.focus`).
   - Clicking **Open File** jumps straight to the referenced file (`editor.open`).
   - Bottom status bar badge updates live with unread & blocker counts; click it to sync immediately.
   - The list shows each note as one row: state, workspace, title, and the newest reply (or the start of the body) on one line. Click a row to open the note in place; one note is open at a time. Opening a note marks it seen, and it stays in the Open tab, in its place. An answer that arrives while you have the note open counts as unread until you fold the note or reply; if a tab or filter hid the note, it stays unread. **✓** and **✕** appear on a folded row when you point at it or reach it with the keyboard.
   - The **Open** tab lists every note until you close it: **✓** closes it and leaves it in All, **✕** moves it to the archive, and either button pressed again puts it back in Open. An agent's answer also reopens a closed note. A note that needs no action (`done` or `--read`) is not listed in Open, unless it was sent with `--reopen`; find it in All, where a hollow dot marks it until you have looked at it. An agent's answer keeps a `done` note in Open too. **Done を閉じる** closes every `done` note the list shows at once, without marking any as seen: in All they keep **↩ 返信あり** or a hollow dot until you open them. The note you are reading stays in the list until you fold it or open another, even when its sender or **Done を閉じる** closes it meanwhile.
   - What you have not seen is bold. A filled dot is an unread note; **↩ 返信あり** is a note with an agent's answer you have not seen; a hollow dot is a note that its sender (`done` or `--read`) or **Done を閉じる** closed before you opened it. Closed notes are not counted in the unread badge. **Mark all read** clears all three. Open notes stay open.
   - An open note that carries a terminal id has a reply box, which stays at the bottom of the panel while the note is on screen. A reply types your answer into that terminal (local via `terminal.sendText`, paired environments via `orca terminal send --environment`) and presses Enter. In the reply box, Enter sends and Shift+Enter inserts a line break; the Enter that confirms Japanese (or any IME) input never sends, and an empty or whitespace-only reply is not sent. **Send** sends too. **Approve** sends `approved` in one click; it is hidden (its place stays empty) while the box holds text, and absent on agent alerts, whose agent may be waiting at a terminal prompt, and it stays off after your approval until the agent answers in the thread. The sender chooses whether it approves a pull request on GitHub too, only what the note says, or is not shown; see [Asking for Approval](#asking-for-approval). The destination workspace and terminal are shown on one line under the box before you send (point at it for the full text and the terminal id), and each sent reply is added to the note's thread (the sender name comes from **Reply Author Label**). Turn it off with **Settings → Plugins → AI Inbox → Enable Replies to Agent Terminals**.
   - Each note has a thread under its body: your replies and the agent's answers, oldest first. The newest two always show; with four or more, the others fold behind **N earlier replies**. A long body above a thread folds its middle behind **Show more**: whole blocks only, and the last question (or the last block) stays in sight. Without a thread the body shows in full. Agents answer with `orca-inbox-reply` or `POST /replies`; see [Threads: Answering in the Inbox](#threads-answering-in-the-inbox).
   - Reply types into whatever runs in that terminal, and anyone who can post a note chooses its terminal, so check the destination shown before sending.
   - When the note's terminal has closed (Orca recreated it under a new id, for example after an agent update restarted it), nothing is sent until you pick where the reply goes. The panel lists the terminals open in the note's workspace (on its machine, or on the paired environment), names that workspace and machine, and puts one first marked **suggested**: the only terminal with the title the note's terminal had (`orca-inbox-send` records it as `terminalTitle`), or, for a note without a title or when no terminal has it, the only agent terminal there. Press a terminal to choose it, then send; the worker checks again on send that the terminal you chose is still open there. With no other terminal open it says so and sends nothing; a terminal that cannot be checked (the paired machine does not answer) is never replaced. A note with no terminal says so when opened. After a reply, the note points at the terminal you chose, and a JSONL, SSH or marker line read again does not move it back. Such a line moves a note to another terminal only when it carries a send time (`createdAt`, which `orca-inbox-send` always writes) newer than the last one seen; a line without one is read again on every poll and cannot be ordered, so it never moves a note that already has a terminal.
   - The buttons of an open note come after its text: **Jump** next to **Approve** and **Send**, and a last row with **Open File**, **Details**, read, pin and archive. **Details** shows its short ID and `dedupeKey` (click either to copy the full value), sender, host, branch, tags, and the terminals your replies went to.
2. **Automatic Agent Monitoring (`agent.status.changed` + `terminal.read`)**
   - Automatically surfaces agents that become `blocked` or `waiting` (and optionally `done`) as one line in Japanese that says what is needed: a permission and its target, a usage limit and when it resets, a sign-in, or, for another open menu, only which agent has stopped. Of the screen, only a permission's target and the reset time are quoted. A command is quoted row by row as the terminal shows it ("⏎" between rows, often followed by its description); "…" means the terminal shows more.
   - Nothing is added while the agent is working or signing in, or when the screen shows no known question. Such a screen is read once more after 45 seconds; one still signing in is then reported.
   - Each terminal keeps one note per state. A new request, such as another edit of the same file, reopens that note and notifies again; the same request seen again within two minutes does not.
   - Extracts inline `[[ORCA_NOTE:{...}]]` markers emitted in local or SSH terminals—no extra network setup required.
3. **Explicit Remote & Local Delivery (HTTP Push + Local JSONL + SSH Pull)**
   - **Local JSONL Watch**: Watches `~/.orca/ai-inbox.jsonl` on your desktop machine.
   - **HTTP Push & Read-Back API**: Lightweight HTTP endpoint in the worker (`POST /notes` to submit, `POST /replies` to answer in a note's thread, `GET /notes` to inspect existing notes; `http://127.0.0.1:39421/notes` by default; pair with SSH RemoteForward `-R 39421:127.0.0.1:39421` or bind to a Tailscale IP with a Bearer token).
   - **SSH Pull**: Periodically reads `~/.orca/ai-inbox.jsonl` from configured SSH hosts (`Settings → Plugins → AI Inbox → Remote SSH Pull Targets`).
   - **Smart Workspace Matching & Paired Jump**: Automatically matches incoming notes across local, WSL (`\\wsl.localhost\...` ↔ `/home/...`), and paired Orca servers (`discoverPairedEnvironments`) so **Jump** switches directly to the right workspace/terminal.
4. **AI Self-Awareness & Repeat-Reminder Suppression**
   - Exports a read-only state snapshot (`~/.orca/ai-inbox-state.json`, including `read`, `pinned`, and `archived` flags) alongside `GET /notes`.
   - `bin/orca-inbox-list` lets any AI agent check what is already in the inbox before speaking up.
   - The store suppresses duplicate titles within the same workspace and never resurfaces already-read or archived notes unless `--reopen` is explicitly requested.
   - A sender can say a note needs no action: `--read` (HTTP/JSONL field `read: true`) creates it already read, or marks a matching note read. It never makes a note unread; `--reopen` wins. See [Notes That Need No Action](#notes-that-need-no-action).
5. **Multi-Desktop Bidirectional Sync (`POST /sync`)**
   - Sync notes and read/pinned/archived/deleted states bidirectionally between multiple Orca Desktop instances (e.g., Windows ↔ macOS over Tailscale) using LWW merge + deletion tombstones.
   - Configure **Settings → Plugins → AI Inbox → Orca Desktop Sync Peers** (e.g., `http://100.64.0.10:39421`) and set a shared `HTTP Bearer Token` on both machines. Whoever holds the token is trusted with your notes and threads: a peer can mark notes read and hide replies by listing them as dropped. Without a token, any local process that can reach `127.0.0.1` has the same power.

## Loading in Orca Desktop (Local Machine)

On the machine running the Orca Desktop app (from the repository root, or replace `./ai-inbox` with `.` inside this folder):

```bash
# 1. Validate the plugin
orca plugin validate ./ai-inbox --json

# 2. Run Orca's worker tests and checks (the panel's tests are the Node tests below)
orca plugin test ./ai-inbox --json
orca plugin check ./ai-inbox --json

# 3. Load as a development plugin (first run prints the capabilities & --approve fingerprint)
orca plugin dev load ./ai-inbox --json
# Review the printed capabilities, then re-run with the --approve <fingerprint> Orca printed.

# 4. Open the right-sidebar panel
orca plugin open local.ai-inbox --panel inbox --json
```

## Sending Notes from AI Agents (Local or Remote)

Install or symlink `bin/orca-inbox-send`, `bin/orca-inbox-reply` and `bin/orca-inbox-list` into your `PATH` on local and remote hosts:

```bash
chmod +x ai-inbox/bin/orca-inbox-send ai-inbox/bin/orca-inbox-reply ai-inbox/bin/orca-inbox-list
ln -sf "$(pwd)/ai-inbox/bin/orca-inbox-send" ~/.local/bin/orca-inbox-send
ln -sf "$(pwd)/ai-inbox/bin/orca-inbox-reply" ~/.local/bin/orca-inbox-reply
ln -sf "$(pwd)/ai-inbox/bin/orca-inbox-list" ~/.local/bin/orca-inbox-list
```

Before repeating a reminder, AI agents can inspect existing unread/read/archived notes:

```bash
orca-inbox-list --json
```

### Option A: SSH Pull (zero port forwarding)
1. In Orca Desktop: **Settings → Plugins → AI Inbox → Remote SSH Pull Targets**, add your SSH host alias (e.g. `dev-box`, one per line).
2. On the remote host, any AI (CLI or Chat) runs:
   ```bash
   orca-inbox-send --level warn --title "Migration review" --body "Please check users table." --file-path db/schema.sql
   ```
   This appends to `~/.orca/ai-inbox.jsonl` on the remote host, and your local Orca worker pulls it automatically.

### Option B: HTTP Push (instant delivery over SSH `-R` or Tailscale)
1. Forward port `39421` via SSH (`RemoteForward 39421 127.0.0.1:39421`) or bind `httpHost` to your Tailscale IP and set `httpToken`.
2. Export `ORCA_INBOX_URL=http://127.0.0.1:39421/notes` (and `ORCA_INBOX_TOKEN=...` if configured) on the remote host.
3. Run `orca-inbox-send ...` — if HTTP is unreachable, it automatically falls back to `~/.orca/ai-inbox.jsonl`.

### Option C: Zero-Network Terminal Marker (CLI agents)
```bash
orca-inbox-send --marker --level info --title "Tests green" --body "All 42 specs passed."
```

### Asking for Approval

`--approval` (or `"approval"` in the HTTP/JSONL body) says what the note's Approve button is for:

| Value | Button | Pressing it |
| --- | --- | --- |
| `pr` | **PRをApprove** | approves the linked pull request on GitHub, then sends `approved` |
| `content` | **内容をApprove** | sends `approved`; GitHub is not touched, whatever the note links to |
| `none` | no button | |
| not given | as `pr` when the note links to exactly one pull request, else a plain **Approve** | |

```bash
orca-inbox-send --approval pr --level warn --title "Merge the login fix?" --body "https://github.com/example/app/pull/7"
orca-inbox-send --approval content --level warn --title "Is this design OK?" --body-stdin < design.md
orca-inbox-send --approval none --level warn --title "Which region should we use?"
```

A note sent again with another value takes it; without one it keeps the one it had.

### Pull Request Labels

A note whose title, body and the agent's answers link to exactly one GitHub pull request shows that pull request's labels in the list, whatever the note asks for. Above the list, each label has a button with its number of notes; press it to see only those, and again to see all. Senders do nothing for this, and notes already in the inbox get their labels too.

**Settings → Plugins → AI Inbox → Pull Request Labels to Show** says which GitHub labels to show, under which name and in which order, one per line; the others are left out, and lines with the same name make one group:

```
frontend=UI
backend=API
infra=Infra
```

The labels are read through the GitHub CLI (`gh`) on this machine, so a repository that its account cannot see shows none. They are read when a note arrives, and about every 5 minutes while it is open or GitHub has not answered; until GitHub answers again, the last labels stay. A text too long to be kept whole may have lost a link, so such a note shows none, unless it was sent with `--approval pr`. The note you are reading stays in the list when its labels change. Empty the setting to turn this off; nothing is then asked of GitHub.

### Approving a Pull Request

When a note asks to approve a pull request, and its title, body and the agent's answers link to exactly one, opening the note asks GitHub about it, through the GitHub CLI (`gh`) on this machine. If you can approve it, the button reads **PRをApprove**, and a line above the reply text names the pull request, its commit and the account that approves. Pressing it approves that commit on GitHub, and then sends `approved` to the agent.

- Nothing is sent to the agent when GitHub does not take the approval; the panel says why.
- The approval is for what the sender told you about. If the pull request got a commit after the sender last wrote (the note, an update of it, or an answer in the thread), the button is off and the panel says so, until the sender writes something new there, or sends the note again with `--reopen`; the same text sent again without it does not count. A line in a JSONL file or a marker without `createdAt` does not say when it was written, so its note counts as older than any commit. A push is dated by its commit and by the commit's first check suite, less a minute for GitHub to notice it. A commit made before the note and pushed after it is therefore missed when the push started no checks, and so is a push that puts an older commit back. A change of the pull request's base branch is not noticed.
- The button falls back to a plain **Approve**, which only sends `approved`, and the panel says why, when the pull request is closed, already approved by you at this commit, or your own (GitHub refuses that), when `gh` is missing, not signed in, or gets no answer, and when a note sent with `--approval pr` does not link to exactly one. A text too long to be kept whole may have lost a link, so such a note is treated as a pull request only with `--approval pr`.
- Anyone who can post a note chooses the link, so check the pull request named before pressing.
- To keep Approve from touching GitHub, turn off **Settings → Plugins → AI Inbox → Approve Pull Requests on GitHub**. `GH_PATH` names another `gh` to run.

### Notes That Need No Action

```bash
orca-inbox-send --read --title "Cache warmed" --body "Nothing to do."      # arrives already read
orca-inbox-send --key nightly --level done --title "Nightly build passed"  # done implies read
orca-inbox-send --key nightly --level done --reopen --title "Nightly build passed, see warnings"  # stays unread
```

- `--read` (or `"read": true` in the HTTP/JSONL body) creates the note already read (closed). If a matching note already exists (same id or `--key`, or the same title in the same workspace), it is closed too; if the text or level changed, it has a hollow dot in All until you have looked at it. It is never made unread this way.
- `--level done` implies read: a note sent or moved to `done` is a closed item. Add `--reopen` to make the user look at it.
- `--reopen` always wins over `--read` and `done`: the note ends up unread.
- A note with an answer the user has not seen stays unread through `--read` and `done`, so answering and then sending `done` does not hide the answer.
- These rules apply to notes a sender delivers: `orca-inbox-send`, `POST /notes`, the JSONL files (local and SSH pull), and terminal markers. The panel's own "Task finished" alerts (**Auto-Capture Completed Agents**) and notes you add by hand stay unread as before.
- A note that arrives already read raises no desktop notification and does not count in the unread badge or `orca-inbox-list --status unread`.
- A new text or level makes an open note you had seen unread again, without a notification. The same text sent again does not, and neither does an old line read again. To `orca-inbox-list`, a note you have seen is `READ`, open or not; `read` in its `--json` means closed.
- JSONL files, SSH pull and terminal output are read again on every sync. Each note remembers the newest send time (`createdAt`, which `orca-inbox-send` always sets) it has taken from those lines. A line that is not newer is a replay, and its `read`, `done` and `--reopen` change nothing. An old line therefore never overrides a newer send, and never undoes your closing or reopening a note. Send times are compared only with each other, so this holds for one sender as long as its clock does not step back. Two senders with skewed clocks writing the same `--key` through these lines can order them wrongly.
- Two lines for one key with the same `createdAt` count as one send: only the first applies its flags. `orca-inbox-send` stamps milliseconds, so this needs two sends within the same millisecond.
- A `done` or `--read` line that reaches an archived note leaves it archived; only `--reopen` brings it back. Its send time is still recorded, so after you restore the note, that line cannot close it.
- The guard covers the read state only. A replayed older line can still rewrite the title, body or level, as before, for example after a newer `POST /notes` for the same key. The read state that you or a newer send set is kept.
- A hand-written line without `createdAt` applies `read`/`done` only when its content is new to the note. If two such lines for one key differ, each sync swaps the content back and forth, and reopening the note does not stick. A `--reopen` line without `createdAt` reopens the note on every sync. Add `createdAt` (or use `orca-inbox-send`).
- `POST /notes`, agent alerts and panel notes are never replayed: every post with `read` applies, and their times are not recorded, so a wrong `createdAt` on an HTTP post cannot block later lines.
- Notes saved before this rule existed have no recorded send time. On the first sync after updating, each stamped line still in an inbox file applies once, in order. A `done` line can therefore close, once, a note that had been reopened by hand.
- Matching follows the usual dedupe rules. A `--read` or `done` send without `--key` can therefore close an existing note with the same title in the same workspace, including one the plugin captured from an agent. Pass `--key` to target one note.

### How Much Is Kept

- The inbox keeps up to **Maximum Stored Notes**. Orca also refuses to save more than 256 KB of notes with their threads, so from 240 KB on, archived notes are removed first, then closed ones, the least recently changed first. The one changed last stays up to 256 KB. Over 256 KB, open notes that you have seen or that need no action go next. A note you replied to stays like an unread one for 24 hours while no answer has come, so the answer finds it; up to half of **Maximum Stored Notes** is kept for such notes too, and the rest for the newest.
- If unread and pinned notes alone are over 256 KB, the oldest answers of the longest threads go, half a thread at a time and pinned notes included, until it fits or each thread is down to its last answer. Only then do the oldest unread notes go. In an inbox this full, archiving a note removes it for good, and two synced machines may each keep a few unread notes the other does not.
- Pinned notes themselves are never removed. If they leave no room for a new note, nothing is removed and saving fails: unpin or delete some.
- A note that left the inbox (removed for space, deleted, or cleared from the archive) does not come back when its old line in a JSONL file, SSH pull or terminal is read again. A line for the same `--key` with a later `createdAt` does arrive. A line without `createdAt` is known by its whole content: one that says something else arrives, while the same words written again do not. Nor does a peer bring the note back, unless it changed there later. When both read the note from the same line, only a later line, other words, a new pin or a new reply counts as a change; opening it again or marking it unread there does not. A note read here and then removed for space may stay unread there. An answer sent to a note that left is not taken. When a later line brings the note back, answers to the old one that are still in the file join its thread again. This is remembered for the newest 5000 lines or so, about two full JSONL files, and for a peer's copies of the last 650 notes or so. Clear out files with more lines than that: their oldest lines can arrive again.
- When lines with different keys went into one note because of their title, the older ones are known only if they were read since Orca started.

### Threads: Answering in the Inbox

Every note keeps a thread of replies, each `{ id, from: "user" | "ai", text, at }`, shown under the note body oldest first. Your replies (plain text) sit on the right on a tint; the agent's answers (Markdown, drawn by the same sanitized renderer as note bodies, so code blocks show as code) sit on the left. Each has one short line with who and when.

When you **Reply**, the line typed into the agent's terminal ends with how to answer back, so an agent that has never seen the command can still do it:

```
[AI Inbox reply key=deploy id=note_mi3k2x_ab12cd] Use Postgres (answer in the inbox: orca-inbox-reply --id note_mi3k2x_ab12cd --body-stdin)
```

The hint uses `--id`, or `--key` when the id has characters a shell would read; it is left out when neither is safe to paste. It stays on the same line, because a line break would press Enter early.

The agent answers with `orca-inbox-reply`:

```bash
orca-inbox-reply --id note_mi3k2x_ab12cd --body "Switched to Postgres."
orca-inbox-reply --key deploy --body-stdin < answer.md
```

- It uses the same `ORCA_INBOX_URL` / `ORCA_INBOX_TOKEN` / `ORCA_INBOX_FILE`, `--url` / `--token` / `--file`, `--marker` and `--no-fallback` as `orca-inbox-send`. Over HTTP it posts to `/replies` next to `/notes`.
- If the answer is not accepted over HTTP (Orca unreachable, a timeout, a 5xx, or a receiver without `/replies`), it is appended to the JSONL file like a note, as a line `{"type":"reply","id":"reply_…","noteId":"…","key":"…","text":"…","at":…}`. Only Orca's own verdicts are final and queue nothing: 404 `note_not_found` (no such note), 401 and 400 exit with an error.
- `--id` wins; `--key` addresses the note sent with that `--key`, and is also tried when the `--id` is unknown. A reply line in a file whose note has not arrived yet waits there and is applied once the note shows up.
- An answer marks the note unread (and brings it back from the archive), so you see it, and raises a desktop notification unless **Desktop Notification Threshold** is **Off**. The note's level does not gate it: the agent is answering you. Level, title and body do not change.
- Answers are up to 4000 characters, like a note body. Line breaks and tabs are kept; terminal escape sequences and other control characters are removed.

`POST /replies` takes the same fields as JSON (`noteId` or `key`, `text`, optional `id`, `at`, `agent`) with the same `Authorization: Bearer` rule as `POST /notes`. It answers 201 when the reply was added, 200 when that reply `id` is already in the thread, 404 (`note_not_found`) for an unknown note, 401 without the token and 400 for a body without text or note.

Replays and sync:
- `orca-inbox-reply` fixes the reply `id` and `at` when it runs. JSONL files, SSH pull and terminal markers are read again on every sync; a reply whose `id` is already in the thread changes nothing, so it never marks the note unread again or reopens one you closed. A hand-written line without `id` gets one from its note, `at` and text.
- Peer sync merges threads by reply `id`: no reply is duplicated or dropped, and a replayed old line of the note itself keeps the thread. When two machines hold one reply with different times (each read the same line at its own moment), both keep the earlier time, so the thread reads the same everywhere. If the agent's clock is behind, an answer that another machine read first can then sort above your question; keeping the later time instead was not chosen, because it would let a far-ahead time back in past the 5-minute rule above. Copies with the same id and time but different content also settle on one copy.
- A thread keeps its newest 100 entries. The note remembers the newest 200 entries it dropped (id and time), so a re-read line (file, SSH pull, marker) or a peer that still holds one cannot bring it back; peers share that list and keep the same 200. Beyond those 200, a re-read line older than the oldest remembered one, or than the oldest kept entry of a full thread, is still taken as dropped. Two kinds of line can come back as new, and notify again, once they have also left the remembered list: a hand-written line with neither `id` nor `at`, and a line dated more than 5 minutes ahead (it was kept at the time it was first read, so a later read looks newer). Give lines an `id` and a correct `at`.
- A new entry always goes after the thread's newest one: an answer keeps the sender's `at` and your reply this machine's clock, each moved to just after the newest entry when it is not later (so your reply can carry a time up to 5 minutes ahead of this machine's clock, after an agent whose clock runs that far ahead). An `at` more than 5 minutes ahead of this machine counts as now, so one agent with a clock far ahead cannot push every later entry (yours included) behind it. An HTTP post whose `at` is older than a full thread's oldest entry still lands (it is never re-read).
- Peer sync takes read state by last change, as for notes. An answer that reaches a desktop only through sync still marks the note unread (and brings it back from the archive) when the note was read or archived there before the answer arrived. Notes also share whether they were opened (`unseen`); while one machine runs a version without it, that mark can be missing. Opening a note is shared only for the version you opened (the same text and time of change): it never overrides a newer text, pin or archive from another machine.
- Peer sync accepts bodies up to 8 MiB, because full threads are large; a bigger body is refused with 413 and stops sync with that peer. `POST /sync` takes only `Content-Type: application/json` (other types get 415): a web page cannot post JSON to a loopback port without a CORS preflight, which the receiver never answers, so pages cannot send it large bodies even when no token is set.
- With no HTTP Bearer Token (loopback only), `POST /replies` is as open as `POST /notes`: any local process or web page that can reach `127.0.0.1` can post to it. Set a token if that matters.
- A sync peer is trusted with threads: one that lists reply ids as dropped hides those replies here, and they do not come back. With no token, any local process that can reach `127.0.0.1` can send such a `POST /sync`.

### The Panel Frame

The panel (`src/frame/`) is plain TypeScript modules that Orca's desktop app transpiles when it serves them; there is no build step.

- **Talks only to its worker.** Every action is an `orca.plugin.request` to the worker (`inbox.snapshot`, `inbox.reply`, `inbox.setRead`, …), and updates arrive as `inbox.updated` posts. Links open with `orca.shell.openExternal`, which asks before a new host.
- **Its own Content-Security-Policy**, on top of Orca's: scripts and styles only from the plugin folder, no connections (`connect-src 'none'`), no frames, objects, forms or base URL. Inline styles stay allowed because Orca rewrites its theme variables in an inline style element.
- **Markdown** (note bodies and agent answers) is tokenised by [marked](https://github.com/markedjs/marked) 18.4.1, vendored unchanged in `src/frame/vendor/` with its license; a test pins its SHA-256. The panel turns the tokens into a tree of allowed elements and builds the page with `createElement` and text nodes only (never `innerHTML`): raw HTML in the source is shown as text, links keep only `http`, `https` and `mailto` (relative and `//host` links stay text), and images show their alt text.
- **Light and dark** follow Orca: colours, radius and fonts come from Orca's `--orca-*` theme variables.
- **A draft survives switching sidebar tabs.** The panel asks Orca to keep its page while hidden (`whenHidden: "keep"`, Orca 1.4.291 or later), so a half-written reply or note is still there when you come back. Orca may still close a hidden page to make room, so a very old hidden draft can be lost.
- **A draft survives opening another note.** Each note keeps its unsent reply until you send or delete it (only while the page is alive, as above).
- **Typing is not interrupted by updates.** A worker push re-renders by key, and a note that moves in the list is moved with the browser's state-keeping move, so the reply box keeps its focus, caret and IME conversion. That move needs `moveBefore`, which Orca's Chromium has; in an engine without it the panel falls back to a plain move, and the reply box can lose focus when its note changes place.

### Teaching AI Agents to Use It
Copy `skills/ai-inbox/SKILL.md` into your agent skills folder (e.g. `~/.agents/skills/ai-inbox/SKILL.md`).

## Running Local Node Unit Tests

Even on a headless host without Orca Desktop resources:

```bash
node --test ai-inbox/tests/*.spec.mjs
```

CI runs only these; they include the panel frame (Markdown sanitising, keys, every bridge action, the DOM layer, and a scan for HTML strings, `eval` and network calls). The worker tests in `src/*.test.ts` need the Orca CLI; run them before a PR:

```bash
orca plugin test ./ai-inbox --json
```

# Polymux

A self-hosted web dashboard for your **coding-CLI** sessions (Claude Code, Codex, and agy). See every
running session in a grid/list/grouped view, launch a new session (or a plain shell or Neovim) in
any directory, resume or fork past conversations, and click into a fast, smooth in-browser
terminal — the real CLI, no wrapper.
In the app, sessions are called **Deep Sessions**.
Sessions can hand context to each other through notes, and Polymux exposes an **MCP endpoint**
so Claude.ai, Claude Code, or your own agents can search past work and drive sessions remotely.

> Polymux used to be called **cc-deck**. Old installs keep working as they are: `CCDECK_*`
> settings are still read (a `POLYMUX_*` value wins when both are set), and an existing
> `cc-deck` systemd unit is still the one `npm run update` restarts.

Each session is a **tmux** session running its CLI, so sessions persist through tab-closes,
no connected client, and restarts of the Polymux app/tunnel. Polymux runs them on its **own
dedicated tmux server** (`tmux -L ccdeck`, kept alive with `exit-empty off`) — isolated from
your personal `tmux`, and immune to the "server exits when the last session closes" trap.
Attach from a shell with `tmux -L ccdeck attach`. It also **snapshots active sessions and
restores them after a host reboot** (see [Reboot survival](#reboot-survival)).

```
browser (xterm.js)  ──ws──▶  Node/Fastify  ──node-pty──▶  tmux attach -t ccdeck-…  ──▶  claude
        ▲                          │  launch · resume · fork · kill · rename (REST)
        │                          │  notes · handoff · usage/ROI · files · snapshot
 Claude.ai / Claude Code  ──MCP──▶ │  search sessions · read context · create · send
        └──── grid / list / group / search ────┘
```

## Screenshots

| Active sessions | Usage & ROI |
|---|---|
| ![Active sessions grid with live previews](docs/active.png) | ![Usage tab with plan ROI](docs/usage.png) |

| Grouped by directory | History (resume) |
|---|---|
| ![Grouped, collapsible view](docs/grouped.png) | ![History of past sessions](docs/history.png) |

<sub>Regenerate with `node scripts/screenshots.mjs` (needs `npm install playwright --no-save && npx playwright install chromium`, plus a `TOKEN` env var set to a valid `ccdeck` cookie value — the header of the script shows how to mint one).</sub>

## Features

### Sessions & terminal
- **Launch anywhere under your roots** — a folder picker (create-folder inline) starts a new
  Deep Session in any directory under `POLYMUX_ROOTS`. Give it a title and an optional seed prompt.
- **Shell and Neovim** — New Deep Session also offers **Shell (no AI)** and **Neovim (no AI)** for
  quick manual work in a folder. Neovim uses your config and plugins, and `:q` drops you to a shell.
  The Neovim view attaches to Neovim itself, so what you type shows at once even over a slow link;
  it copies to your browser clipboard and shows latency in its status line. Neither is visible to
  Friday or counts toward `POLYMUX_MAX_SESSIONS`.
- **Resume & fork** — **Resume** runs `claude --resume <id>` in the original directory as a
  fresh live session; **fork** (`--fork-session`) branches into a new independent session that
  copies the prior history and leaves the original untouched. Past Codex and agy conversations
  resume from History too, keeping their name.
- **Real in-browser terminal** — a full-screen xterm.js terminal (WebGL/canvas renderer,
  auto-reconnect). Closing the browser only *detaches* — Claude keeps running. A per-terminal
  **scroll-mode toggle** switches between *tmux* (native copy-mode, full history) and *fast*
  (strips the alt-screen so the wheel scrolls xterm's local buffer instantly). Per-device
  window-size ownership means a desktop and a phone attached at once don't fight over the size.
- **Parked panes** — if a pane ends up showing a Claude Code *background job* instead of its main
  conversation, the card and terminal bar flag it with **Back to main**; one click swaps the pane
  back to the full main conversation.
- **In-terminal session switcher** — a collapsible sidebar (off-canvas drawer on mobile) lists
  every active session with live/idle and "needs-attention" dots (unseen activity since you last
  looked); one that finished while you were elsewhere shows **Done**. Click to switch in place,
  **Alt+` / Alt+Shift+`** (or Ctrl+Tab, where the browser allows) to open a grid of every session,
  most recent first (arrows move; Enter, a click or letting go of the modifier picks; Esc closes),
  or **Alt+1–9** to jump directly.
  The current + 2 most-recent sessions are kept **warm** (attached in the background), so switching
  between them is instant. **Resume a Deep Session** at the top of the sidebar opens a filterable
  picker of past sessions — click one to resume it and switch straight in.
- **Split panes** — drag a session from the sidebar, or a pane's header, onto the terminal to split
  it left, right, top or bottom, or to replace a pane. Drag a divider to resize; **×** closes the
  pane and the session keeps running. **Alt+arrows** move between panes. Each browser tab keeps its
  layout across reloads; phones stay one pane.
- **Command palette** — **Ctrl+K**, **⌘K** or **Alt+K**, on the dashboard or in the terminal, jumps to any
  session or runs a command (new, resume, a tab, the sidebar, light or dark).
- **Sessions Friday runs** — the Wisp, Friday's mark, flags a session Friday started or reports to.
  In the terminal sidebar it takes the status dot's place; click it to list the Friday threads the
  session reports to.

### Organize & find
- **Status panel** — at-a-glance counts (active, running, attached, distinct directories, total
  past sessions); the tiles double as tab switches. Cards also show each session's CLI and current
  permission mode (auto / plan / edits / …).
- **Search** — instant fuzzy match on title, directory and git branch, ranked by relevance, in both
  Active and History tabs. After those come the sessions (Claude, Codex or agy, any age) in which you or
  the assistant said the words, with the text around them; tool output and files that were read don't
  count. The words are kept in an index in the cache folder; the first one is made in the background
  and can take a few minutes. Needs Node ≥ 22.5 (`node:sqlite`); below that only titles are searched.
- **Sent files** — the files a session sent you (`send_file`, or Claude's own way), listed from its terminal page.
- **Three views** — grid (with live pane previews), compact list, or **grouped by directory**
  (collapsible; starts collapsed so you can scan many directories fast).
- **History tab** — past Claude sessions from `~/.claude/projects`, plus past Codex and agy
  conversations, with directory, branch, time, and opening prompt (hides currently-running ones
  and any dir in `POLYMUX_EXCLUDE_DIRS`).
- **Session graph** — a git-log-style branch/thread viewer for a transcript, so forked and
  resumed lineages are readable. Transcripts are parsed off the main thread, so even a
  multi-hundred-MB session doesn't stall the dashboard.
- **Files & uploads** — browse/download/delete files under your roots, and drag-drop files or
  whole folders straight into a session's working directory. **Attach** (key bar, or Upload →
  Attach to prompt) uploads a photo or file to the session's git-ignored `.polymux/uploads` and
  types its path into your next prompt; an image path becomes an attached image.
- **Remote sessions (over SSH)** — list and attach **tmux sessions on other tailnet hosts**
  (a laptop, another box) right in the terminal sidebar, tagged by host. Attach-only for now
  (no rename/kill/notes). See [Remote sessions](#remote-sessions-on-other-hosts).

### Usage & cost
- **Usage tab — ROI on your plan** — pick your plan (Pro / Max 5× / Max 20× / custom) and
  billing-renewal day, then see the API-equivalent dollar value of your usage this billing cycle
  vs the subscription price ("are you breaking even?"), a daily-spend chart, and a per-model
  breakdown. Token prices are pulled **live** from the
  [LiteLLM pricing dataset](https://github.com/BerriAI/litellm) (disk-cached, ~7-day refresh,
  with a built-in fallback) so the numbers don't go stale. Covers all local Claude Code CLI
  usage on the machine (Polymux + direct + headless), not claude.ai web/mobile.
- **Burn pill** — if [`ccburn`](https://github.com/JuanjoFuchs/ccburn) is installed, a top-bar
  pill shows live session (5h) and weekly plan-limit utilization (including model-scoped weekly
  limits) with pace indicators, plus a popover breakdown.
- **Out of usage and auto-continue** — a Claude, Codex or agy session that runs out of usage or is
  signed out says so on its card (**out of usage** / **signed out**), with a **Continue on …**
  button for each other connected CLI. Claude and Publik pick up the same conversation; other
  switches start a new conversation seeded with the context. A session waits for you to pick, since
  you may not want another model on its work. With `{"auto": true}` in
  `~/.claude/cc-deck/auto-continue.json` (then restart), a session whose plan runs out carries on
  by itself, in the same tile, on the connected CLI with the most plan left, then goes back to its
  own CLI with what the stand-in did once that plan resets (**Back to …** switches back sooner).
  Publik bills per turn, so auto-continue only uses it when you tick **Continue on Publik when a
  plan runs out** in the burn pill's popover.

### Handoff, notes & context
- **External notes** — other agents (via MCP) can `save_session_summary` to leave a note on a
  session; Polymux badges it, and on the next open/resume it's **seeded into the session** as
  context. Notes follow a session across resume/fork (lineage-matched), and are consumed once
  delivered. There's also an "apply to running" action to inject them immediately, and you can
  edit or delete a pending note from the viewer.
- **Context handoff** — build a markdown handoff from one *or several* prior sessions (an AI
  summary via headless `claude -p`, or the full transcript) and seed it into a **new** session
  or inject it into a **running** one.

### Remote control (MCP) — see [MCP and remote connectors](#mcp-and-remote-connectors)
- **MCP endpoint** — a Streamable-HTTP MCP server at `/mcp` lets Claude.ai connectors, Claude
  Code, or your own agents **search past sessions, read a session's context, leave handoff
  notes, and (with the right token) create and drive sessions**.
- **Handoff-aware sessions** — optionally auto-wire every new session with the read-only MCP + a
  short system-prompt nudge, so a session can discover related work elsewhere and hand off
  instead of duplicating (`POLYMUX_SESSION_MCP=on`).
- **Browser access** — opt a session into driving a logged-in Chrome (via `chrome-devtools-mcp`
  over CDP) straight from the New Session dialog.

### Reliability & access
- <a id="reboot-survival"></a>**Reboot survival** — Polymux snapshots active sessions
  (periodically, on graceful stop, and via `npm run snapshot`) to `restore.json`, and on a fresh
  boot with no sessions already running it relaunches them with `claude --resume` (falling back
  to a fresh session if the transcript is gone). The **Snapshot** button snapshots on demand and tells you
  whether any session is still mid-task (a safe-to-reboot check). Disable with `POLYMUX_RESTORE=off`.
- **Storage / retention hub** — inventory and selectively delete Polymux artifacts (handoffs,
  caches) and old transcripts; transcripts of running sessions are protected.
- **Installable PWA** — a service worker precaches the app shell for offline load and prompts to
  reload when a new build ships; add-to-home-screen on mobile.
- **Auth** — password login with a signed cookie. Binds to loopback; exposed via Tailscale or
  Cloudflare. Safe to put on a public hostname (layer Cloudflare Access for per-identity control).
- **Mobile-friendly** — responsive layout, iOS safe-area + dynamic-viewport handling, secondary
  actions tucked into a **More** menu, an on-screen key bar (Esc / Tab / Shift+Tab / Ctrl / arrows / ^C)
  in the terminal since phone keyboards lack them, and a **Dictate** box for clean voice dictation.
- **Bold or Soft look** — Soft (the default: grey hairlines, rounded corners, Polymux's plum
  accent) or Bold (square, black edges), from **Look** in the top bar or **Bold or Soft look** in
  the More menu. The look is saved on the server, so it follows you to every device; light or dark
  is set per device. Toasts draw a check when something finishes and shake on an error; reduced
  motion turns that off.
- **Inside the FridayOS hub** — Polymux follows the hub's light or dark mode, and its colours when
  you've set your own palette; Bold or Soft stays your Polymux pick. On a wide
  screen, Active, History, Usage, Files and New Deep Session move into the hub's rail and the
  dashboard drops its own tabs (a narrow screen keeps them). The rail works from an open session
  too: a tab takes you back to the dashboard on that tab, and New opens the new-session dialog in
  place. The rail's badge counts the sessions that need you.
- **Built-in help** — a first-run walkthrough and a full Help page (the **Help** button).

## Requirements

- **Node.js ≥ 20**, **tmux**, and the **Claude CLI** (`claude`) on `PATH` (Codex and agy are
  optional — the CLI picker only offers the ones it finds installed).
- A C toolchain (`gcc`/`clang`, `make`, `python3`) is needed once to build `node-pty`.
- Linux or macOS. The optional background service uses systemd (Linux).
- *Optional:* [`ccburn`](https://github.com/JuanjoFuchs/ccburn) (`npm i -g ccburn`) for the live
  plan-limit burn pill/charts. The Usage tab's ROI/cost numbers work without it.

## Quick start

```bash
git clone https://github.com/cyberneel/polymux && cd polymux
./setup.sh            # checks deps, installs, builds, creates .env, optional service
npm start             # if you didn't install the service — listens on 127.0.0.1:8787
```

`setup.sh` is interactive and idempotent: it installs dependencies, builds the frontend,
generates a `.env` (random cookie secret + a password you choose), and optionally installs a
systemd **user** service. Re-running it won't clobber an existing `.env`.

Manual setup instead of the script:

```bash
npm install && npm run build
cp .env.example .env      # then set POLYMUX_PASSWORD
npm start                 # no POLYMUX_SECRET? one is generated and kept in ~/.claude/cc-deck/secret
```

Rebuild the frontend after editing anything in `src/client/` with `npm run build`
(or `npm run dev` for watch mode + server auto-restart).

## Updating

`main` is the release channel. A git-clone install checks its upstream branch every few hours;
when there are new commits, the dashboard shows a **⬆ Update** pill with the command to run:

```bash
./update.sh     # fast-forward to upstream, npm ci if the lockfile changed, rebuild, restart
```

It refuses to run with local changes to tracked files or diverged history, reinstalls
dependencies only when `package-lock.json` changed, and restarts the systemd user service if it
runs this checkout (otherwise it tells you to restart `npm start`). Your sessions keep running
across the restart (see `KillMode=process` below). If the install or build fails, it rolls
back to the previous commit and leaves the running server alone. You can run it from a Polymux
terminal: the page drops for a moment during the restart, then offers a reload.

Set `POLYMUX_UPDATE_CHECK=off` to disable the background check (it's a `git fetch` of your
upstream). Docker: `git pull && docker compose up -d --build`. Hosted Polymux is updated for
you, so it never shows the pill.

## Run with Docker (Windows, macOS, Linux)

Polymux needs Linux + tmux + `node-pty`, which is awkward on Windows/macOS — so the container
does it for you (Docker Desktop runs the Linux VM). The image **bundles the Claude Code, Codex, and
agy (Google Antigravity) CLIs** (agy is installed at build from Google's official installer), so
sessions launch inside the container against a folder you mount.

```bash
# 1. create a .env next to docker-compose.yml
read -rsp 'Polymux password: ' PW; echo
printf 'POLYMUX_PASSWORD=%s\nPOLYMUX_SECRET=%s\n' "$PW" "$(openssl rand -hex 32)" > .env
# 2. point the workspace at your code (edit ./workspace in docker-compose.yml), then:
docker compose up -d
# 3. log the CLIs in once (stored in a volume, so it persists):
docker compose exec polymux claude       # then /login
docker compose exec polymux codex login
docker compose exec polymux agy          # then follow its sign-in prompt
# 4. open http://127.0.0.1:8787
```

- **Your projects**: bind-mount them at `/workspace` (that's `POLYMUX_ROOTS`). Edit the `./workspace`
  line in `docker-compose.yml` to your code directory (on Windows, e.g. `C:\Users\you\code`).
- **Persistence**: CLI auth (`~/.claude`, `~/.codex`, `~/.gemini`) and Polymux's notes/restore live in the
  `ccdeck-home` named volume, so they survive `docker compose down`/`up`. Sessions run while the
  container is up; on restart, Polymux relaunches them from its snapshot.
- **Exposure**: the port maps to `127.0.0.1` only. Put it behind Tailscale/Cloudflare (below) for
  remote access — don't drop the `127.0.0.1` prefix without an auth layer.
- **Host-specific features off by default**: the [shared browser](#multiple-clis)
  (CDP) and [remote SSH sessions](#remote-sessions-on-other-hosts) reach host resources, so they
  need extra wiring in a container — the core (managing Claude/Codex sessions on your mounted code)
  works out of the box.

To build the image yourself instead of via compose: `docker build -t polymux .`

### Filesystem & isolation

The container keeps its own state separate from the host — three layers:

| Layer | Lives in | Host relationship |
|---|---|---|
| App + Node + the `claude`/`codex`/`agy` binaries | the image | **isolated** (container FS) |
| **Projects** — `./workspace` → `/workspace` (`POLYMUX_ROOTS`) | a host directory (bind mount) | **shared** — the one deliberate shared surface, so sessions edit real code |
| **State** — CLI auth (`~/.claude`, `~/.codex`, `~/.gemini`), notes, restore snapshots, caches | the `ccdeck-home` named volume | **separate** — Docker-managed, not a host path you use directly |

- **Bounded access**: every path Polymux touches (a session's cwd, the Files tab, uploads) is
  validated to be under `POLYMUX_ROOTS` — so via the app it only sees `/workspace` and its own home
  volume, never the wider container or host filesystem.
- **Multiple instances**: each container has its own image FS, its own `ccdeck-home` volume, and its
  own tmux server + sessions — run several with distinct volumes/roots/ports and they don't collide
  on state (they'd only overlap if you mount the same `/workspace` into more than one).
- **Disk is the host's** (no separate quota): a container shares the host's disk, so a runaway
  session can fill it. For hard isolation, put the volume on its own disk or set a Docker
  volume/storage size limit.
- **Permissions (Linux hosts)**: Polymux runs as the non-root `node` user (uid 1000), so
  bind-mounted files must be read/writable by uid 1000. Docker Desktop (macOS/Windows) maps this
  for you; on a Linux host you may need to `chown` the mounted dir to match.

## Configuration (`.env`)

Only the first two are required; everything else has a sensible default. See `.env.example`
for the full annotated list.

| Var | Default | Meaning |
|-----|---------|---------|
| `POLYMUX_PASSWORD` | — | Login password (**required**). |
| `POLYMUX_SECRET` | generated | Random string used to sign cookies + OAuth tokens. Unset, Polymux generates one on first run and keeps it in `~/.claude/cc-deck/secret` (mode 600; `POLYMUX_SECRET_FILE` moves it), and won't start if it can't write it. |
| `PORT` | `8787` | Listen port. |
| `POLYMUX_BIND` | `127.0.0.1` | Bind address — keep loopback so the raw port isn't exposed. |
| `POLYMUX_ROOTS` | `$HOME` | Colon-separated dirs sessions may launch/browse under. |
| `POLYMUX_EXCLUDE_DIRS` | — | Colon-separated dirs to hide from the History tab (e.g. where another app runs `claude -p` headlessly). |
| `POLYMUX_LAUNCH` | `claude` | Command for the **Claude** CLI provider. |
| `POLYMUX_CODEX_LAUNCH` | `codex` | Command for the **Codex** CLI provider (Polymux is multi-CLI; see [Multiple CLIs](#multiple-clis)). |
| `POLYMUX_CODEX_APPROVAL` | — | Default Codex approval policy new Codex sessions start in (its "permission mode"). Empty = Codex default. |
| `POLYMUX_AGY_LAUNCH` | `agy` | Command for the **agy** (Antigravity) CLI provider. |
| `POLYMUX_AGY_MODE` | — | agy execution mode new agy sessions start in (`accept-edits` / `plan`). Empty = agy default. |
| `POLYMUX_AUTO_TRUST` | on | Auto-accept a CLI's "trust this folder?" prompt on launch (the dir is under `POLYMUX_ROOTS`). `off` to answer it yourself. |
| `POLYMUX_PERMISSION_MODE` | — | Permission mode new sessions start in (`acceptEdits`/`auto`/`plan`/…). Empty = Claude's default. |
| `POLYMUX_REMOTE_HOSTS` | — | Hosts whose tmux sessions to list+attach over SSH (see [Remote sessions](#remote-sessions-on-other-hosts)). |
| `POLYMUX_SESSION_BROWSER` | off | `on` auto-wires every session with the shared logged-in browser + a coordination nudge (lock registry). |
| `POLYMUX_BROWSER_CDP` | `http://127.0.0.1:9222` | CDP endpoint of that shared browser. |
| `POLYMUX_FRIDAY_REACH_URL` | — | Optional webhook to push a session's "needs input" transition to instantly (see [Instant push](#instant-push-optional)). Empty = standalone. |
| `POLYMUX_FRIDAY_REACH_PASSWORD` | — | App password sent as `X-App-Password` with the push. |
| `POLYMUX_APNS_KEY` / `_KEY_ID` / `_TEAM_ID` | — | Apple Push key (.p8 path), its key ID and team ID: the iOS app gets a notification when a session needs you. Unset = off. |
| `POLYMUX_TMUX_SOCKET` | `ccdeck` | Dedicated tmux `-L` socket name. |
| `POLYMUX_MCP_TOKEN` | — | Static bearer for the MCP endpoint. Empty = the bearer path is off (OAuth connectors still work). Unlocks the session-control tools (create / resume / drive sessions, read their files). |
| `POLYMUX_MCP_TOKEN_READONLY` | — | Read-only MCP bearer (search + leave-note only). Used to auto-wire sessions. |
| `POLYMUX_SESSION_MCP` | off | `on` auto-wires every new session — on any CLI (Claude, Codex, agy) — with the read-only MCP so sessions can leave/receive cross-session notes. |
| `POLYMUX_PUBLIC_URL` | derived | Public origin for OAuth metadata (e.g. `https://claude.example.com`). Auto-derived from request headers if unset. |
| `POLYMUX_FRAME_ANCESTORS` | — | Extra origins allowed to iframe Polymux (CSP `frame-ancestors`), for embedding in a parent hub. Space/comma-separated bare origins. Unset = same-origin only (blocks cross-origin clickjacking). |
| `POLYMUX_MAX_SESSIONS` | unset (no cap) | Most Deep Sessions running at once, for a small box. At the cap, an idle session Friday started is closed to make room (it stays in History); otherwise Friday's start waits in a queue (`~/.claude/cc-deck/queue.json`) and launches when a slot opens (cancel it from the dashboard), and a start from the dashboard is refused. Restore-on-boot brings back only the most recent ones. |
| `POLYMUX_SLOT_IDLE_SECS` | `300` | How long a session Friday started must sit idle before it may be closed for a slot. |
| `POLYMUX_PUBLIK` | on | `off` skips Sign in with publik at start-up (self-hosters); Publik stays one click away under **Use Publik models**. |
| `POLYMUX_RESTORE` | on | `off` disables snapshot/restore across reboot. |
| `POLYMUX_RESTORE_FILE` | `~/.claude/cc-deck/restore.json` | Snapshot location. |
| `POLYMUX_PRICING_URL` | LiteLLM dataset | Token-pricing source for the Usage tab. |
| `POLYMUX_PRICING_TTL_HOURS` | `168` | How often to refetch pricing (default 7 days). |
| `POLYMUX_CACHE_DIR` | `~/.cache/cc-deck` | Where pricing + retention caches live. |
| `POLYMUX_UPDATE_CHECK` | on | `off` stops the background upstream check behind the **⬆ Update** pill (see [Updating](#updating)). |
| `POLYMUX_MCP_IDLE_MS` | `1800000` | Idle MCP client sessions are dropped after this long (30 min), so abandoned ones can't pile up. |
| `LOG_LEVEL` | `info` | Fastify log level. |

The hosted tier sets a few more at provisioning — `ACCOUNT_URL`, `POLYMUX_TENANT_ID`,
`POLYMUX_SSO_VERIFY_URL`, `POLYMUX_TELEMETRY_URL` / `POLYMUX_TELEMETRY_TOKEN` — for the account link,
single sign-on and fleet telemetry. Leave them unset when self-hosting; everything they gate stays off.

## MCP and remote connectors

Polymux speaks **MCP** (Model Context Protocol) over Streamable HTTP at `POST /mcp`, so remote
clients can work with your sessions. Three auth paths, three privilege levels:

| Caller | How it authenticates | What it can do |
|---|---|---|
| **Claude.ai / desktop connector** | OAuth 2.1 (dynamic client registration + PKCE; you approve on a consent page using the Polymux password) | Read tools + leave notes |
| **Read-only bearer** (`POLYMUX_MCP_TOKEN_READONLY`) | `Authorization: Bearer …` | Read tools + leave notes |
| **Static bearer** (`POLYMUX_MCP_TOKEN`) | `Authorization: Bearer …` | Everything, including creating, resuming and driving sessions |

**Tools** — sessions can be named by id or by exact title.

*Read + notes (every caller):*

- `search_sessions` — keyword-search what was said in past sessions; returns the text around a match (secrets redacted).
- `list_recent_sessions` — most-recent sessions with title/dir/date; `query` finds older ones by the words in their title. When Friday passes on the owner's own request it adds `owner` (only read with `POLYMUX_MCP_TOKEN`): this tool, `search_sessions` and `get_session_context` then cover Codex and agy sessions too, and `query` also finds what was said.
- `list_sessions` — currently **active** sessions with live, structured status (`running` / `waiting_input` / `idle` / `done`, plus `needs_input`, `last_activity`, `pending_notes`) — poll and diff to detect transitions (a session finishing, waiting on you, or exiting).
- `get_session_context` — read a session as an AI `summary` (cached per latest message) or the tail of its `transcript`.
- `save_session_summary` — leave a handoff note on a session's lineage (surfaces on next open/resume).
- `pending_notes` — the notes waiting on a session that it hasn't received yet.
- `get_from_friday` — the full text of a note, task or project, or a file from the session's own Friday thread, exactly as saved and without a Friday turn (only inside a session, when Friday is linked). Long text and files are saved in the session's temporary folder; what looks like a password or key is masked.
- `send_file` — show the user files the session made, in Friday, with its report (only inside a session, when Friday is linked). Claude Code's own `SendUserFile` counts as the same.
- `browser_tabs` / `browser_claim` / `browser_release` — the shared-browser lock registry (only when `POLYMUX_SESSION_BROWSER=on`): see every tab and who holds it, claim the tab you're driving, release it. Lets many sessions (and Friday) share one logged-in browser without colliding.

*Session control (**static bearer only**):*

- `find_folders` — find an existing folder under your roots by name (so new work lands in the right repo).
- `create_session` — launch a new session in a directory (relative paths land under a root; auto-created), optionally picking the CLI.
- `resume_session` — reopen a past Claude session with its full conversation in its original folder, delivering its pending notes; optionally type a prompt once it's back.
- `send_to_session` — type a line into a running session.
- `create_session`, `resume_session` and `send_to_session` also take `files` (`{ name, text }` or `{ name, base64 }`): they are saved in the session's folder under `.polymux/uploads` and their paths added to the message.
- `apply_notes` — deliver a running session's pending notes now instead of on next resume.
- `peek_session` — the live terminal screen of an active session (what it's doing right now).
- `get_sent_files` — the files a session sent the user since a given time, from any CLI.
- `get_session_files` / `read_session_file` — see what a session created or changed in its directory, then read a file (confined to that directory, secrets redacted).

**Connect from Claude.ai** — add a custom connector pointing at
`https://<your-polymux-host>/mcp`; you'll be sent through the OAuth consent page (log in with the
Polymux password) and the connector gets the read + note tools. Set `POLYMUX_PUBLIC_URL` if the
host can't be derived from request headers.

**Connect from Claude Code / your own agent** — point an MCP client at `/mcp` with a bearer token.
Use the static token if the agent should be able to create and drive sessions; use the read-only
token if it should only search and leave notes.

**Handoff-aware sessions** (`POLYMUX_SESSION_MCP=on`) — every new session, on **any** CLI (Claude,
Codex, agy), is launched with the read-only MCP pre-wired (loopback URL, read-only bearer; Claude
also gets a one-line system-prompt nudge), so sessions can discover related work and hand off
through notes instead of duplicating it — across CLIs. They **cannot** start or drive other
sessions — that stays operator-only via the static bearer.

**Shared browser + lock registry** — Polymux can attach sessions to a **single, already-logged-in
Chrome** (over CDP) so they can read/act on authenticated pages — and coordinate so they don't
fight over it. Two ways in:

- *Per session:* the New Session dialog's *Browser access* dropdown launches just that session with
  [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp).
- *Every session:* `POLYMUX_SESSION_BROWSER=on` auto-wires the shared browser + a coordination nudge
  into all new sessions.

Because CDP is multi-tab, collisions only happen when two drivers act on the **same** tab. So
Polymux runs a **visible lock registry** (one in-memory registry in the always-on server, exposed
via the `browser_tabs` / `browser_claim` / `browser_release` MCP tools). The nudge tells each
session to: check `browser_tabs` → open its **own** tab (`new_page`) → `browser_claim` it → work
only there → never touch tabs it didn't open (those hold other agents' logins) → `browser_release`
when done. Friday can call the same tools to see/avoid session tabs. Point Polymux at the browser
with `POLYMUX_BROWSER_CDP` (default `http://127.0.0.1:9222`); launch that Chrome with
`--remote-debugging-port=9222`.

### Instant push (optional)

`list_sessions` lets an agent *poll* for state changes. If you'd rather have your assistant react
the **instant** a session needs you, set `POLYMUX_FRIDAY_REACH_URL` (+ `POLYMUX_FRIDAY_REACH_PASSWORD`):
Polymux watches session transitions and `POST`s a small JSON event to that webhook the moment a
session flips to **waiting-for-input** — the time-sensitive case where instant beats a 60s poll —
with an `X-App-Password` header. Only that one transition is pushed (everything else stays with
polling), and it's best-effort: if the webhook is down the event is dropped and the poll is the
backstop. Built for [Friday](https://github.com/cyberneel/friday)'s Reach Manager, but it's just a
webhook — empty url = disabled (Polymux runs fully standalone).

The Polymux iOS app (`ios/`) can get the same transition as a notification: set `POLYMUX_APNS_KEY`
(path to an Apple Push `.p8`), `POLYMUX_APNS_KEY_ID` and `POLYMUX_APNS_TEAM_ID`. The app registers
its device token on sign-in (`POST /api/push/apns`); the notification carries the session's title
and what it's waiting for (never terminal output), and tapping it opens that session.

## iOS app

`ios/` is the iPhone and iPad app. It shows your server's dashboard (tabs, terminal, files) in one
web view, with native sign-in kept in the Keychain and an app icon badge for sessions that need
you. Around
it: a **Deep Sessions** widget (which sessions need you, and what's working), a notification when a
session needs you (see above), Siri and Shortcuts actions (**New Deep Session**, **What needs
me**), Home Screen quick actions (**New session**, **Needs you**), `polymux://` links, and a share extension that sends text,
links and files into a running session or a new one in a recent folder. It builds and signs on Linux with [xtool](https://github.com/xtool-org/xtool) and `ios-ota` from
[xtool-on-linux](https://github.com/cyberneel/xtool-on-linux), with no Mac needed. Set your Apple
team once, then build:

```bash
cp ios/Local.xcconfig.example ios/Local.xcconfig   # set DEVELOPMENT_TEAM (git ignores this file)
cd ios && ios-ota .
```

`ios/ios-ota.xcconfig` includes `Local.xcconfig` and makes the team the prefix of the Keychain
group the app and its extensions share for your sign-in (`<team>.com.cyberneel.polymux`). `ios-ota`
writes that group into each Info.plist at build time and takes the signed entitlement's prefix from
your provisioning profile. Without a team, the build warns and the app falls back to its default
Keychain group.

<a id="multiple-clis"></a>
## Multiple CLIs (Claude, Codex, agy)

Polymux is **CLI-agnostic**: each session records which CLI it runs, and a small provider
(`src/providers/`) owns everything tool-specific. The New Session dialog has a **CLI** picker
(shown when more than one provider is available); sessions are badged by CLI in the sidebar and
grid. Adding another CLI is one provider file, and the CLI's "trust this folder?" prompt is
auto-accepted on launch (see [POLYMUX_AUTO_TRUST](#configuration-env)).

- **Claude** (`claude`) — the default. Full feature set: live status dots (including needs-you),
  History-tab resume/fork and the session graph, usage/ROI, notes/handoff + the shared-browser
  auto-wire.
- **Codex** (`codex`) — resume/fork are subcommands, approval via `-a`. The Polymux MCP is wired
  per-launch via `-c mcp_servers.*` (scoped, so your global `~/.codex/config.toml` is untouched).
- **agy** (Antigravity, Gemini-backed) — resume via `--conversation <id>`, mode via `--mode
  accept-edits|plan`. The Polymux MCP is registered once at startup via `agy mcp add` (agy has no
  per-launch MCP flag).
- **Publik** ([publikhq.com](https://publikhq.com), pay-as-you-go) — the normal `claude` CLI pointed
  at Polymux's `/publik/<session>/` route, which holds your key and forwards to Publik's
  Anthropic-compatible API. **Sign in with publik:** at each start, Publik's module
  (`src/publik.js`) runs before the deck, and the browser shows its screen until you've signed in
  with Publik in a browser tab (no Cancel). That gives Polymux its own install key
  (`~/.config/publik/apps/polymux.json`, mode 600) and makes Publik the choice, so there's no key
  to paste and no pay screen; a new install starts at $0.00 and linking adds $0.05 once (a turn
  or two). In New Session, **Use my own key** next to Publik goes back to `~/.publik/key` (or your
  Claude login), and **Use Publik models** switches again. Key order: `PUBLIK_API_KEY`, that
  install key, then `~/.publik/key` (Friday's Connect Publik, or by hand). Each start also sends
  usage counts (`app_opened`, then `active_session` every 30 min, no content); turn them off with
  `DO_NOT_TRACK=1` or `PUBLIK_TELEMETRY=off`. Self-hosting without Publik: `POLYMUX_PUBLIK=off`
  skips the start-up gate, and then nothing contacts Publik until someone picks **Use Publik
  models**. `PUBLIK_SELF_TEST=1 npm start` prints Publik's self-test line and exits. Pick a tier in New Session: **Balanced** (default), **Fast**
  or **Smart**. The CLI gets a
  per-session token, never the key. Publik sessions are Claude sessions to Polymux (status dots,
  History resume, notes), and the burn pill shows your Publik balance with a Top up link.
  Known gaps: no prompt caching, the model calls itself Claude Sonnet, server-side tools
  (WebSearch/WebFetch) may fail, requests are capped at 4 MB, no per-session spend yet (Publik reports the charge only on
  non-streamed replies; the wallet total is exact), and a restored session comes back on Balanced.

Codex and agy launch clean and get the **CLI-agnostic** surface: the in-browser terminal, attach,
kill, rename (Polymux label), snapshot/restore, and remote — everything you'd drive by hand. They
also show busy or idle (read from the transcript the CLI keeps open), resume from the History tab,
and take part in [auto-continue](#usage--cost): Polymux reads their plan limits too, and a Codex or
agy session another CLI carried goes back once its plan resets.

**Cross-CLI notes work** (`POLYMUX_SESSION_MCP=on`): every session — Claude, Codex, *and* agy — is
wired with the read-only Polymux MCP, so any session can `search_sessions`, `list_sessions`, read a
sibling's context, and `save_session_summary` to leave a note on another session (any CLI) that
surfaces the next time it opens/resumes — even if that session is offline. Notes are keyed by the
session's CLI id, so a note left for a Codex or agy session lands the same way it does for Claude.

What's **Claude-only** for now (gaps in what the other CLIs expose, not Polymux limits you can flip):
the **needs-you** state of the status dot (Codex/agy show busy or idle, but a prompt waiting on you
reads as busy), **fork and the session graph** from History (they read Claude transcripts),
**usage/ROI** (Claude-plan specific), and the **shared-browser auto-wire** (Codex/agy get the
Polymux MCP but not the browser MCP). Note delivery to a Codex/agy session needs an id Polymux knows — while it's live
(message it by title), or its conversation id.

## Remote sessions on other hosts

Polymux can also list and attach **tmux sessions running on other machines** (a laptop that
stayed on, another box) — reached over SSH, ideally across your tailnet. They appear in the
terminal sidebar tagged by host, and clicking one attaches through the browser like a local
session. It's **attach-only** for now (no rename/kill/notes).

```bash
# in .env — comma/space-separated; "sshTarget" or "label=sshTarget"
POLYMUX_REMOTE_HOSTS=laptop=me@laptop.tailnet.ts.net devbox
```

Two prerequisites, because a session is only remotely attachable if its terminal is shareable:

1. **Key-based SSH** from the Polymux host to each remote host (Polymux uses `BatchMode=yes`, so
   it never hangs on a password/host-key prompt — set up keys first).
2. **The remote session must run inside tmux.** A bare `claude` in a plain terminal has a PTY
   owned by that terminal — nothing else can attach to it. So start remote work like:

   ```bash
   tmux new -s work claude       # then it shows up in Polymux as "work" on that host
   ```

Polymux lists the remote's tmux sessions with `ssh <host> tmux list-sessions` and attaches with
`ssh -t <host> tmux attach`; resize propagates over SSH. Empty by default — set
`POLYMUX_REMOTE_HOSTS` to enable.

## Serve it on your tailnet (TLS, no open ports)

[`tailscale serve`](https://tailscale.com/kb/1242/tailscale-serve) terminates HTTPS with an
automatic cert and proxies to the local app:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8787
tailscale serve status      # prints the https://<machine>.<tailnet>.ts.net URL
```

Reachable from any device on your tailnet. (If it says "Access denied", run
`sudo tailscale set --operator=$USER` once.) Stop with `tailscale serve --https=443 off`.

## Keep it running (systemd user service)

`setup.sh` can do this for you. Manually:

```bash
# the unit in systemd/ uses placeholders; fill them for your machine:
mkdir -p ~/.config/systemd/user
sed -e "s|__POLYMUX_DIR__|$PWD|g" -e "s|__NODE__|$(command -v node)|g" \
    -e "s|__PATH__|$(dirname $(command -v node)):/usr/local/bin:/usr/bin:/bin|g" \
    systemd/polymux.service > ~/.config/systemd/user/polymux.service
systemctl --user daemon-reload && systemctl --user enable --now polymux
sudo loginctl enable-linger "$USER"     # keep running while logged out
journalctl --user -u polymux -f         # logs
```

The unit sets **`KillMode=process`** on purpose: Polymux's dedicated tmux server runs in the
service's cgroup, so the default `control-group` kill would destroy every session on each restart.
`KillMode=process` stops only the node process and leaves tmux (and your sessions) running across
restarts.

**Scratch files:** Claude's scratchpads live in `~/.local/state/polymux/scratch`, not `/tmp`, so they
survive a reboot and the system's temp cleanup, and don't sit in RAM. They stay until you delete them
in **Storage & cleanup**, which shows the conversation each belongs to. Set `CLAUDE_CODE_TMPDIR` to
keep them elsewhere. Where `/tmp` is a RAM disk, sessions also get `TMPDIR=/var/tmp` for throwaway
files, and Polymux moves scratch already in `/tmp` to disk by itself: it copies a session's folder while
the session works, then, once the session is idle and nothing is running in the folder, leaves a link in its
place, so old paths keep working. Sessions in the *default*, *accept edits* and *plan* modes would be asked
before using scratch through that link, so theirs moves when they're closed. It stops moving when less
than 10 GB of disk would be left.

Codex and Gemini keep no scratchpad, so each of their sessions gets a temp folder of its own,
`/var/tmp/polymux-<uid>/<session>`. Files there survive a reboot; the system clears what's unused for 30 days.

When a session's scratchpad or temp folder passes 500 MB, Polymux asks it to delete what it can make again.
The request rides along with your next message to it, so no session is woken for it, and it isn't sent while
that CLI's plan is over 80% used. It's repeated only after a day, and only if another 500 MB has piled up. On
Publik, which has no plan, the extra step costs a little money. Sessions started before this was added get
it once they're restarted. The request is added by a hook: for Codex, Polymux marks that one hook as trusted in
`~/.codex/config.toml`; for Gemini it adds the hook to `~/.gemini/config/hooks.json`, next to any of yours.

**Remember:** changes to `.env` need `systemctl --user restart polymux`; changes to `src/client/*`
need `npm run build` first. With `KillMode=process`, restarts no longer disturb running sessions.
To pull a new version, run `./update.sh` (see [Updating](#updating)): it rebuilds and restarts
this service for you.

## Exposing on your own domain via Cloudflare (access off-VPN)

A named Cloudflare Tunnel reaches the loopback app with no inbound ports, and Cloudflare Access
gates it at the edge so it's never publicly exposed:

```bash
# 1. install cloudflared, then authenticate + pick your domain (opens a browser)
cloudflared tunnel login
# 2. create the tunnel and route a hostname to it
cloudflared tunnel create Polymux
cloudflared tunnel route dns Polymux claude.example.com
# 3. config pointing at the local app (use a dedicated file if you have other tunnels)
cat > ~/.cloudflared/polymux.config.yml <<YAML
tunnel: <TUNNEL_ID>
credentials-file: $HOME/.cloudflared/<TUNNEL_ID>.json
ingress:
  - hostname: claude.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
YAML
# 4. run it (a systemd user service like Polymux's keeps it up; enable-linger to persist)
cloudflared tunnel --config ~/.cloudflared/polymux.config.yml run
```

Then, in **Zero Trust → Access → Applications**, add a **self-hosted** app for
`claude.example.com` with an **Allow** policy limited to your email (the built-in **One-time PIN**
method emails you a code — no IdP setup needed). Now reaching the hostname requires a Cloudflare
login *before* the app is touched, and the app password is a second layer. Polymux sets `secure`
cookies when it sees `x-forwarded-proto: https`, and WebSockets (the terminal) pass through Access
using the browser's Access cookie, so it all works behind the tunnel. Keep your Tailscale route as
well — on-VPN access is unaffected.

> **Note for the MCP connector:** a Claude.ai remote connector can't complete the OAuth handshake
> through an interactive Access login. Either scope an Access **service token** / bypass for the
> `/mcp` and `/.well-known/*` + `/oauth/*` paths, or reach `/mcp` over the tailnet with a bearer
> token instead.

## Security notes

- All tmux/pty calls use `execFile`/`spawn` with argument arrays — no shell, no injection.
- Session names are validated (`^ccdeck-[A-Za-z0-9]+$`), resume IDs must be UUIDs, and launch/
  upload directories must resolve under `POLYMUX_ROOTS`.
- Transcript text is scrubbed of what looks like a key, token or password (`src/redact.js`, best effort)
  before the MCP returns it. The search index holds only scrubbed text, in a file only you can read
  (`search.db` in the cache folder); what a deleted transcript said leaves it at the next search.
- Single shared password (no multi-user accounts) — layer Cloudflare Access for per-identity control.
- Keep `POLYMUX_BIND=127.0.0.1` so the unauthenticated raw port is never on the network. Treat
  `POLYMUX_MCP_TOKEN` like a password — it can create and drive sessions.

## Project layout

```
src/server.js      Fastify app: static, REST API, auth gate, ws + /mcp routes
src/auth.js        password check + HMAC-signed cookie / token
src/oauth.js       single-user OAuth 2.1 AS for MCP connectors (DCR + PKCE, in-memory)
src/mcp.js         MCP server + tools (search / context / notes / create / resume / send / files)
src/search.js      what was said in every session: a full text index (node:sqlite) kept by a worker thread
src/redact.js      masks keys, tokens and passwords in transcript text
src/sent-files.js  files a session sent the user
src/tmux.js        list/create/kill/rename/preview — wraps tmux (resume, fork, per-CLI launch)
src/providers/     per-CLI adapters (claude.js, codex.js, agy.js) — launch/resume/fork/wire, registry
src/pty.js         websocket ⇄ node-pty(`tmux attach`) bridge
src/agents.js      parse live Claude state (title / mode / session id) from a pane
src/history.js     scans ~/.claude/projects for resumable past sessions
src/notes.js       external note store — save, lineage-match, seed on open, consume
src/handoff.js     build a context handoff (AI summary or transcript) → new/running session
src/graph.js       git-log-style branch/thread graph of a transcript (parsed in a worker thread)
src/usage.js       token usage + API-equivalent cost from transcripts (ROI), mtime-cached
src/pricing.js     live Anthropic token pricing (LiteLLM dataset, disk-cached + fallback)
src/burn.js        shells out to `ccburn --json` for live plan-limit utilization
src/restore.js     snapshot active sessions + restore them after a host reboot
src/remote.js      list + attach tmux sessions on other hosts over SSH (POLYMUX_REMOTE_HOSTS)
src/browser.js     shared-browser lock registry (browser_tabs/claim/release over CDP)
src/reach-emit.js  optional: push "needs input" transitions to a webhook (POLYMUX_FRIDAY_REACH_URL) and the iOS app
src/apns.js        optional: APNs device registry + token-auth push to the iOS app (POLYMUX_APNS_*)
src/origin.js      tags sessions an agent launched over MCP, so they stay out of search/history
src/turn-telemetry.js  hosted tier: per-turn RAM/CPU via CLI hooks (inert unless configured)
src/sw.js          service-worker source (built to public/sw.js by esbuild)
src/storage.js     retention hub — inventory + selective delete of artifacts/transcripts
src/update.js      self-host update check (behind upstream? → dashboard "Update" pill)
src/config.js      env config
src/client/*.js    dashboard + terminal + PWA (bundled by esbuild into public/)
public/*.html      login / dashboard / terminal pages + manifest/icons
ios/               native iOS app + widget + share extension (see iOS app)
systemd/           user-service unit template (filled in by setup.sh)
scripts/           snapshot CLI + screenshot generator
test/              node:test suites (`npm test`)
Dockerfile, docker-compose.yml  container packaging (see Run with Docker)
setup.sh           one-command installer
update.sh          self-host updater (fast-forward, rebuild, restart; rolls back on failure)
```

## Contributing

Issues and PRs welcome — Polymux aims to stay small and dependency-light. See
[CONTRIBUTING.md](CONTRIBUTING.md) for dev setup and conventions, and the
[Code of Conduct](CODE_OF_CONDUCT.md). Please report security issues privately per
[SECURITY.md](SECURITY.md), not as a public issue.

## License

[Apache-2.0](LICENSE).

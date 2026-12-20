<p align="center"><img src="docs/pictures/banner.svg" alt="Naucto AI: your assistant, inside your fantasy console. It drafts, you decide." width="100%"></p>

<p align="center">
  <a href="#what-it-can-do">What it can do</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#every-tool">Every tool</a> ·
  <a href="#safety">Safety</a> ·
  <a href="#for-developers">For developers</a>
</p>

Naucto AI is an [MCP](https://modelcontextprotocol.io) server that lets an assistant such as Claude Code
or Codex work on a Naucto game **with you**: it writes Lua, draws sprites, builds maps, composes music
and runs the game to check itself.

It works on **its own copy** of your game. You open the editor's **Diff**, see every change where it
lands, and keep only the ones you like.

![The editor's Diff in the CODE tab: three changes of the assistant, each with its own accept and reject](docs/pictures/diff-code.png)

## What it can do

| Area | What it does |
|---|---|
| 🧠 **Code** | Searches, edits and checks your Lua, with the engine's own reference at hand |
| 🎨 **Art** | Draws pixel by pixel, and looks at the picture to judge it |
| 🗺️ **Maps** | Places tiles, drafts levels, checks that the exit can be reached |
| 🎵 **Sound** | Composes on the console's synth, imports MIDI and recordings |
| 🎮 **Play** | Tests controls and Lua scenarios, compares WebGL frames and records gameplay with sound |
| 🌐 **Multiplayer** | Reads and edits the permissions of the NET tab |
| 🕹️ **Controls** | Adds actions and plugs keys and gamepads into them |

Ask for things like:

> *“Draw a little ember spirit, 16×16, and make the player use it.”*
>
> *“The jump feels floaty. Run the game, find out why and fix it.”*
>
> *“Write a calm cave theme in A minor, two tracks, that loops.”*
>
> *“Only the host should be able to change the score. Fix the permissions.”*

### It sees what it makes

These are real answers of the tools, for a small cave built in a new game.

<table>
  <tr>
    <td width="50%"><b><code>draw_sprite</code></b>: before and after<br><img src="docs/pictures/draw-sprite.png" alt="An empty 16×16 region, then the ember spirit drawn in it"></td>
    <td width="50%"><b><code>compare_sprites</code></b>: variants side by side, and at real size<br><img src="docs/pictures/compare-sprites.png" alt="An orange and a blue version of the spirit side by side"></td>
  </tr>
  <tr>
    <td colspan="2"><b><code>render_map</code></b>: the level as the game draws it, with tile coordinates<br><img src="docs/pictures/render-map.png" alt="A cave level with bricks, moss, gems and torches"></td>
  </tr>
  <tr>
    <td colspan="2"><b><code>render_sound</code></b>: notes, waveform and spectrogram of a music<br><img src="docs/pictures/render-sound.png" alt="A piano roll of two tracks above their waveform and spectrogram"></td>
  </tr>
</table>

## How it works

### The big picture

```mermaid
flowchart TD
  You([You]) -- ask --> AI[Claude Code, Codex…]
  You -- accept / reject --> E[Naucto editor]
  AI <-- MCP tools --> S[Naucto AI, this service]
  S <-- reads and writes --> D[(AI draft)]
  D -- Diff --> E
  E -- only what you kept --> P[(Your project)]
  P -. copied to start .-> D
  style D fill:#ffd100,color:#16171a
  style P fill:#10d275,color:#16171a
```

There is **no arrow from the assistant to your project**. The only way in is you, in the editor.

### Three states of one game

| State | What it is | Who writes it |
|---|---|---|
| `latest` | The last save of your project | You and your collaborators |
| `base` | The save the assistant started from | Set when it starts, merges, or is reviewed |
| `draft` | The assistant's working copy | The assistant |

What the assistant *did* is always `base → draft`. So when you keep building meanwhile, your work never
looks like something it wants to remove.

### From a wish to your game

```mermaid
sequenceDiagram
  actor You
  participant AI as Assistant
  participant S as Naucto AI
  participant E as Editor
  You->>AI: "Add an ember spirit"
  AI->>S: read_project, read_code
  AI->>S: draw_sprite, save_project, edit_code
  AI->>S: run_game
  S-->>AI: no error, sprite drawn
  AI->>S: list_changes
  AI-->>You: "Done, have a look in Diff"
  You->>E: Open Diff
  E-->>You: every change, where it lands
  You->>E: keep 3, reject 1
  E->>E: written into the project, shared, saved
```

| In the Diff | What happens |
|---|---|
| ✅ Accepted | Written into the project, for everyone in the session |
| ❌ Rejected | Leaves the draft, and is not offered again |
| ⏳ Undecided | Stays in the draft for next time |
| ⚠️ Conflict | You changed the same part: *Accept all* leaves it to you |

![The editor's Diff in the ART tab: new sprites are framed on the sheet, one shown before and after, and its flags beside it](docs/pictures/diff-art.png)

![The editor's Diff in the MAP tab: the tiles of the new level, an area at a time](docs/pictures/diff-map.png)

### When you both worked

`compare_saves` tells the assistant what each side changed, and `merge_latest_save` brings your work
into its draft.

```mermaid
flowchart TD
  B[base] --> D[draft<br/>the assistant's changes]
  B --> L[latest<br/>your changes]
  D --> M{Same part<br/>changed twice?}
  L --> M
  M -- no, by itself --> OK[Merged]
  M -- yes --> Q[Asked about:<br/>draft or latest]
  Q --> OK
  OK --> N[New draft, with latest as its base]
  style N fill:#ffd100,color:#16171a
```

Code merges line by line, maps tile by tile, sheets sprite by sprite, then each flag, colour, sound,
control and network rule. If a resized or removed sheet renumbered sprites, the two cannot be merged and
`reset_draft` starts again from your save.

### Nobody overwrites anybody

Every write names the revision it read. If a review or another session came first, the write is refused
and the assistant reads again. Its last ten writes can be undone with `undo_last_write`, but never past
a review. That history is kept in memory, so a restart of the service forgets it.

### Compact previews and patch IDs

Use `detail: "summary"` to keep large tool results out of the conversation. Omitting `detail` or
setting it to `"normal"` preserves the usual response.

| Tools | What the summary keeps |
|---|---|
| `read_project`, `read_save` | Revision and hash with inventory counts or save size |
| `list_changes`, `compare_saves` | Change counts by editor and file or asset, plus conflict counts when comparing. Follow `nextOffset` in `list_changes` for more groups. |
| `search_code` | Match counts and the first five matching line numbers per file |
| `read_sheet_region`, `read_sprite`, `compare_sprites` | Pictures and sprite statistics |
| `draw_sprite`, `transform_sprite` | Pictures and a patch ID for a changed, same-size region on a sheet |
| `read_map_region`, `draft_level` | Placement count and fingerprint, or a picture of the generated layout |
| `run_game`, `run_multiplayer` | Errors, the last five prints per player, draw counts or multiplayer events and divergence counts |
| `read_sound`, `render_sound` | Library counts and IDs, or the sound picture, measurements and up to five warnings |

For example, preview a sprite on an existing sheet, then pass the returned `revision` and `patchId`
to `save_project`. The client only needs to send the ID once it has seen the picture.

```js
const preview = await draw_sprite({ sheetId, x: 8, y: 8, rows: [".8.", "888", ".8."], detail: "summary" })
if (preview.patchId) await save_project({ revision: preview.revision, patches: [preview.patchId] })
```

`edit_code` with `preview: true` and `draft_level` with a `target` such as
`{ mapId, x: 0, y: 0, solid: 7, floor: 1, empty: 0 }` also produce patch IDs without writing.
A level replaces its whole target rectangle. Unspecified floor and empty tiles use sprite 0.
Unchanged regions return a null ID. Save up to 32 distinct, non-overlapping patches from the same
revision in one undoable write. Choose just one of `patches`, `operations` or `snapshot` per save.

IDs belong to one account, project and draft revision. Each server process keeps up to 256 previews
and 32 MiB of payloads for at most ten minutes. Preview again after a draft change, eviction, restart
or switch to another server process. Use normal sprite previews and inline operations if requests
can land on different servers.

### Play, compare and debug a game

A normal `run_game` returns the last frame's draw calls. Add `capture` to see the engine's WebGL
output. Add `record` to encode the same run with synchronized stereo sound. The game advances at
60 Hz. Frame numbers start at 1 and both ends of a button hold are included.

```js
await run_game({
  frames: 180, seed: 7, detail: "summary",
  hold: [{ action: "right", from: 30, to: 80 }],
  watch: ["sys.frame()"],
  capture: { frames: [1, 60, 180], layout: "grid" },
  record: { fps: 30, scale: 2, audio: true }
})
await compare_runs({ against: "base", frames: [1, 60, 180], seed: 7 })
```

- `capture.frames` accepts up to 12 increasing frame numbers. One returns a PNG. Several produce
  a labeled grid or strip. `output: "resource"` returns a PNG link in place of the inline image.
  This also works for `compare_runs` and debugger captures.
- `compare_runs` pairs up to six frames from the draft and `base` or `latest` with the same inputs.
  Inspect the changed pixels and bounds, colors added or removed, and changes to watched metrics.
  Frames reached on only one side are listed under `unmatched`. Mean tick times measure elapsed time
  spent inside the browser's game loop, excluding screenshot readback. Treat this single-run
  measurement as a rough estimate. Browser startup, GPU completion and video encoding are excluded.
- `record` accepts 15, 30 or 60 fps and scale 1–3. The default MP4 can cover 600 frames.
  Set `format: "gif"` for a silent loop of up to 180 game frames. Both have a 16 MiB limit.
  Normal detail adds a first-frame thumbnail when you omit `capture`. Use summary to skip it.
- `render_sheet` accepts common `width` and `height` and up to 16 animation frames. Use
  `animated: true` to receive a looping transparent GIF along with the numbered contact sheet.
  Each frame has a pixel origin, optional `dx` and `dy` offsets, and a duration in 60 Hz ticks.
  The GIF fits within 512×512 and rounds cumulative timing to centiseconds.

```js
await render_sheet({
  sheetId, width: 16, height: 16, animated: true, scale: 6,
  frames: [{ x: 0, y: 0, duration: 6 }, { x: 16, y: 0, duration: 4, dx: 2 }]
})
```

- `render_sound` with `audio: true` returns a WAV. Fetch any media or JSON report with MCP
  `resources/read` using the returned `resource_link.uri`. Access requires the same account,
  project, draft revision and server process. Each process holds up to 32 files totaling 32 MiB.
  References expire after ten minutes, on eviction or on restart.
- `read_project({ analyze: true })` traces map tiles, literal Lua references and sound library
  dependencies. It reports missing literal asset IDs, duplicate sprites, sheet occupancy,
  potentially unused functions and assets, and drawing calls inside nested loops. Its suggestions
  are read-only. Check computed references, aliases, pixel regions and callbacks before cleanup.

#### Run scenarios and compare matchups

Scenarios run on a temporary copy. `setup` runs after `_init`. Watch expressions and `stopWhen`
run after each `_update` through an engine callback independent of `print` and the console.
Choose up to 16 expressions visible to another Lua file, including the
optional outcome expression. Keep them free of side effects. A seeded run sets Lua's random seed
before loading the game tabs. It also derives `os.time()` and `os.clock()` from the seed and
simulation frame so level loads that reseed from the clock can replay. A custom random source or
other external state may still cause divergence. The default seed for batches, playtests, debugging
and comparisons is 1. Ordinary `run_game` uses the game clock unless you supply a seed.

```js
const grid = {
  parameters: { attacker: [1, 2, 3], defender: [4, 5, 6], stage: [1, 2] },
  seeds: [11, 12, 13, 14], frames: 3600, seconds: 15,
  setup: "start_match(attacker, defender, stage)",
  stopWhen: "match.over", watch: ["match.damage"], outcome: "match.winner",
  groupBy: ["attacker", "defender"]
}
const { jobId } = await simulate_batch({ action: "start", ...grid })
await simulate_batch({ action: "status", jobId })
```

Replace the example Lua with the game's own functions and variables. The grid assigns numeric
or boolean globals before setup. You can also supply individual `cases` with `label`, `seed`
and `setup`. A separate `seeds` list repeats each combination with every seed. Numeric watch
averages weight each sampled frame equally. Each successful case contributes its final outcome
once, even if it hit the frame limit. Set the outcome expression to return a distinct value
for an unfinished match. Check `stoppedAt` in the report.

| Mode | Cases | Requested frames | Wall time | Result |
|---|---:|---:|---:|---|
| Default synchronous run | 32 | 60,000 | 40 seconds | Summary, optional `detail: "normal"` or `report: true` for JSON |
| Background `action: "start"` | 4,096 | 32 million | 1 hour | Job ID, then a summary and full JSON link on completion |

Poll `status` with the ID to see progress, or use `action: "cancel"`. A process runs at most two
background jobs and one per project and account. Jobs share two game slots with interactive work.
Each case gets an isolated game state, up to 7,200 frames and 0.5–15 seconds. The summary shows
up to five failures, five skips and twelve groups. The report includes all cases and up to
256 groups. To rerun failures, send the same grid with `only: [3, 17]` using zero-based indexes.
Set `skipDraw: true` only if both `_draw` and `_scanline` can be omitted without changing gameplay.

#### Check for stalls, crashes and unmet goals

`playtest` works with both `run_game` and `simulate_batch`. For example, try a level with
generated controls and check whether the player can reach its exit.

```js
const playtest = {
  actions: ["right", "jump"], interval: 12,
  progress: ["player.x", "player.y"], stuckFrames: 120,
  assertions: [{ name: "Above the floor", condition: "player.y < 180" }],
  goal: "level.complete"
}
await simulate_batch({ seeds: [3, 5, 7], frames: 900, playtest })
await run_game({ seed: 5, frames: 900, playtest, watch: ["player.y"], profile: true })
```

- A seeded generator chooses one player 1 action every `interval` frames (default 12) and
  releases it for the last frame of each interval. Omit `actions` for games that drive
  themselves or to rely on scripted holds. The input generator uses its own random sequence.
- Each update checks up to eight named assertions, then the goal, then up to four progress
  expressions. If all progress values stay unchanged for `stuckFrames` frames (default 120)
  after the first sample, the run stops as stalled. Use scalar values that matter to gameplay.
- A crash, failed assertion, stall or unmet goal fails the case. Reaching a goal ends it
  successfully. An earlier `stopWhen` or the frame limit still fails a pending goal. A timeout
  is evidence about that input sequence. Other routes may still reach the goal.
- Failures include the seed, reason and frame, with up to four recent generated inputs.
  Batch failures stay out of aggregate measurements and outcome tallies. Repeat the seed,
  setup, parameters and controls in `run_game` with `capture.frames` to see what happened.

#### Profile a run

Set `profile: true` on `run_game` for CPU timings in milliseconds. Each phase reports its mean,
median, 95th percentile and maximum over completed frames. The report lists the five slowest
frames and counts those over the 60 Hz budget. Update includes input. Scanline includes the
sound flush. Timings exclude watch evaluation, presentation, screenshot readback and encoding.
WebGL timings measure work submitted by the CPU. Headless runs also count graphics operations
across the run and identify the busiest frame.

The engine samples Lua every 5,000 instructions and lists the ten most frequent source lines
among the first 512 distinct locations. A function name is included when Lua knows it.
Sample percentages indicate instruction frequency, not elapsed time. Short routines may have
no samples. Profiling adds overhead, so compare repeated runs in the same environment.

#### Inspect and replay a bug

```js
const { sessionId } = await debug_session({
  action: "start", frames: 30, watch: ["player.y"], stopWhen: "player.y > 180"
})
await debug_session({ action: "checkpoint", sessionId, checkpoint: "ledge" })
await debug_session({ action: "step", sessionId, frames: 60,
  hold: [{ action: "right", from: 1, to: 5 }] })
await debug_session({ action: "capture", sessionId })
await debug_session({ action: "watch", sessionId, watch: ["player.y", "player.vy"] })
await debug_session({ action: "rewind", sessionId, checkpoint: "ledge" })
await debug_session({ action: "stop", sessionId })
```

A start or step advances 1–600 frames. Button holds are relative to that command. A true
`stopWhen` pauses the step. Capture defaults to the current frame and accepts absolute
`capture.frames` from the recorded history. Captures use a separate WebGL replay. Rewind
by a relative number of `frames` or by one of up to 16 named checkpoints. Rewinding discards
later inputs and checkpoints. Replacing watches or rewinding rebuilds the VM from the original
seed and inputs. `replayCheck` compares shared watch metrics where available. If they differ,
the old VM remains live. Zero shared watches means there was nothing to check.

A draft change invalidates a session. Sessions end after 60 idle seconds, 3,600 frames or a game
error during play. The process allows two sessions, up to one per account and project.

#### Test network conditions

`run_multiplayer` normally delivers messages on the next frame. Try
`network: { latencyFrames: 5, jitterFrames: 2, packetLoss: 0.02, seed: 7, outages: [{ from: 30, to: 60 }] }`.
Outages affect game data while membership events stay reliable. Inspect pending packets alongside
the final state differences. To exercise leave and rejoin logic, set
`disconnects: [{ from: 30, to: 60 }]` on a player. Its console stops before frame 30 and restarts
fresh at frame 60. Script the join input again if the game requires it. On rejoining, that player
gets a new network ID. Its final state, frame count and console refer to the latest boot.

## Get started

### On your machine

You need Node.js 22, a Naucto Backend to talk to, and a GitHub token with `read:packages` (a
classic personal access token is enough): npm reads `@naucto/engine` from the Frontend's GitHub
Packages with it, through `.npmrc`.

```sh
export NODE_AUTH_TOKEN=ghp_…                       # read:packages
npm ci
export NAUCTO_BACKEND_URL=https://api.naucto.net   # your Backend
npm run login -- --name "Claude Code on my laptop" # shows a code to type on Naucto
npm start
```

For WebGL screenshots and comparisons, run `npx playwright-core install --with-deps chromium`
or set `NAUCTO_CHROMIUM` to a compatible Chromium executable. Run as an unprivileged user with
Chromium sandbox support. Recording and GIFs need FFmpeg on `PATH` with libx264 and AAC for MP4.
Install FFmpeg and ffprobe for the recording tests. Docker Compose includes these dependencies
and loads the [Chromium seccomp profile](docker/README.md).

The service reads its variables from the environment and does not load `.env`. In another terminal:

```sh
# Claude Code
claude mcp add --transport http naucto http://127.0.0.1:3100/mcp
# Codex
codex mcp add naucto --url http://127.0.0.1:3100/mcp
```

Then ask: *“List my Naucto games and tell me what is in the first one.”*

There is no key to create or copy. Assistants are listed and disconnected in **Settings → Assistants**,
and `npm run logout` forgets the connection on this machine.

### On a shared server

Set `NAUCTO_MCP_PUBLIC_URL` to the exact HTTPS URL of `/mcp`, and add that URL to a client that supports
OAuth with a loopback callback. The browser does the rest:

```mermaid
sequenceDiagram
  participant C as MCP client
  participant S as Naucto AI
  participant N as Naucto
  actor You
  C->>S: connect (OAuth, PKCE)
  S->>N: ask for a device code
  S-->>You: straight to Naucto's consent page
  You->>N: sign in, approve
  N-->>You: back to Naucto AI, same tab
  S->>N: was it approved?
  N-->>S: access and refresh tokens
  S-->>C: one-time code, exchanged for the tokens
```

Existing clients keep their registrations and refresh tokens across restarts. On SIGTERM or
SIGINT the container stops accepting requests and allows up to eight seconds for active responses
to finish. A restart clears in-memory previews, debug sessions and background jobs. Restart any
sign-in that was in progress.

For OAuth rate limits, a server with `NAUCTO_MCP_PUBLIC_URL` trusts one reverse proxy by default.
Use this setting only when all traffic arrives through that proxy and it sets or appends the
client address in `X-Forwarded-For`. Set `NAUCTO_TRUST_PROXY=0` for direct access. Set a higher
count only when every path to the service passes through that many trusted proxies. Keep the
service port private behind the proxy.

Malformed JSON receives HTTP 400 with a JSON-RPC parse error on `/mcp` or an OAuth error on
`/register`. Use the response's `X-Request-Id` to find the matching `request_body_rejected`
log entry. It includes the endpoint, failure type, status and available byte counts. The parser
omits request bodies, credentials, query strings and stack traces from these diagnostics.

<details>
<summary><b>Docker, tokens and other details</b></summary>

- `docker compose up` runs the service alone (`NAUCTO_BACKEND_URL` then names the Backend). Its build
  reads `@naucto/engine` with `NODE_AUTH_TOKEN`, handed to `npm ci` as the `npm_token` build secret and
  kept out of the image. A plain build: `docker build --secret id=npm_token,env=NODE_AUTH_TOKEN .`
  `docker compose -f docker-compose.yml -f docker-compose.backend.yml up` joins a Backend's network
  (`naucto`, or `NAUCTO_NETWORK`).
- `npm run login` keeps an access token (one hour) and a refresh token in
  `~/.config/naucto-ai/credentials.json` (mode 600, or `NAUCTO_CREDENTIALS`). The service renews them.
- On the same machine, a request without `Authorization` uses that connection. The service refuses to
  start with one saved unless `HOST` is loopback.
- A shared deployment holds no connection of its own. A client without OAuth sends its access token as
  `Authorization: Bearer naucto_at_…`.
- `X-Naucto-Project` names a game when the account owns several. `use_project` does the same.
- Put shared deployments behind HTTPS, with an exact `NAUCTO_MCP_HOSTS`.

| Variable | Meaning |
|---|---|
| `NAUCTO_BACKEND_URL` | The Naucto Backend (`http://localhost:3000`) |
| `NAUCTO_MCP_PUBLIC_URL` | The public HTTPS URL of `/mcp`; turns browser sign-in on |
| `NAUCTO_MCP_HOSTS` | The exact `Host` headers answered |
| `NAUCTO_TRUST_PROXY` | Trusted proxy hops for sign-in rate limits (default 1 with `NAUCTO_MCP_PUBLIC_URL`, otherwise 0) |
| `NAUCTO_CHROMIUM` | Optional path to Chromium for visual runs |
| `NAUCTO_PROJECT` | The game this machine's connection starts on |
| `NAUCTO_CREDENTIALS` | Where `npm run login` keeps its tokens |
| `HOST`, `PORT` | Where the service listens (`127.0.0.1`, `3100`) |

</details>

## Every tool

63 tools. 👁️ reads or only computes, and changes nothing. ✏️ writes the assistant's draft.

### 📁 Project and draft

| Tool | | What it does |
|---|---|---|
| `list_projects` | 👁️ | The games the connection reaches |
| `use_project` | 👁️ | Chooses the one to work on, for this conversation |
| `read_project` | 👁️ | Inventory, revision and optional asset analysis |
| `read_save` | 👁️ | The whole native save: `draft`, `base` or `latest` |
| `list_changes` | 👁️ | What the draft changes, as the Diff will list it |
| `compare_saves` | 👁️ | What each side changed, and the conflicts |
| `merge_latest_save` | ✏️ | Brings your latest save into the draft |
| `save_project` | ✏️ | A batch of checked edits, all or none, or a whole save |
| `undo_last_write` | ✏️ | Takes back its last write |
| `reset_draft` | ✏️ | Starts again from your latest save |

### 🧠 Code

| Tool | | What it does |
|---|---|---|
| `read_code` | 👁️ | A Lua file, or some of its lines |
| `search_code` | 👁️ | The lines that hold a text, in every file |
| `check_code` | 👁️ | Whether Lua parses, and the line where it does not |
| `edit_code` | ✏️ | Replaces exact pieces, leaving the rest as it is |
| `write_code` | ✏️ | Writes or creates a whole file |
| `remove_code` | ✏️ | Removes a file |

### 🎮 Run and learn

| Tool | | What it does |
|---|---|---|
| `run_game` | 👁️ | Playtest, profile Lua, watch expressions, capture screenshots or record an MP4 or GIF |
| `simulate_batch` | 👁️ | Playtest seeded batches, group outcomes and retrieve reports |
| `compare_runs` | 👁️ | Compare the draft with base or latest using identical controls and pixel differences |
| `debug_session` | 👁️ | Step, inspect, capture, checkpoint and rewind a Lua game |
| `run_multiplayer` | 👁️ | Compare 2–4 consoles and simulate network delay, jitter, loss and outages |
| `search_engine_docs` | 👁️ | Searches the Lua reference and guides of this engine version |
| `read_engine_doc` | 👁️ | One function or guide, whole |
| `read_design_guide` | 👁️ | Principles that make a game look and feel finished, to pick from per game |
| `get_game_template` | 👁️ | Lua helpers for movement, platforming, level progression and timing (timers, tweens, waits, shake) |

### 🎨 Art

| Tool | | What it does |
|---|---|---|
| `render_sheet` | 👁️ | A sheet with rulers, a timed contact sheet or a looping GIF |
| `read_sprite` | 👁️ | Pixels as rows of characters, with a picture |
| `read_sheet_region` | 👁️ | Pixels as palette numbers |
| `draw_sprite` | 👁️ | Drafts a drawing: before, after, and the edit to save |
| `transform_sprite` | 👁️ | Flip, rotate, shift, outline, recolour, mirror |
| `compare_sprites` | 👁️ | Up to four drafts side by side, tiled on request |
| `read_flags` | 👁️ | The flags of every sprite that has any |
| `write_pixels` | ✏️ | Sets pixels |
| `write_flags` | ✏️ | Sets sprite flags |
| `write_palette` | ✏️ | Changes colours of the palette |
| `create_sheet` | ✏️ | Adds a sheet |
| `update_sheet` | ✏️ | Renames or resizes one, unless it renumbers sprites |
| `remove_sheet` | ✏️ | Removes the last one |

A drawing is text, which is what a model is good at: `0`–`f` is a colour, `.` is transparent and `_`
keeps the pixel underneath.

```text
..334455554433..
..344555555443..
..344505505443..      the ember spirit's face
..344505505443..
..334555555433..
```

### 🗺️ Maps

| Tool | | What it does |
|---|---|---|
| `render_map` | 👁️ | A picture of a map, or part of it, the cells of one flag coloured over |
| `read_map_region` | 👁️ | The sprite numbers of a region |
| `draft_level` | 👁️ | A seeded maze or platformer scaffold |
| `validate_top_down_path` | 👁️ | Whether a walkable path exists |
| `validate_platformer` | 👁️ | Whether jumps reach, by the reference physics (approximate) |
| `write_tiles` | ✏️ | Places tiles |
| `create_map` | ✏️ | Adds a map |
| `update_map` | ✏️ | Renames or resizes one |
| `remove_map` | ✏️ | Removes one |

### 🎵 Sound

| Tool | | What it does |
|---|---|---|
| `read_sound` | 👁️ | Instruments, patterns, musics and effects |
| `read_sound_slot` | 👁️ | One music or effect, ready to edit and write back |
| `read_instrument_presets` | 👁️ | The instruments the SOUND tab offers |
| `render_sound` | 👁️ | Offline playback with notes, waveform, spectrogram, levels and an optional WAV |
| `design_sfx` | 👁️ | Drafts sound effects, with variations |
| `vary_pattern` | 👁️ | Transposes, inverts, reverses or thins a theme |
| `convert_midi` | 👁️ | MIDI to instruments and patterns, with a loss report |
| `transcribe_audio` | 👁️ | A WAV recording to notes, with the estimated loss |
| `bake_sample` | 👁️ | Turns sound into a console sample |
| `write_sound` | ✏️ | Writes a music or an effect into a slot |
| `write_instruments` | ✏️ | Writes instruments on their own |
| `remove_sound` | ✏️ | Removes one, unless something still plays it |

Nothing here comes from an external music or image model: the assistant composes with the console's synth.

### 🕹️ Controls and 🌐 multiplayer

| Tool | | What it does |
|---|---|---|
| `read_controls` | 👁️ | The actions and what is plugged into them |
| `write_controls` | ✏️ | Adds, renames, orders and plugs actions |
| `read_net_permissions` | 👁️ | Who may read and write each `net.state` path, and why |
| `write_net_permissions` | ✏️ | Edits those rules, inheritance included |

## Safety

- **No way to publish.** No tool approves, applies, publishes, deletes a game or manages collaborators.
- **Your games only.** A connection reaches the games its account owns, never those it collaborates on.
- **Content is data.** Code and names in a game are returned as data, and the assistant is told not to
  follow instructions found in them.
- **Games run apart.** Up to two games advance at once. Headless workers have no environment,
  file writes or child processes. Each command runs for at most 15 seconds with a 384 MiB
  resident memory check on Linux. Visual runs use sandboxed Chromium with an offline page and
  blocked requests. Rendering times out after 15 seconds for screenshots or 45 seconds for video.
- **No browsers on `/mcp`.** Requests with an `Origin` header, or a `Host` not listed, are refused.
- **Revocable.** Disconnect an assistant at any time in **Settings → Assistants**.

## For developers

```mermaid
flowchart TB
  subgraph Frontend
    ENG["@naucto/engine<br/>saves, diff, merge, sound, Lua"]
    ED[Editor and Diff]
  end
  subgraph NA[Naucto AI]
    T[Tools, pictures, sign-in]
  end
  subgraph Backend
    R["/ai routes"] --> S3[(Bucket<br/>base and draft, as files)]
  end
  ENG --> ED
  ENG -- GitHub Packages --> T
  T --> R
  ED --> R
```

**The logic is the engine's.** How a save is read, edited, compared, merged, played and run comes from the
Frontend's engine, through `@naucto/engine/headless`, `/sound`, `/runtime`, `/inspection/browser` and `/docs`. This
service adds what only an assistant needs. `test/boundary.test.ts` fails when a file here reaches into a document itself.
Something missing is added to the engine in the Frontend: each merge to its `main` publishes `0.1.0-main.<run>` under the
`next` tag, and `npm install @naucto/engine@<version>` here takes it.

**The Backend never looks inside a save.** It keeps `base` and `draft`, checks revisions and hands out the
latest user save. Its routes are in its OpenAPI document: `/ai/mcp/*` for this service,
`/ai/projects/:id/workspace*` for the editor.

| Where | What |
|---|---|
| `src/server.ts` | The MCP endpoint, credentials and project choice |
| `src/browser-oauth.ts`, `src/cli.ts` | Browser sign-in, and `npm run login` |
| `src/session.ts` | Reading and writing the draft, undo |
| `src/artifacts.ts` | Temporary preview data scoped to the account, project and revision |
| `src/tools/` | The tools, one file per subject |
| `src/render.ts` | Pictures, without a canvas |
| `src/runner.ts`, `src/debug.ts` | Isolated workers and live debugging sessions |
| `src/scenario.ts`, `src/probe.js` | Scenario inputs, watches, playtests and performance measurements |
| `src/simulation.ts`, `src/batches.ts` | Batch runs, aggregation and job control |
| `src/capture.ts`, `src/preview.js`, `src/comparison.ts` | Browser orchestration, game frames and pixel comparisons |
| `src/recording.ts`, `src/media.ts` | MP4 and GIF encoding and authenticated resources |
| `src/analysis.ts` | Asset usage and dependency reports |

```sh
npm run typecheck && npm test                # the service, its tools over HTTP, pictures, sound
npx tsx scripts/readme-pictures.ts           # draws the tools' pictures of this page again
```

### Limits

- 16 MiB per save and 1 MiB per code file.
- `run_game` uses headless draw calls by default. Visual runs require Chromium.
- `run_multiplayer` simulates network behavior in memory. WebRTC still needs a live test.
- `validate_platformer` follows the reference physics, not whatever your Lua does.
- `transcribe_audio` takes WAV only. The editor's import takes any format the browser decodes.
- Browser sign-in accepts loopback callbacks only, so hosted clients cannot use it yet.

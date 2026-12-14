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
| 🎮 **Play** | Runs the game with buttons held, and reads errors, prints and draw calls |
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

## Get started

### On your machine

You need Node.js 22, and a Naucto Backend to talk to.

```sh
npm ci
export NAUCTO_BACKEND_URL=https://api.naucto.net   # your Backend
npm run login -- --name "Claude Code on my laptop" # shows a code to type on Naucto
npm start
```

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

A client registration is its own identifier and refresh tokens are the Backend's, so a restart of the
service disconnects no one. Only a sign-in in progress has to be started again.

<details>
<summary><b>Docker, tokens and other details</b></summary>

- `docker compose up` runs the service alone (`NAUCTO_BACKEND_URL` then names the Backend).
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
| `NAUCTO_PROJECT` | The game this machine's connection starts on |
| `NAUCTO_CREDENTIALS` | Where `npm run login` keeps its tokens |
| `HOST`, `PORT` | Where the service listens (`127.0.0.1`, `3100`) |

</details>

## Every tool

60 tools. 👁️ reads or only computes, and changes nothing. ✏️ writes the assistant's draft.

### 📁 Project and draft

| Tool | | What it does |
|---|---|---|
| `list_projects` | 👁️ | The games the connection reaches |
| `use_project` | 👁️ | Chooses the one to work on, for this conversation |
| `read_project` | 👁️ | What the game holds, with its revision |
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
| `run_game` | 👁️ | Runs frames with controls held: errors, prints, draw calls |
| `run_multiplayer` | 👁️ | The same as 2 to 4 players in one session: each one's errors, prints and `net.state`, and where they differ |
| `search_engine_docs` | 👁️ | Searches the Lua reference and guides of this engine version |
| `read_engine_doc` | 👁️ | One function or guide, whole |
| `read_design_guide` | 👁️ | Principles that make a game look and feel finished, to pick from per game |
| `get_game_template` | 👁️ | Lua helpers for movement, platforming, level progression and timing (timers, tweens, waits, shake) |

### 🎨 Art

| Tool | | What it does |
|---|---|---|
| `render_sheet` | 👁️ | A picture of a sheet, with rulers |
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
| `render_sound` | 👁️ | Plays it offline: notes, waveform, spectrogram, levels |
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
- **Games run apart.** `run_game` and `run_multiplayer` use a separate process with no environment, no writing and no other
  process, stopped after 15 seconds or past 384 MB. Two run at once.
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
  ENG -- packed in vendor/ --> T
  T --> R
  ED --> R
```

**The logic is the engine's.** How a save is read, edited, compared, merged, played and run comes from the
Frontend's engine, through `@naucto/engine/headless`, `/sound`, `/runtime` and `/docs`. This service adds
what only an assistant needs. `test/boundary.test.ts` fails when a file here reaches into a document itself.
Something missing is added to the engine, then packed again (see [`vendor/README.md`](vendor/README.md)).

**The Backend never looks inside a save.** It keeps `base` and `draft`, checks revisions and hands out the
latest user save. Its routes are in its OpenAPI document: `/ai/mcp/*` for this service,
`/ai/projects/:id/workspace*` for the editor.

| Where | What |
|---|---|
| `src/server.ts` | The MCP endpoint, credentials and project choice |
| `src/browser-oauth.ts`, `src/cli.ts` | Browser sign-in, and `npm run login` |
| `src/session.ts` | Reading and writing the draft, undo |
| `src/tools/` | The tools, one file per subject |
| `src/render.ts` | Pictures, without a canvas |
| `src/runner.ts` | Games run in a process of their own |

```sh
npm run typecheck && npm test                # the service, its tools over HTTP, pictures, sound
npx tsx scripts/readme-pictures.ts           # draws the tools' pictures of this page again
```

### Limits

- 16 MiB per save and 1 MiB per code file.
- `run_game` has no sound and no pixels: it reports draw calls.
- `run_multiplayer` delivers every message in one frame: it tests neither WebRTC nor lag.
- `validate_platformer` follows the reference physics, not whatever your Lua does.
- `transcribe_audio` takes WAV only. The editor's import takes any format the browser decodes.
- Browser sign-in accepts loopback callbacks only, so hosted clients cannot use it yet.

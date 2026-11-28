# Naucto AI

A shared MCP service that lets an assistant (Claude Code, Codex, any MCP client) work on a Naucto
project: read it, draw sprites and compose sound with tools that show the result as pictures, and
edit an isolated working save.

The assistant edits its own **persistent native save**. It never writes the user's project.
`read_project` reads that draft by default; the assistant can inspect the common base and the latest
user save too. `write_code`, `write_pixels`, `write_tiles` and `write_sound` use the shared engine
classes to save immediately. `save_project` also accepts a full native state or editing commands.
There is no `propose_changes` tool anymore. Write/merge results contain only revision/hash metadata;
only an explicit `read_save` exports the full native snapshot, so large samples do not flood every response.

`compare_saves` reports three-way differences; `merge_latest_save` imports independent user changes
and asks for explicit `draft`/`latest` choices on conflicts. A large imported audio bank can be taken
whole, including samples and references. All of this runs here, with the engine: the Backend only
keeps the states (`base`, `draft`) and hands out the latest user save; it never reads inside them.

A person reviews the draft in the editor's diff mode: the draft is set against the open document,
each change accepted or rejected (a code hunk, a sprite, a map area, a sound entry, a net rule), the
kept ones written through the normal editing session. The editor then hands back the next base and
the next draft, so a rejected change is not offered again and an undecided one stays.

```text
Claude / Codex → MCP (engine: reads, edits, compare, merge) → isolated AI save (Backend/PostgreSQL)
                                                                   ↕
                   editor diff mode (accept / reject) → open document → ordinary save
```

## Repositories

```
EIP/
  Backend/    NCTO-320-ai-workspace — device-code connections, AI base/draft saves, review hand-back, provenance (NestJS + Prisma)
  Frontend/   NCTO-320-naucto-ai    — diff mode in every editor, and the engine's Node package (Angular)
  Naucto-AI/  this repository — MCP service, pictures, offline synth
```

The offline synth, MIDI importer, audio transcriber and sample codec are imported from
`@naucto/engine/sound`, the same engine sources as the Frontend, and saves are read and written
through `@naucto/engine/headless` (`openState`). The Node distribution is pinned
under `vendor/`; there are no copied engine source files to synchronise.
See `vendor/README.md` and the Frontend engine's `pack:node` command to update it.

## Running it

1. **Backend**: apply migrations (`npx prisma migrate deploy`).
2. **Frontend**: the editor's DIFF switch compares the project with "AI changes" (the draft).
3. **This service**: `npm ci`, export the variables in `.env.example` (it does not load `.env`), then
   `npm start`. Or `docker compose up` on its own (`NAUCTO_BACKEND_URL` then names the Backend), or
   `docker compose -f docker-compose.yml -f docker-compose.backend.yml up` to join a Backend's network
   (`naucto`, or `NAUCTO_NETWORK`).
4. **Connect the machine** with a code, the way `codex login --device-auth` does it:

   ```sh
   NAUCTO_BACKEND_URL=https://api.naucto.net npm run login -- --name "Codex on my server"
   ```

   It prints a code such as `WDJB-MJHT` and the page to type it on (`/assistant/connect`). Sign in
   to Naucto there, check the name, approve. The command then keeps an access token (one hour) and
   a refresh token in `~/.config/naucto-ai/credentials.json` (mode 600, or `NAUCTO_CREDENTIALS`);
   the service renews them itself. The connection belongs to the account, not to a game: it reaches
   every project the account owns and is revoked in **Settings → Assistants**. `npm run logout`
   forgets it on this machine. There are no keys to create or copy.
5. Register the service in your client. On the same machine nothing is sent: a request without
   `Authorization` uses the machine's connection, and the service refuses to start with one saved
   unless `HOST` is loopback.

   ```sh
   # Claude Code
   claude mcp add --transport http naucto http://127.0.0.1:3100/mcp
   # Codex
   codex mcp add naucto --url http://127.0.0.1:3100/mcp
   ```

   A shared deployment holds no connection of its own: each client runs `npm run login` where it
   lives and sends its access token as `Authorization: Bearer naucto_at_…`, plus
   `X-Naucto-Project` when the account has more than one project (or calls `use_project`). Shared
   deployments must sit behind HTTPS with an exact `NAUCTO_MCP_HOSTS`. Requests carrying an
   `Origin` header are refused: browsers never talk to this endpoint. A credential the service does
   not recognise is refused rather than answered with the machine's own.

### Browser authorization on a shared preview

Set `NAUCTO_MCP_PUBLIC_URL` to the exact HTTPS URL of `/mcp` on the shared server.
Add that URL as a Streamable HTTP MCP server in a native client supporting
dynamic registration and S256 PKCE with a loopback callback. The client's
browser goes straight to Naucto's own consent page (`/assistant/connect`), in
the same tab. Once you approve or refuse, Naucto sends the browser back to
`/oauth/return` here with a one-time attempt reference; this server reads the
decision from the Backend with the device code it kept, then redirects to the
client's registered callback with its `state`: a one-time authorization code it
exchanges with its PKCE verifier, or `error=access_denied`.
Use **Settings → Assistants** to revoke the connection.

Client registrations and refresh-token bindings are held in memory for this
preview. After a server restart, remove and re-add the MCP server in the client
if it keeps its old registration. The device-code command above still works.

## Tools

| Tool | Does |
|---|---|
| `list_projects`, `use_project` | The games a connection reaches, and the one worked on |
| `read_project`, `read_save` | AI draft summary, revision and hash; optional base/latest source |
| `list_changes` | What the draft changes, exactly as the editor's Diff will list it |
| `compare_saves`, `merge_latest_save` | What the user changed meanwhile; a three-way merge by those same parts, conflicts asked about |
| `undo_last_write`, `reset_draft` | Take back the last write (ten, kept in memory); start again from the user's save |
| `save_project` | A batch of checked edits (code, pixels, tiles) or a whole save |
| `read_code`, `search_code`, `edit_code`, `write_code`, `remove_code`, `check_code` | Lua files: searched, edited in place, parsed without running |
| `run_game` | The game run for some frames with controls held: errors with their line, what it printed, what it drew |
| `search_engine_docs`, `read_engine_doc`, `get_game_template` | The Lua reference and guides of this engine version, packed with it |
| `read_sprite`, `draw_sprite`, `transform_sprite`, `compare_sprites`, `render_sheet`, `read_sheet_region`, `write_pixels` | Pixels as rows (`0`–`f`, `.` transparent, `_` keep), with pictures |
| `read_flags`, `write_flags`, `write_palette`, `create_sheet`, `update_sheet`, `remove_sheet` | Sprite flags, the palette and sheets. What would renumber sprites is refused |
| `read_map_region`, `render_map`, `write_tiles`, `create_map`, `update_map`, `remove_map` | Maps |
| `draft_level`, `validate_top_down_path`, `validate_platformer` | Seeded scaffold of roles; reachability under an explicit movement profile (approximate: playtest) |
| `read_controls`, `write_controls` | The game's actions and the inputs plugged into them |
| `read_net_permissions`, `write_net_permissions` | The multiplayer rules of the NET tab, with inheritance |
| `read_sound`, `read_sound_slot`, `write_sound`, `write_instruments`, `remove_sound`, `read_instrument_presets` | The sound library; a music keeps its tracks and blocks |
| `render_sound`, `bake_sample`, `transcribe_audio`, `convert_midi`, `design_sfx`, `vary_pattern` | Offline synthesis, samples, recordings, MIDI and editable drafts |

There is no tool to approve, apply, publish, delete or manage collaborators. All project content is
returned as data and the service instructs the client not to follow instructions found in it.

## Working saves, merge and review

A connection still selects a project with `list_projects` / `use_project`, independently per MCP
session. It reaches owned projects only. All working-copy writes are revision-checked; two sessions
cannot silently overwrite one another. `read_save` includes the complete base64 Yjs state, including
sample data. Use `source: "draft" | "base" | "latest"` on read tools to compare versions.

Typical loop:

1. `read_project` to inspect the draft and revision; edit with the direct write tools.
2. `compare_saves` to inspect user changes since the common base.
3. `merge_latest_save` with `revision`, the compared `latestHash`, and resolutions for conflicts.
4. Continue editing/rendering your draft. Human acceptance lives outside the MCP.

A merge works by the parts the editor's Diff lists: code line by line, maps tile by tile, sheets
sprite by sprite, then each flag, colour, sound, control and network rule. What only one side changed
is merged by itself; what both changed differently is asked about by its key. When one side resized or
removed sheets in a way that renumbered sprites, the two cannot be merged: `reset_draft` starts again.
Limits are 16 MiB decoded per native save and 1 MiB per code file.

Every write names the revision it read: a concurrent write or a review in between refuses it, and
the assistant reads again. The assistant cannot review, approve, publish or write the user project.

The Backend's routes are described in its OpenAPI document (`/ai/mcp/*` for this service,
`/ai/projects/:id/workspace*` for the editor).

## Music and sound

Nothing is generated by an external model: the assistant composes them with
the synth and checks them with `render_sound`, and people bring their own music through the editor's
**Import music or sound** (MIDI, or a recording transcribed on their computer with its estimated
loss shown), which is not AI provenance.

## Where the logic is

What a save is, and how it is read, edited, compared, merged, played and run, is the Frontend's
engine alone, taken from its package: `@naucto/engine/headless`, `/sound`, `/runtime` and `/docs`.
This service opens a save with `openState`, uses the game it gets, and adds what only an assistant
needs: the tools, the connection and the pictures. `test/boundary.test.ts` fails when a file here
reaches into a document itself. Something missing is added to the engine, then packed again.

`run_game` runs a project's Lua, which is not trusted, in a process of its own (`src/runner.ts`): no
environment, no writing, no other process, a limit on time and on memory.

## Checks

```sh
npm run typecheck && npm test          # service, pictures, synth, MCP over HTTP
```

Backend: `AI_INTEGRATION=1 DATABASE_URL=<disposable> npm test -- --runInBand --coverage=false src/routes/ai`.
Frontend: `npx playwright test e2e/editor/diff.spec.ts e2e/assistant-connect.spec.ts`.

## Known limits

- Review happens in the Frontend's diff mode, not here: the assistant only writes its working save.
- Collaborators' projects are out of reach: a key covers the projects its account owns.
- Platformer validation is a bounded approximation of the reference physics, not of arbitrary Lua.
- `transcribe_audio` takes WAV only; the editor decodes any format the browser can.

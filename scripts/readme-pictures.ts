/*
 * The pictures of the README: the real answers of the tools, to an assistant building a small cave in
 * an otherwise new game. `npx tsx scripts/readme-pictures.ts [file]` draws them again; a file also
 * gets the two states (base and draft), to photograph the editor's Diff with.
 */
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { state } from '../test/project.js';

const OUT = new URL('../docs/pictures/', import.meta.url);
const token = `naucto_at_${'e'.repeat(64)}`;
const project = '00000000-0000-4000-8000-000000000005';
const start = state(game => game.setFileText(game.files[0]!.id, [
  'function _init()', '  x = 20', '  y = 40', 'end', '',
  'function _update()', '  if input.held("left") then x = x - 1 end', '  if input.held("right") then x = x + 1 end', 'end', '',
  'function _draw()', '  gfx.clear(0)', 'end',
].join('\n')));
const held = { draft: start, base: start, latest: start, revision: 1 };

/** The Backend, as far as one save needs it. */
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/ai/mcp/connection') return void res.end(JSON.stringify({ projectId: project, userId: project, name: 'Ember Cave', expiresAt: null }));
  if (req.method === 'POST') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    held.draft = (JSON.parse(Buffer.concat(chunks).toString()) as { snapshot: string }).snapshot;
    held.revision++;
  }
  const source = (new URL(req.url!, 'http://x').searchParams.get('source') ?? 'draft') as 'draft' | 'base' | 'latest';
  res.end(JSON.stringify({ source, revision: held.revision, snapshot: held[source], updatedAt: null }));
});
const portOf = (server: { address(): unknown }): number => (server.address() as AddressInfo).port;
backend.listen(0, '127.0.0.1');
await once(backend, 'listening');
process.env.NAUCTO_BACKEND_URL = `http://127.0.0.1:${portOf(backend)}`;
// Never this machine's own connection.
process.env.NAUCTO_CREDENTIALS = '/nonexistent/credentials.json';
const service = createServer((req, res) => app(req, res));
service.listen(0, '127.0.0.1');
await once(service, 'listening');
process.env.NAUCTO_MCP_HOSTS = `127.0.0.1:${portOf(service)}`;
const { app } = await import('../src/server.js');
const client = new Client({ name: 'readme', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portOf(service)}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));

async function call(name: string, args: Record<string, unknown> = {}, picture?: string): Promise<Record<string, any>> {
  const answer = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { type: string; text?: string; data?: string }[] };
  if (answer.isError) throw new Error(`${name}: ${JSON.stringify(answer.content)}`);
  if (picture) writeFileSync(new URL(`${picture}.png`, OUT), Buffer.from(answer.content.find(block => block.type === 'image')!.data!, 'base64'));
  return JSON.parse(answer.content.find(block => block.type === 'text')!.text!) as Record<string, any>;
}
mkdirSync(OUT, { recursive: true });

const summary = await call('read_project');
const sheet = summary.sheets[0] as { id: string; width: number; firstSprite: number };
const map = summary.maps[0] as { id: string; width: number; height: number };
const spriteAt = (x: number, y: number): number => sheet.firstSprite + (y / 8) * (sheet.width / 8) + x / 8;

/** Draws rows at a place of the sheet and saves what draw_sprite answers. */
async function draw(rows: string[], x: number, y: number, picture?: string): Promise<void> {
  const drawn = await call('draw_sprite', { sheetId: sheet.id, x, y, rows }, picture);
  await call('save_project', { revision: held.revision, operations: [drawn.operation] });
}
const WISP = [
  '.......3........', '......33........', '......343.......', '.....3443.......', '....34443.3.....', '....34444333....', '...3344444433...', '...3444444443...',
  '..334455554433..', '..344555555443..', '..344505505443..', '..344505505443..', '..334555555433..', '...3345555433...', '....33344333....', '......3333......',
];
await draw(WISP, 0, 32, 'draw-sprite');
const frost = await call('transform_sprite', { source: { rows: WISP }, steps: [{ op: 'recolor', map: { 3: 14, 4: 11 } }] });
await call('compare_sprites', { scale: 8, candidates: [{ label: 'ember', source: { rows: WISP } }, { label: 'frost', source: { rows: frost.rows as string[] } }] }, 'compare-sprites');
const BRICK = ['aaaaaaaf', 'abbbaaaf', 'aaaaaaaf', 'ffffffff', 'aaafaaaa', 'abafabba', 'aaafaaaa', 'ffffffff'];
const MOSS = ['cdcddcdc', 'dddddddd', 'dadaddad', 'aaadaaaf', 'aaafaaaa', 'abafabba', 'aaafaaaa', 'ffffffff'];
const GEM = ['........', '...66...', '..6576..', '.657776.', '.677778.', '..6778..', '...88...', '........'];
const TORCH = ['...3....', '..343...', '..3443..', '..3543..', '...33...', '...11...', '...11...', '...11...'];
for (const [i, rows] of [BRICK, MOSS, GEM, TORCH].entries()) await draw(rows, 24 + i * 8, 32);
await call('write_flags', { changes: [spriteAt(24, 32), spriteAt(32, 32)].map(sprite => ({ sprite, bits: [0] })) });
await call('render_sheet', { sheetId: sheet.id, width: 64, height: 56, scale: 8 }, 'render-sheet');

const LEVEL = [
  '########################',
  '##......##..........####',
  '#........t...........###',
  '#....................t.#',
  '#..t........*..........#',
  '#.........mmmm.........#',
  '#...*.....####.....*...#',
  '#..mmm...........mmmm..#',
  '#..###....t......####..#',
  '#.........*..........t.#',
  '#......mmmmmm..........#',
  'mmmm...######....*....##',
  '####mmm######mmmmmmmmm##',
  '########################',
];
const tile: Record<string, number> = { '#': spriteAt(24, 32), m: spriteAt(32, 32), '*': spriteAt(40, 32), t: spriteAt(48, 32) };
await call('write_tiles', { mapId: map.id, changes: LEVEL.flatMap((row, y) => [...row].flatMap((each, x) => tile[each] === undefined ? [] : [{ x, y, sprite: tile[each] }])) });
await call('render_map', { mapId: map.id, width: 24, height: 14, scale: 4 }, 'render-map');

const note = (step: number, pitch: number, length: number, instrument: string, volume = 0.8) => ({ step, pitch, length, instrument, volume });
const lead = [69, 72, 76, 81, 79, 76, 72, 74, 76, 72, 69, 67, 69, 64, 67, 69].map((pitch, i) => note(i * 2, pitch, 2, 'glow', 0.35));
const bass = [45, 45, 41, 43].flatMap((pitch, bar) => [0, 3, 6].map(step => note(bar * 8 + step, pitch, 2, 'deep', 0.4)));
const music = {
  instruments: [{ id: 'glow', name: 'glow', wave: 'triangle' }, { id: 'deep', name: 'deep', wave: 'square' }],
  patterns: [{ id: 'lead', bpm: 120, stepsPerBeat: 4, steps: 32, notes: lead }, { id: 'bass', bpm: 120, stepsPerBeat: 4, steps: 32, notes: bass }],
  song: { name: 'ember', tracks: ['lead', 'bass'], blocks: [{ pattern: 'lead', start: 0, track: 0 }, { pattern: 'bass', start: 0, track: 1 }] },
};
await call('write_sound', { category: 'MUSIC', slot: 0, draft: music });
await call('render_sound', { source: { category: 'MUSIC', slot: 0 }, maxSeconds: 8 }, 'render-sound');

const main = (summary.code as { id: string }[])[0]!.id;
await call('edit_code', { fileId: main, edits: [
  { find: '  y = 40\n', replace: '  y = 40\n  speed = 2\n' }, { find: 'x - 1', replace: 'x - speed' }, { find: 'x + 1', replace: 'x + speed' },
  { find: '  gfx.clear(0)\n', replace: `  gfx.clear(15)\n  gfx.draw_sprite(${spriteAt(0, 32)}, x, y, 2, 2)\n` },
] });
console.log(JSON.stringify(await call('run_game', { frames: 30, hold: [{ action: 'right', from: 1, to: 30 }], draws: 4 })));
console.log(JSON.stringify((await call('list_changes')).changes?.slice(0, 4)), (await call('list_changes')).total);
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify({ base: held.base, draft: held.draft }));
await client.close();
service.close();
backend.close();

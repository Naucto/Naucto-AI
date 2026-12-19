import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { z } from 'zod';
import { cancelBatches } from './batches.js';
import { browserOAuth } from './browser-oauth.js';
import { readTokens, TokenSource } from './credentials.js';
import { closeDebugSessions } from './debug.js';
import { requestBodyError, trustedProxyHops } from './http.js';
import { mediaResources } from './media.js';
import { simulationTools } from './tools/simulation.js';
import { ProjectSession } from './session.js';
import { artTools } from './tools/art.js';
import { codeTools } from './tools/code.js';
import { controlTools } from './tools/controls.js';
import { docTools } from './tools/docs.js';
import { mapTools } from './tools/map.js';
import { netTools } from './tools/net.js';
import { projectTools } from './tools/project.js';
import { runTools } from './tools/run.js';
import { READ, text, UNTRUSTED } from './tools/shared.js';
import { soundTools } from './tools/sound.js';

const backend = new URL(process.env.NAUCTO_BACKEND_URL ?? 'http://localhost:3000');
const hosts = new Set((process.env.NAUCTO_MCP_HOSTS ?? 'localhost:3100,127.0.0.1:3100').split(','));
// This machine's own connection to the owner's account, made once with `npm run login` (a code
// typed on Naucto, the OAuth device flow). Its tokens renew themselves. NAUCTO_PROJECT names which
// game to start on when the account owns several.
//
// The Host/Origin check above stops browsers, not clients: anything that can reach the port may
// send a Host header it likes and no Origin at all. So lending this connection to a request that
// arrived without a credential would hand the owner's projects to whoever dialled in, and on a
// public deployment that is anyone. It is for the single-user local case only, where the process
// is already the owner; remote clients send their own access token.
/** The name this machine's own connection remembers its project choices under. */
const LOCAL = 'this-machine';
const saved = await readTokens();
const ownConnection = saved ? new TokenSource(saved) : null;
const assistantProject = process.env.NAUCTO_PROJECT ?? '';
const bind = process.env.HOST ?? '127.0.0.1';
const local = bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';
if (ownConnection && !local) {
  throw new Error(
    'The connection made with `npm run login` may only be used on a loopback bind: a remote caller cannot be told apart by a Host header, so lending it would give it away. Bind to 127.0.0.1, or have clients send their own `Bearer naucto_at_…`.',
  );
}
// Which project a credential is currently working on.
//
// A key can reach several games, and the Backend refuses to guess between them, so a session that
// has not chosen one cannot read or write anything. The choice has to outlive a single HTTP request,
// because the MCP server is rebuilt on each one: it is kept here, per credential, and only the
// credential's own hash is the key, so a selection cannot be applied to somebody else's key.
//
// A client's own `X-Naucto-Project` header still wins over this.
const selections = new Map<string, string>();
/**
 * A digest, so a remembered selection is not a copy of a credential sitting in a map.
 *
 * Keyed by the credential *and* the MCP session, not the credential alone. An MCP session is made of
 * separate HTTP requests, and the server is rebuilt on each one, so the choice has to survive between
 * them — but two conversations sharing one key are two conversations: keyed by the key alone, one
 * model's `use_project` silently retargeted another's mid-sentence.
 */
const selectionKey = (token: string, session: string): string =>
  createHash('sha256').update(`${token}\u0000${session}`).digest('hex');
/** The same digest, of the credential alone: enough to tell whose entry is whose, without a copy. */
const ownerKey = (token: string): string => createHash('sha256').update(token).digest('hex');
/** The first message of a conversation, the one an id is issued for. */
const isInitialize = (req: { body?: unknown }): boolean => {
  const body = req.body as { method?: string; jsonrpc?: string } | undefined;
  return body?.jsonrpc === '2.0' && body?.method === 'initialize';
};

const selectionFor = (token: string, session: string): string => selections.get(selectionKey(token, session)) ?? '';
// Bounded, so it cannot grow without limit. Selecting again re-keys an existing entry, so the size is
// a high-water mark of distinct sessions rather than of distinct projects. The oldest goes first,
// which can be the entry of a conversation still in progress: it forgets its project and is told to
// choose again rather than acting on the wrong one.
const SELECTION_LIMIT = 1000;
// Which credential each entry belongs to, so eviction can prefer the one that caused it. Keyed the
// same way as `selections`, so an entry is dropped from both together.
const owners = new Map<string, string>();
const remember = (token: string, session: string, project: string): void => {
  const key = selectionKey(token, session);
  if (selections.size >= SELECTION_LIMIT && !selections.has(key)) {
    // One of this credential's own conversations, not somebody else's. Evicting the globally oldest
    // entry meant anyone holding a key could flush every other holder's choices just by opening
    // conversations with made-up session ids, and a session that forgets its project mid-sentence is
    // a session that stops working.
    const owner = ownerKey(token);
    const mine = [...owners.entries()].find(([, k]) => k === owner)?.[0];
    const evicted = mine ?? selections.keys().next().value;
    if (evicted !== undefined) {
      selections.delete(evicted);
      owners.delete(evicted);
    }
  }
  selections.set(key, project);
  owners.set(key, ownerKey(token));
};
/**
 * Forget a remembered choice, which is what a selection that has stopped being reachable calls for.
 *
 * Without this, a key whose chosen project is deleted is locked out of the session that
 * chose it: every request would name a project the Backend refuses, and since the server is never
 * built, `use_project` — the only way to change it — is unreachable. The key still reaches the others.
 */
const forget = (token: string, session: string): void => {
  const key = selectionKey(token, session);
  selections.delete(key);
  owners.delete(key);
};


export const app = express();
const publicMcpUrl = process.env.NAUCTO_MCP_PUBLIC_URL;
app.set('trust proxy', trustedProxyHops(process.env.NAUCTO_TRUST_PROXY, !!publicMcpUrl));
const oauth = publicMcpUrl ? browserOAuth(new URL(publicMcpUrl), backend) : null;
if (oauth) app.use(oauth.router);

// Only MCP needs the larger body limit for base64 audio. Check the host before buffering it.
const parseMcpBody = express.json({ limit: '24mb' });
app.post('/mcp', (req, res, next) => {
  // Browsers never talk to this endpoint; refusing an Origin closes DNS-rebinding and CSRF routes.
  if (!hosts.has(req.headers.host ?? '') || req.headers.origin) {
    res.status(403).json({ error: 'Host/origin not allowed' });
    return;
  }
  next();
}, parseMcpBody, async (req, res) => {
  const hint = typeof req.headers['x-naucto-project'] === 'string' ? req.headers['x-naucto-project'] : '';
  // The MCP session this request belongs to: one conversation is many requests sharing one id, and
  // two conversations on one credential are told apart by it. A client that sends none is treated as
  // one conversation per credential, which is the best that can be done without an id to go on.
  let session = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
  if (!session && isInitialize(req)) {
    // An id is issued here rather than only read, because a client sends one only after being given
    // one: the SDK echoes back `mcp-session-id` from the initialize response, and never invents
    // one. So a server that only reads the header sees none from every real client, and every
    // conversation on a key quietly shares whichever choice was made last.
    session = randomUUID();
    res.setHeader('mcp-session-id', session);
  }
  // The client's own credential, of either kind, and only that one. Falling back to the server's
  // key when a client sent something we did not recognise would serve identity A as identity B.
  const sent = req.headers.authorization?.match(/^Bearer (naucto_at_[a-f0-9]{64})$/)?.[1];
  if (sent) return serve(req, res, sent, { session, hint, remembered: selectionFor(sent, session) });
  if (req.headers.authorization) {
    if (oauth) res.set('WWW-Authenticate', oauth.challenge + ', error="invalid_token"');
    res.status(401).json({ error: 'Unrecognised credential' });
    return;
  }
  // Nothing sent at all, and this is a loopback bind (see above): the owner at this machine.
  // The order is a model's choice, then the client's header, then the environment default. A
  // remembered choice outranks NAUCTO_PROJECT, which names a default rather than an instruction —
  // otherwise `use_project` would report success and the next request would go somewhere else, and
  // the two would quietly disagree about which project the session is on.
  //
  // So a choice that gets evicted from the map does not put this path back to being asked: the
  // machine's connection here is pinned to a single project, and the Backend refuses a hint contradicting
  // it, so NAUCTO_PROJECT is the correct answer for it, not a fallback. Being asked to choose again
  // is what happens to a *client* credential whose chosen project stops being reachable.
  if (ownConnection) {
    let token: string;
    try { token = await ownConnection.access(); }
    catch (error) { res.status(401).json({ error: error instanceof Error ? error.message : 'Not connected' }); return; }
    // Remembered under one name for this machine: the access token itself changes every hour.
    return serve(req, res, token, { session, hint, remembered: selectionFor(LOCAL, session) || assistantProject }, LOCAL);
  }
  if (oauth) res.set('WWW-Authenticate', oauth.challenge);
  res.status(401).json({ error: 'Not connected: run `npm run login`, or send `Authorization: Bearer naucto_at_…`' });
});

/** One authenticated request: check the credential, then build the MCP server around it. */
async function serve(
  req: Parameters<express.RequestHandler>[0],
  res: Parameters<express.RequestHandler>[1],
  token: string,
  scope: { session: string; hint: string; remembered: string },
  // What a session's project choice is remembered under: the token, or one name for this machine.
  identity = token,
): Promise<void> {
  // Which project this session is working on. A header from the client wins and is authoritative, then a choice this session
  // made, then the environment default. So one session can move between the games a key reaches,
  // and the move is what the next request uses.
  let project = scope.hint || scope.remembered;
  // True only when the Backend said this key reaches several games, so nothing is pointed at yet.
  // A key that covers one project needs no header at all — the Backend resolves it — so an empty
  // scope is perfectly ordinary and must not be treated as "not chosen yet".
  let mustChoose = false;
  /** Whose account this is: what a write can be undone under, whichever token made it. */
  let userId = '';
  // Discovery has to work before a project is chosen, and for choosing it.
  const unscoped = new Set(['connection', 'projects']);
  // Why nothing is pointed at yet, so the refusal a tool returns can say it accurately. A key that
  // reached several games and has not chosen is one thing; a key whose chosen project was revoked
  // out from under it is another, and telling the second that it "covers several projects" sends a
  // model off to list projects that may no longer be there — or, if only one is left, to be told it
  // must choose when there is nothing to choose between.
  let chooseReason = 'This key covers several projects.';
  const call = async (path: string, body?: unknown, asProject = project): Promise<unknown> => {
    if (mustChoose && !asProject && !unscoped.has(path)) {
      throw new Error(`${chooseReason} Call list_projects, then use_project with one of the ids, before reading or changing anything.`);
    }
    // A game document travels as a file, both ways: the Backend keeps it as a blob it never reads.
    const form = body instanceof FormData;
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(form || body === undefined ? {} : { 'content-type': 'application/json' }) };
    if (asProject) headers['x-naucto-project'] = asProject;
    const result = await fetch(new URL(`/ai/mcp/${path}`, backend), {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
    if (!result.ok) {
      const detail = await result.json().catch(() => ({})) as { message?: unknown };
      throw new Error(`Naucto refused the request (${result.status}): ${typeof detail.message === 'string' ? detail.message : 'no detail'}`);
    }
    if (result.headers.get('content-type')?.includes('application/octet-stream')) {
      return {
        revision: Number(result.headers.get('x-naucto-revision')),
        updatedAt: result.headers.get('x-naucto-updated-at'),
        snapshot: Buffer.from(await result.arrayBuffer()).toString('base64'),
      };
    }
    return result.json();
  };
  // Every request is authenticated, discovery included; the token never reaches a model provider.
  //
  // A key that reaches several games and has not chosen one is authenticated but not yet pointed at
  // anything, and the Backend refuses to guess. That is a state the session can come up in: the
  // server is built with only discovery available, so `list_projects` and `use_project` work and
  // everything else says which project to pick. Refusing the connection instead would leave the
  // model with no tool to call and nothing to pick from.
  try {
    const connection = z.object({ projectId: z.string().uuid(), userId: z.string().uuid() }).parse(await call('connection'));
    ({ userId } = connection);
    project ||= connection.projectId;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    // A project this credential no longer reaches — a project deleted or no longer owned. If the
    // name came from this session's own choice, the choice is dropped and the session is asked to
    // choose again: otherwise every request would name a project the Backend refuses, the server
    // would never be built, and `use_project` — the only way to change it — would be unreachable. A
    // name the client sent itself is refused instead, since that is the client's instruction failing
    // and it is the client's to correct.
    const unreachable = /does not reach that project|no longer/i.test(message);
    if (unreachable && scope.remembered && project === scope.remembered) {
      forget(identity, scope.session);
      mustChoose = true;
      project = '';
      chooseReason = 'The project this session was working on is no longer one this key reaches.';
    } else if (!/several projects|more than one/i.test(message)) {
      if (oauth) res.set('WWW-Authenticate', oauth.challenge + ', error="invalid_token"');
      res.status(401).json({ error: message || 'AI connection expired or revoked' });
      return;
    } else {
      // Authenticated, but it reaches several games and has not chosen one: everything except
      // discovery is refused until `use_project` says which.
      mustChoose = true;
      project = '';
    }
  }

  const session = new ProjectSession(call, () => `${userId}:${project}`);

  const server = new McpServer({ name: 'naucto', version: '0.4.0' }, { instructions: `Naucto fantasy-console projects. You own an isolated draft save: read with read_*, edit it with the write_*, edit_* and create_* tools; every write is immediate and only in your draft. Prefer detail="summary" when available unless you need the contents. Save preview IDs together with save_project({revision, patches:[patchId]}). The user's project never changes through MCP tools: a person reviews your changes in the editor's Diff and keeps or refuses each one. list_changes is what they will see. undo_last_write takes your last write back. compare_saves shows what the user changed meanwhile; merge_latest_save brings it in and asks about conflicts. Never claim to approve, publish or apply to the user project. A key that reaches several games works on one at a time: call list_projects, then use_project. Know the API before writing code (search_engine_docs, read_engine_doc), and read read_design_guide before building or polishing a game: pick what fits this game rather than giving every game the same look, and run what you wrote (check_code, run_game; run_multiplayer for a game several play). Use run_game with capture.frames for actual screenshots and simulate_batch for temporary test cases. Look at your work before saving it: render_sheet, render_map and compare_sprites for art (draw with draw_sprite and transform_sprite), render_sound for music and effects. ${UNTRUSTED}` });
  const read = READ;

  server.registerTool('list_projects', {
    description: `Every project this key may reach, with the name of each, how old the state it exposes is, and how many changes are waiting there, and which one this session is working on. Use it first when a key covers more than one game: nothing else works until one is chosen with use_project, and it is refused rather than guessed. ${UNTRUSTED}`,
    annotations: read,
  }, async () => {
    // Listed with no project hint, so this answers "what may this key reach?" rather than "what
    // does it reach here?". The Backend narrows its list to the project named in the header, so
    // sending the current one would report a single project and `multiProject: false` the moment
    // one was chosen — leaving a model that wanted to switch with nothing to switch to, and no way
    // to learn the alternatives exist. The current choice is reported alongside, not filtered by.
    const projects = z.array(z.object({
      projectId: z.string().uuid(), name: z.string(), draftUpdatedAt: z.string().nullable(),
    })).parse(await call('projects', undefined, ''));
    return text({
      projects,
      // Which one the next call will act on, so a model that has already chosen does not have to
      // re-choose, and one that has not can see the state it is in.
      currentProjectId: project || null,
      note: 'draftUpdatedAt is when your AI working copy was last written, null before you wrote any. It starts from the latest user save the first time you read it; compare_saves reports both sides against their common base.',
      multiProject: projects.length > 1,
    });
  });

  server.registerTool('use_project', {
    description: `Work on one of the projects this key reaches. Call list_projects first. Every other tool reads and writes whichever project was chosen last, so this is how a session moves between the games a key covers. An id this key may not reach is refused, and so is one belonging to somebody else. ${UNTRUSTED}`,
    inputSchema: { projectId: z.string().uuid() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async ({ projectId }) => {
    // Listed with no project hint, deliberately. The Backend narrows its reachability list to the
    // hinted project, so asking "what may this key reach?" while a project is already chosen answers
    // with that one project — and every other project the key reaches then looks out of bounds. A
    // session that had chosen once could never move again, and `list_projects` would quietly report
    // a single project.
    const projects = z.array(z.object({ projectId: z.string().uuid() })).parse(await call('projects', undefined, ''));
    // Checked against what the key may actually reach, rather than sent straight through: a header
    // naming a project this key cannot open must fail here, not as an opaque refusal later.
    if (!projects.some(entry => entry.projectId === projectId.toLowerCase())) {
      throw new Error(`${projectId} is not one of the projects this key reaches. Pick one from list_projects.`);
    }
    const wanted = projectId.toLowerCase();
    // Confirmed against the Backend before it is remembered, so a selection is never something the
    // next call would be refused for. The Backend is what refuses a project the key does not
    // reach, so that refusal surfaces here, at the choice.
    const confirmed = await call('connection', undefined, wanted);
    const connection = z.object({ projectId: z.string().uuid(), name: z.string().optional() }).parse(confirmed);
    remember(identity, scope.session, wanted);
    project = wanted;
    ({ userId } = z.object({ userId: z.string() }).parse(confirmed));
    return text({ projectId: connection.projectId, name: connection.name ?? null, current: true });
  });

  for (const register of [projectTools, codeTools, artTools, mapTools, soundTools, netTools, controlTools, runTools, simulationTools, mediaResources, docTools]) register(server, session);

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void transport.close(); void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' });
  }
}

// Handles both the SDK's OAuth parsers and our MCP parser.
app.use(requestBodyError);
app.get('/healthz', (_req, res) => { res.json({ ok: true }); });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = app.listen(Number(process.env.PORT ?? 3100), bind);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    // Finish active HTTP responses before releasing the workers they may still be using.
    server.close(() => {
      cancelBatches();
      closeDebugSessions();
    });
    // Leave time for the container init to reap child processes before Docker stops it.
    setTimeout(() => {
      console.warn('Shutdown timed out after 8 seconds');
      server.closeAllConnections();
      process.exit(1);
    }, 8000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

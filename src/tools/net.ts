import { NET_OBJECT_MARK, NET_PATH } from '@naucto/engine/headless';
import { z } from 'zod';
import { netTable } from '../net.js';
import { READ, type Register, text, UNTRUSTED } from './shared.js';

/** Where a rule sits: a dotted net.state path as the NET tab takes it, or '' for the whole table. */
export const netPathSchema = z.string().max(128)
  .refine(path => path === '' || NET_PATH.test(path), 'A dotted net.state path, e.g. players.score, or "" for the root rule')
  .refine(path => !path.split('.').includes(NET_OBJECT_MARK), `${NET_OBJECT_MARK} is reserved by the engine: set the rule on the object's own path`);

export const netChangeSchema = z.object({
  path: netPathSchema, clientRead: z.boolean().optional(), clientWrite: z.boolean().optional(),
  inherit: z.literal(true).optional(), remove: z.literal(true).optional(),
}).strict().refine(change => [change.clientRead !== undefined || change.clientWrite !== undefined, change.inherit, change.remove].filter(Boolean).length === 1, 'Exactly one change: clientRead/clientWrite, inherit or remove');

export const netTools: Register = (server, session) => {
  server.registerTool('read_net_permissions', {
    description: `The declared multiplayer table: every net.state path the document declares, whether a client may read or write it, where that comes from, and whether the game's Lua names it (a hint: a path built at runtime, or filled by a table assignment, is not found by name). root is the rule of the whole table; without any rule a path is open. A running session's live values belong to the session and are not here. ${UNTRUSTED}`,
    inputSchema: { path: z.string().optional() }, annotations: READ,
  }, async ({ path: only }) => session.read('draft', game => {
    const table = netTable(game);
    return text({
      ...table,
      total: table.declarations.length,
      declarations: table.declarations.filter(row => !only || row.path === only || row.path.startsWith(`${only}.`)),
      filesUsingNet: game.files.filter(file => /net\.(state|host|join|lock|queue|on|emit)/.test(file.text.toString())).map(file => file.name),
      declaredButUnmentioned: table.declarations.filter(row => !row.referencedInCode).map(row => row.path),
    });
  }));

  server.registerTool('write_net_permissions', {
    description: 'Edit the multiplayer permissions (NET tab) in the AI draft; a person reviews them in the editor. Each change names a net.state path ("" is the root rule) and does exactly one thing. clientRead/clientWrite give it its own rule (a right left out keeps what applies now, inherited included). inherit drops its own rule, or declares a new path that takes its nearest ancestor\'s. remove drops the path and everything declared under it. Applied in order, all or none. Returns the declared table. Clients may do what is open: close clientWrite on anything the host alone decides (scores, health, positions it checks).',
    inputSchema: { changes: z.array(netChangeSchema).min(1).max(500) },
  }, async ({ changes }) => {
    if (new Set(changes.map(change => change.path)).size !== changes.length) throw new Error('Two changes name the same path');
    return text(await session.edit(game => {
      for (const { path, clientRead, clientWrite, inherit, remove } of changes) {
        if (inherit) {
          if (path && !game.netPermissions.has(path)) game.declareNetPath(path);
          else game.inheritNetPermission(path);
        } else if (remove) {
          let found = false;
          game.netPermissions.forEach((_, key) => { found ||= key === path || (path !== '' && key.startsWith(`${path}.`)); });
          if (!found) throw new Error(`Nothing is declared at ${path || 'the root'}`);
          game.removeNetPermissions(path);
        } else {
          game.setNetAccess(path, { ...(clientRead === undefined ? {} : { read: clientRead }), ...(clientWrite === undefined ? {} : { write: clientWrite }) });
        }
      }
      return netTable(game);
    }));
  });
};

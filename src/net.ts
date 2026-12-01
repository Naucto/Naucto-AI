import { accessAt, type EditableGame, NET_OBJECT_MARK, readNetRules, ruleOrigin } from '@naucto/engine/headless';

/**
 * Every net.state path the game's Lua names, and every ancestor of one, by text search.
 *
 * A hint, not a proof: a path assembled at runtime is not found, and a leaf found by search says
 * nothing about whether the code writes it.
 */
export function netReferencedPaths(sources: readonly string[]): Set<string> {
  const touched = new Set<string>();
  for (const match of sources.join('\n').matchAll(/net\.state((?:\.[A-Za-z0-9_]+)+)/g)) {
    const parts = match[1]!.slice(1).split('.');
    for (let i = parts.length; i > 0; i--) touched.add(parts.slice(0, i).join('.'));
  }
  return touched;
}

/** Nodes of `net.state` that are read as objects, not paths anybody declares a rule for. */
const reserved = (path: string): boolean => path.split('.').includes(NET_OBJECT_MARK);

/** The declared multiplayer table, resolved with the engine's own rules. */
export function netTable(game: EditableGame) {
  const { flags, declared } = readNetRules(game.netPermissions);
  const touched = netReferencedPaths(game.files.map(file => file.text.toString()));
  const declarations = [...declared].filter(path => path !== '' && !reserved(path)).sort().map(path => {
    const origin = ruleOrigin(flags, path);
    const access = accessAt(flags, path);
    return { path, clientRead: access.read, clientWrite: access.write, own: origin === path, inheritedFrom: origin === path ? null : origin, referencedInCode: touched.has(path) };
  });
  const root = accessAt(flags, '');
  return {
    root: { clientRead: root.read, clientWrite: root.write, own: flags.has('') },
    declarations,
    // Leaves only: a parent of a declared path is not missing a declaration of its own.
    usedButUndeclared: [...touched].filter(path => !declared.has(path) && ![...touched].some(other => other.startsWith(`${path}.`)) && ruleOrigin(flags, path) === null).sort(),
  };
}

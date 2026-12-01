import { luaSyntaxError } from '@naucto/engine/runtime';
import { z } from 'zod';
import { codeText } from '../operations.js';
import { saveSource } from '../session.js';
import { fileOf, READ, type Register, text, UNTRUSTED } from './shared.js';

const fileId = z.string().min(1).max(100);
const fileName = z.string().min(1).max(24);
/** Said with every write, so a file that no longer loads is noticed at once. */
const syntaxOf = (source: string, name: string) => ({ syntaxError: luaSyntaxError(source, name) });

export const codeTools: Register = (server, session) => {
  server.registerTool('read_code', {
    description: `Read one Lua file, optionally a line range (1-based, inclusive). ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), fileId, fromLine: z.number().int().min(1).optional(), toLine: z.number().int().min(1).optional() },
    annotations: READ,
  }, async ({ source, fileId: id, fromLine, toLine }) => session.read(source, game => {
    const file = fileOf(game, id);
    const lines = file.text.toString().split('\n');
    const from = fromLine ?? 1, to = Math.min(toLine ?? lines.length, lines.length);
    return text({ id: file.id, name: file.name, totalLines: lines.length, fromLine: from, toLine: to, text: lines.slice(from - 1, to).join('\n') });
  }));

  server.registerTool('search_code', {
    description: `Lines of every Lua file that hold a text, with their line numbers. Plain text, not a pattern. ${UNTRUSTED}`,
    inputSchema: { query: z.string().min(1).max(200), ignoreCase: z.boolean().default(false), source: saveSource.default('draft') },
    annotations: READ,
  }, async ({ query, ignoreCase, source }) => session.read(source, game => {
    const fold = (value: string): string => ignoreCase ? value.toLowerCase() : value;
    const matches = game.files.flatMap(file => file.text.toString().split('\n').flatMap((line, i) => fold(line).includes(fold(query)) ? [{ fileId: file.id, file: file.name, line: i + 1, text: line.slice(0, 300) }] : []));
    return text({ total: matches.length, matches: matches.slice(0, 200) });
  }));

  server.registerTool('check_code', {
    description: 'Whether Lua parses, without running it: the files of the draft (or one of them), or a piece you are about to write. Says the line of the first error. run_game finds the rest.',
    inputSchema: { fileId: fileId.optional(), text: codeText.optional() },
    annotations: READ,
  }, async ({ fileId: id, text: source }) => {
    if (source !== undefined) return text({ ...syntaxOf(source, 'text') });
    return session.read('draft', game => text({
      files: (id ? [fileOf(game, id)] : game.files).map(file => ({ fileId: file.id, name: file.name, ...syntaxOf(file.text.toString(), file.name) })),
    }));
  });

  server.registerTool('edit_code', {
    description: 'Replace exact pieces of one Lua file in the AI draft, leaving the rest as it is. Each `find` must occur exactly once (give enough of the lines around it), or set all. Edits apply in order, all or none. Prefer it to write_code for anything but a new file. Answers whether the file still parses.',
    inputSchema: { fileId, edits: z.array(z.object({ find: z.string().min(1), replace: z.string(), all: z.boolean().default(false) }).strict()).min(1).max(100) },
  }, async ({ fileId: id, edits }) => text(await session.edit(game => {
    const file = fileOf(game, id);
    let source = file.text.toString();
    for (const [i, { find, replace, all }] of edits.entries()) {
      const count = source.split(find).length - 1;
      if (count === 0) throw new Error(`Edit ${i + 1}: not found in ${file.name}`);
      if (count > 1 && !all) throw new Error(`Edit ${i + 1}: found ${count} times in ${file.name}; give more of it, or set all`);
      source = source.split(find).join(replace);
    }
    codeText.parse(source);
    game.setFileText(id, source);
    return syntaxOf(source, file.name);
  })));

  server.registerTool('write_code', {
    description: 'Write a whole Lua file in the AI draft, or create one (name, else fileId, names it). Answers whether it parses.',
    inputSchema: { fileId, name: fileName.optional(), text: codeText },
  }, async ({ fileId: id, name, text: source }) => text(await session.edit(game => {
    if (game.setFileText(id, source)) { if (name) game.renameFile(id, name); }
    else game.addFile(name ?? fileName.parse(id), source, id);
    return syntaxOf(source, fileOf(game, id).name);
  })));

  server.registerTool('remove_code', {
    description: 'Remove a Lua file from the AI draft. A game keeps at least one.',
    inputSchema: { fileId },
  }, async ({ fileId: id }) => text(await session.edit(game => {
    fileOf(game, id);
    if (game.files.length === 1) throw new Error('A game keeps at least one file');
    game.removeFile(id);
  })));
};

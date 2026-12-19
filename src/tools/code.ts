import type { EditableGame } from '@naucto/engine/headless';
import { luaSyntaxError } from '@naucto/engine/runtime';
import { z } from 'zod';
import { codeText } from '../operations.js';
import { saveSource } from '../session.js';
import { detail, fileOf, READ, type Register, text, UNTRUSTED } from './shared.js';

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
    description: `Find literal text in Lua files. Summary gives match counts and the first five line numbers per file. ${UNTRUSTED}`,
    inputSchema: { query: z.string().min(1).max(200), ignoreCase: z.boolean().default(false), source: saveSource.default('draft'), detail },
    annotations: READ,
  }, async ({ query, ignoreCase, source, detail }) => session.read(source, game => {
    const fold = (value: string): string => ignoreCase ? value.toLowerCase() : value;
    const needle = fold(query), matches = [], files = [];
    let total = 0;
    for (const file of game.files) {
      const lines = file.text.toString().split('\n'), firstLines = [];
      let count = 0;
      for (const [i, line] of lines.entries()) {
        if (!fold(line).includes(needle)) continue;
        count++;
        if (detail === 'summary') {
          if (firstLines.length < 5) firstLines.push(i + 1);
        } else if (matches.length < 200) matches.push({ fileId: file.id, file: file.name, line: i + 1, text: line.slice(0, 300) });
      }
      total += count;
      if (count && detail === 'summary') files.push({ fileId: file.id, file: file.name, count, firstLines });
    }
    return text(detail === 'summary' ? { total, files } : { total, matches });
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
    description: 'Replace exact pieces of a Lua file in order, all or none. Each find must occur once unless all is set. Checks syntax. With preview=true returns a patchId for save_project and writes nothing.',
    inputSchema: { fileId, edits: z.array(z.object({ find: z.string().min(1), replace: z.string(), all: z.boolean().default(false) }).strict()).min(1).max(100), preview: z.boolean().default(false) },
  }, async ({ fileId: id, edits, preview }) => {
    const prepare = (game: EditableGame) => {
      const file = fileOf(game, id);
      const before = file.text.toString();
      let after = before;
      for (const [i, { find, replace, all }] of edits.entries()) {
        const parts = after.split(find), count = parts.length - 1;
        if (count === 0) throw new Error(`Edit ${i + 1}: not found in ${file.name}`);
        if (count > 1 && !all) throw new Error(`Edit ${i + 1}: found ${count} times in ${file.name}; give more of it, or set all`);
        after = parts.join(replace);
      }
      codeText.parse(after);
      return { before, after, ...syntaxOf(after, file.name) };
    };
    if (preview) return session.read('draft', (game, { revision }) => {
      const { before, after, syntaxError } = prepare(game);
      const patchId = before === after ? null : session.storePatch(revision, { kind: 'code', fileId: id, before, after });
      return text({ fileId: id, revision, patchId, syntaxError });
    });
    return text(await session.edit(game => {
      const { after, syntaxError } = prepare(game);
      game.setFileText(id, after);
      return { syntaxError };
    }));
  });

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

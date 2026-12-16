import { DOCS } from '@naucto/engine/docs';
import { z } from 'zod';
import { DESIGN_GUIDE } from '../design-guide.js';
import { templates } from '../templates.js';
import { READ, type Register, text } from './shared.js';

/** How well a text answers the words asked: every word must be in it, and in its name counts more. */
function score(words: string[], name: string, body: string): number {
  const [n, b] = [name.toLowerCase(), body.toLowerCase()];
  let total = 0;
  for (const word of words) {
    const found = (n.includes(word) ? 10 : 0) + (b.includes(word) ? 1 : 0);
    if (!found) return 0;
    total += found;
  }
  return total;
}

export function searchDocs(query: string) {
  const words = query.toLowerCase().split(/[\s,.()]+/).filter(Boolean);
  const best = <T>(items: { item: T; score: number }[], count: number): T[] => items.filter(each => each.score > 0).sort((a, b) => b.score - a.score).slice(0, count).map(each => each.item);
  return {
    functions: best(DOCS.entries.map(entry => ({ item: { name: entry.name, signature: entry.signature, summary: entry.summary }, score: score(words, entry.name.replace(/[._]/g, ' '), `${entry.name} ${entry.summary} ${entry.description}`) })), 12),
    pages: best(DOCS.pages.flatMap(page => page.sections.map(section => ({ item: { page: page.slug, title: page.title, section: section.title, excerpt: section.text.slice(0, 240) }, score: score(words, `${page.title} ${section.title}`, section.text) }))), 8),
  };
}

export const docTools: Register = server => {
  server.registerTool('search_engine_docs', {
    description: 'Search the Naucto Lua reference and guides of this engine version: functions and sections holding every word. Read one whole with read_engine_doc.',
    inputSchema: { query: z.string().min(1).max(100) }, annotations: READ,
  }, async ({ query }) => text(searchDocs(query)));

  server.registerTool('read_engine_doc', {
    description: 'One function of the Lua API (gfx.draw_sprite) with its parameters and examples, or one guide page by its slug. Without a name, lists both.',
    inputSchema: { name: z.string().max(100).optional() }, annotations: READ,
  }, async ({ name }) => {
    if (name === undefined) return text({ functions: DOCS.entries.map(entry => entry.name), pages: DOCS.pages.map(({ slug, title, description }) => ({ slug, title, description })) });
    const found = DOCS.entries.find(entry => entry.name === name) ?? DOCS.pages.find(page => page.slug === name);
    if (!found) throw new Error(`No function or page named ${name}; search for it`);
    return text(found);
  });

  server.registerTool('read_design_guide', {
    description: 'How to make a game look and feel finished: sprites, colour, motion, input feedback, menus, juice, sound, performance. Principles to pick from to fit the game, not a style to copy. Read it before building a game or polishing one.',
    inputSchema: {}, annotations: READ,
  }, async () => ({ content: [{ type: 'text' as const, text: DESIGN_GUIDE }] }));

  server.registerTool('get_game_template', {
    description: 'Optional Lua helpers: top-down movement, platformer physics matching validate_platformer, level progression over named maps, and timing (timers, waits, tweens with easing, coroutine tasks, shake, hitstop). Lua templates to write into your AI draft; read_design_guide explains when each timing tool helps.',
    inputSchema: { profile: z.enum(['top-down', 'platformer', 'levels', 'timing']) }, annotations: READ,
  }, async ({ profile }) => text({ profile, code: templates[profile] }));
};

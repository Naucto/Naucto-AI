import { MAX_PLAYERS } from '@naucto/engine/headless';
import { z } from 'zod';
import { runGame } from '../runner.js';
import { saveSource } from '../session.js';
import { READ, type Register, text, UNTRUSTED } from './shared.js';

const frame = z.number().int().min(1).max(3600);

export const runTools: Register = (server, session) => {
  server.registerTool('run_game', {
    description: `Run the game for a number of frames (60 a second) without a screen, holding controls over the frames you say: the first error with its file and line, what it printed, and what the last frame asked to draw (calls, not pixels: gfx.get_pixel reads 0, text is measured at 4 pixels a character). No sound and no other player. Run it after every change to the code; print() what you want to know. ${UNTRUSTED}`,
    inputSchema: {
      source: saveSource.default('draft'), frames: frame.default(120),
      hold: z.array(z.object({ action: z.string().max(24), from: frame, to: frame, player: z.number().int().min(1).max(MAX_PLAYERS).default(1) }).strict()).max(100).default([]),
      draws: z.number().int().min(0).max(300).default(40),
    },
    annotations: READ,
  }, async ({ source, frames, hold, draws }) => {
    const { snapshot } = await session.read(source, (game, save) => {
      const known = new Set(game.actions.map(action => action.name));
      const unknown = hold.find(each => !known.has(each.action));
      if (unknown) throw new Error(`No control named ${unknown.action}: ${[...known].join(', ')}`);
      return save;
    });
    return text(await runGame(snapshot, { frames, draws, held: hold.map(({ player, ...each }) => ({ ...each, player: player - 1 })) }));
  });
};

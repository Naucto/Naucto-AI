import { MAX_PLAYERS } from '@naucto/engine/headless';
import { z } from 'zod';
import { runGame, runPlayers } from '../runner.js';
import { saveSource } from '../session.js';
import { READ, type Register, text, UNTRUSTED } from './shared.js';

/** Refuses a hold of a control the game does not have. */
function knownControls(names: readonly string[], holds: readonly { action: string }[]): void {
  const known = new Set(names);
  const unknown = holds.find(each => !known.has(each.action));
  if (unknown) throw new Error(`No control named ${unknown.action}: ${[...known].join(', ')}`);
}

const frame = z.number().int().min(1).max(3600);

export const runTools: Register = (server, session) => {
  server.registerTool('run_game', {
    description: `Run the game for a number of frames (60 a second) without a screen, holding controls over the frames you say: the first error with its file and line, what it printed, and what the last frame asked to draw (calls, not pixels: gfx.get_pixel reads 0, text is measured at 4 pixels a character). No sound and no other player (run_multiplayer has some). Run it after every change to the code; print() what you want to know. ${UNTRUSTED}`,
    inputSchema: {
      source: saveSource.default('draft'), frames: frame.default(120),
      hold: z.array(z.object({ action: z.string().max(24), from: frame, to: frame, player: z.number().int().min(1).max(MAX_PLAYERS).default(1) }).strict()).max(100).default([]),
      draws: z.number().int().min(0).max(300).default(40),
    },
    annotations: READ,
  }, async ({ source, frames, hold, draws }) => {
    const { snapshot } = await session.read(source, (game, save) => {
      knownControls(game.actions.map(action => action.name), hold);
      return save;
    });
    return text(await runGame(snapshot, { frames, draws, held: hold.map(({ player, ...each }) => ({ ...each, player: player - 1 })) }));
  });

  server.registerTool('run_multiplayer', {
    description: `Run the game as 2 to 4 players who meet in one session, each on a console of their own, without a screen. Their own code has to find each other: net.host() opens the session without a dialog, net.join() enters it or waits for it, and \`hold\` presses whatever each player's game asks for that. \`start\` is the frame a player opens the game on and \`leave\` the one they close it on. Answers, for each, the first error, what it printed, the role, net.id() and net.state; then who came and went, and where a player's net.state is not the host's. A message takes one frame and none is lost: this tests the game's code, not WebRTC, lag or a real network. ${UNTRUSTED}`,
    inputSchema: {
      source: saveSource.default('draft'), frames: frame.default(300),
      players: z.array(z.object({
        hold: z.array(z.object({ action: z.string().max(24), from: frame, to: frame }).strict()).max(100).default([]),
        start: frame.default(1), leave: frame.optional(),
      }).strict()).min(2).max(4),
    },
    annotations: READ,
  }, async ({ source, frames, players }) => {
    for (const { start, leave } of players) if (leave !== undefined && leave <= start) throw new Error('A player leaves after they start');
    const { snapshot } = await session.read(source, (game, save) => {
      knownControls(game.actions.map(action => action.name), players.flatMap(player => player.hold));
      return save;
    });
    return text(await runPlayers(snapshot, { frames, players: players.map(({ hold, start, leave }) => ({ held: hold, join: start, leave })) }));
  });
};

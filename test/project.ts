import { type EditableGame, openState } from '@naucto/engine/headless';

/** A state with nothing in it, as the engine's document starts. */
const EMPTY = Buffer.from([0, 0]).toString('base64');

/** A saved starter project, edited; what the Backend keeps of one. */
export function state(edit: (game: EditableGame) => void = () => undefined, from?: string): string {
  const open = openState(from ?? EMPTY);
  try {
    if (!from) open.game.seedDefaults();
    edit(open.game);
    return open.save();
  } finally { open.close(); }
}

/** The same, kept open for a test to read. */
export function game(edit: (game: EditableGame) => void = () => undefined): EditableGame {
  return openState(state(edit)).game;
}

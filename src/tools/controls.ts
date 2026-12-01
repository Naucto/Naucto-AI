import { ACTION_DESCRIPTION_MAX, ACTION_LABEL_MAX, ACTION_NAME_MAX, type ActionInput, type EditableGame, INPUT_PRESET_IDS, inputId, MAX_ACTIONS, PAD_CONTROLS, parseInputId } from '@naucto/engine/headless';
import { z } from 'zod';
import { saveSource } from '../session.js';
import { READ, type Register, text, UNTRUSTED } from './shared.js';

const input = z.string().max(40).transform((id, issue): ActionInput => {
  const parsed = parseInputId(id);
  if (!parsed) { issue.addIssue({ code: 'custom', message: `${id} is no input: key:0:ArrowLeft (first player), key:1:j (second), or pad:<control>` }); return z.NEVER; }
  return parsed;
});
const label = z.string().max(ACTION_LABEL_MAX), description = z.string().max(ACTION_DESCRIPTION_MAX);
const inputs = z.array(input).max(32);
const changeSchema = z.discriminatedUnion('do', [
  z.object({ do: z.literal('preset'), preset: z.enum(INPUT_PRESET_IDS as unknown as [string, ...string[]]) }).strict(),
  z.object({ do: z.literal('add'), name: z.string(), label: label.optional(), description: description.optional(), inputs: inputs.default([]) }).strict(),
  z.object({ do: z.literal('update'), name: z.string(), newName: z.string().optional(), label: label.optional(), description: description.optional(), plug: inputs.default([]), unplug: inputs.default([]) }).strict(),
  z.object({ do: z.literal('remove'), name: z.string() }).strict(),
  z.object({ do: z.literal('order'), names: z.array(z.string()).min(1).max(MAX_ACTIONS) }).strict(),
]);

const controlsOf = (game: EditableGame) => game.actions.map(({ name, label: said, description: about, inputs: plugged }) => ({ name, label: said, description: about, inputs: plugged.map(inputId) }));
const actionOf = (game: EditableGame, name: string) => {
  const action = game.actions.find(held => held.name === name);
  if (!action) throw new Error(`No control named ${name}`);
  return action;
};
const checkName = (game: EditableGame, name: string, except?: string): void => {
  const issue = game.actionNameIssue(name, except);
  if (issue) throw new Error(`${JSON.stringify(name)} cannot name a control (${issue}): a lower-case letter, then letters, digits or _, up to ${ACTION_NAME_MAX}`);
};

export const controlTools: Register = (server, session) => {
  server.registerTool('read_controls', {
    description: `The game's controls (GAME tab, Inputs): the actions its code reads by name (input.held("jump")) and the keys and gamepad controls plugged into each. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft') }, annotations: READ,
  }, async ({ source }) => session.read(source, game => text({ controls: controlsOf(game), max: MAX_ACTIONS, padControls: PAD_CONTROLS, presets: INPUT_PRESET_IDS })));

  server.registerTool('write_controls', {
    description: 'Edit the game\'s controls in the AI draft: add, update (rename, describe, plug and unplug inputs), remove, order, or replace them all with a preset. Inputs are written key:0:ArrowLeft (first player\'s keyboard), key:1:j (second player\'s) or pad:a. Applied in order, all or none. Renaming or removing one does not touch the code that reads it: search_code for it.',
    inputSchema: { changes: z.array(changeSchema).min(1).max(100) },
  }, async ({ changes }) => text(await session.edit(game => {
    for (const change of changes) {
      switch (change.do) {
        case 'preset': game.applyPreset(change.preset as Parameters<EditableGame['applyPreset']>[0]); break;
        case 'add':
          checkName(game, change.name);
          if (!game.addAction({ name: change.name, label: change.label ?? '', description: change.description ?? '', inputs: change.inputs })) throw new Error(`A game has at most ${MAX_ACTIONS} controls`);
          break;
        case 'update': {
          const action = actionOf(game, change.name);
          if (change.newName !== undefined) checkName(game, change.newName, action.id);
          game.updateAction(action.id, { name: change.newName, label: change.label, description: change.description });
          for (const each of change.unplug) game.unplugInput(action.id, each);
          for (const each of change.plug) game.plugInput(action.id, each);
          break;
        }
        case 'remove': game.removeAction(actionOf(game, change.name).id); break;
        case 'order': game.reorderActions(change.names.map(name => actionOf(game, name).id)); break;
      }
    }
    return { controls: controlsOf(game) };
  })));
};

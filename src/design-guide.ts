/**
 * What makes a Naucto game feel finished, for a model building one. Principles only: no library, no
 * palette, no look to copy, so two games built with it do not come out alike. Engine facts in it
 * (fixed step, transparency, scale, no saved data, tabs) follow the engine's own reference; check
 * them there when the engine changes.
 */
export const DESIGN_GUIDE = `# Making a Naucto game look and feel finished

These are principles, not a recipe. Decide first what this game is (its mood, its pace, its
world) and pick the few ideas below that serve it. A calm puzzle game wants different feedback
from a frantic shooter. Applying every item to every game makes them all feel the same.

## 1. Give the game its own identity
- Settle the mood before the details: two or three words (cosy, tense, goofy, eerie) to judge
  every choice of colour, motion and sound against.
- Choose a palette for this game (write_palette) instead of keeping the default: a few main
  colours, one accent for what matters. The palette is the fastest way to set the game apart.
- Let the feedback match the mood: snappy and loud for action, soft and slow for calm games.
- Keep the user's existing style when you work on their game: extend it, do not replace it.

## 2. Sprites
- Plan the sheet before drawing: group sprites by family (characters, enemies, items, tiles) so
  multi-tile sprites sit on aligned blocks.
- Pick a sprite size per family early. draw_sprite can scale, but whole-number scales of small
  art look blocky next to native art: draw at the size it is shown.
- Colour 0 is transparent by default. Outlines and eyes need a dark colour that is not 0.
- Draw one facing direction and mirror it with flip_h.
- Two frames are often enough to make something look alive. Vary the animation speed with its
  character: fast reads as nervous, slow as heavy or floating.
- Offset each entity's animation by a phase picked once when it spawns, so they do not all move
  in sync. Never derive the phase from the position: it changes as the entity moves.
- Centre sprites on the entity's position, so collisions, distances and effects share one point.
- Look at the result with render_sheet and compare_sprites before moving on.

## 3. Colour and readability
- Bright, saturated colours for what the player must notice (the player, danger, pickups); a
  quieter background that does not steal attention.
- Palette swaps (gfx.set_col) give one sprite several variants: team, rarity, state, damage.
  Always gfx.reset_col() after, or the remap leaks into everything drawn next, frames included.
- A dimmed version reads as "unavailable" or "far away"; a darkening ramp toward black works for
  fades, transitions and trails.

## 4. Motion: nothing appears or disappears instantly
Something that slides, bounces or fades looks alive. Starting points, to adjust to the mood:
- Coming in: overshoot slightly, then settle (about 0.3 s).
- Going out: accelerate as it leaves (about 0.3 s). An exit deserves as much care as an entrance.
- A cursor moving between options: glide quickly (about 0.15 s), never teleport.
- Something landing with weight: a short bounce (0.4 to 0.6 s).
- Something floating: a slow sine back and forth.
- A number or word that pops: rises and fades (0.5 to 0.8 s).
- Stagger the items of a group (letters, menu rows, cards) by a few frames each: a wave has more
  life than a block.
- Use bouncy, elastic curves sparingly.
- One animation per property at a time: cancel the running one before starting another, or two
  fight when the player presses quickly.
- The game runs at a fixed 1/60 s step: count durations in frames or in steps of 1/60.

## 5. Timing building blocks
Motion, waits and juice all rest on a few small tools. get_game_template('timing') gives a tested
version of each, in a tab of its own; any game can also write them itself from what follows.
- One clock: the game steps 1/60 s at a time. Advance every timer, tween and task once per step,
  from one update function called first in _update. A time scale multiplied into that step gives
  slow motion; skipping the game's own update while the effects keep drawing gives hitstop.
- Compare times with a small tolerance: 15 steps of 1/60 fall just short of 0.25 in floating
  point, and a wait without it ends one frame late.
- Timers: "after N seconds, do this" and "every N seconds, do this". Return a handle that can be
  cancelled, and cancel it when what it belongs to goes away (an enemy removed, a screen left), so
  no callback acts on something gone.
- Easing turns linear progress t (0 to 1) into a curve. Each curve has an "in" shape (slow start);
  "out" is its mirror, 1 - f(1 - t) (fast start, gentle stop), and "in_out" joins the two halves.
  Out suits most things that arrive; in suits things that leave; a "back" curve overshoots and
  settles; a "bounce" curve lands with weight; a sine loops softly.
- A tween moves one number of one table from its current value to a target over a duration, along
  an easing curve, and can call a function when it ends. Starting a tween on a value that already
  has one replaces it, so quick presses never leave two fighting. Give every tweened value a
  starting number: a tween from nothing is an error.
- Sequences read best as tasks: a coroutine resumed once per step, which waits by yielding (wait
  half a second, wait until a condition holds, wait until a tween ends). A cutscene, an intro, a
  boss pattern or a spawn wave then reads top to bottom instead of as a pile of flags. Input can be
  read inside a task.
- Screen shake: offset the camera by a random amount that shrinks to nothing over its duration. A
  new shake only replaces a weaker one.
- States: one name for what an entity or screen is doing (idle, run, hurt), with what happens on
  entering, each step and on leaving, and the time spent in it. Many timers become "time in state".
- Seeded randomness (math.randomseed with a fixed number) makes a level, a pattern or a bug come
  back the same way every run.

## 6. Input feedback: every press must show
The player must know instantly that a press was registered, even when the action is refused.
- React on the same frame as the press, even if the full effect comes later.
- Every pressed button reacts: a UI button sinks a pixel or two, a cursor moves, the chosen
  option flashes or pulses before the menu responds.
- Refusals are visible: a small shake, a colour flash or a short word when an option is locked,
  money is short or a cooldown runs. Silence feels like a bug.
- Characters react to input, not only to physics: turn to face the pressed direction at once,
  squash and stretch on jumps and landings, dust when starting, stopping and turning.
- Actions have an anticipation, an impact and a recovery, even a short one.
- Hitstop: freeze the game, or just the two entities, for a few frames when a hit lands.
- Show cooldowns and charges (a filling gauge, an icon that lights up when ready).
- Input buffering: remember a press made a few frames too early and act on it as soon as
  possible. Coyote time: allow a jump for a few frames after walking off a ledge.
- On-screen hints name the real controls (read_controls says which they are).

## 7. Menus, screens and flow
- Give the game a title screen, a way to start, and an end (game over, victory) that leads
  back. One state variable switched in _update and _draw is enough.
- Ignore input for a short moment when a screen opens, so a held button does not confirm by
  accident, and during transitions, so nothing is confirmed twice.
- When several things want to open a menu at once (several rewards), queue them.
- Panels and buttons read as solid when drawn twice: the shape a pixel or two lower in a darker
  colour (its lip), then the shape on top. A pressed button drops onto its lip; a disabled one
  dims its border and text.
- Text stays readable on any background with a one-pixel outline or shadow in a dark colour. Wrap
  long text to the box it sits in (the font is 4 pixels a character, 6 tall).
- Dialogue appears a few characters at a time, a press shows the rest at once, and a blinking
  arrow says there is more.
- The title screen belongs to the game's world: a backdrop moving slower than the action, a
  readable animated title, a hint of what to press.
- A score worth beating gives a reason to play again. Nothing is saved between plays, so keep
  the best score for the session and celebrate when it is beaten.

## 8. Juice: important events must be felt
Several small stacked feedbacks beat one big one. Choose those that fit the game:
- a short white flash on a hit (often the single most important feedback);
- floating numbers or words for damage, gains and points;
- particles on impact, death and pickup, more for bigger events;
- screen shake proportional to the event, never constant;
- a health bar whose lost part lingers, then drains;
- a short invincibility after a hit, with the entity blinking;
- a brief full-screen flash or banner for big moments;
- rewards that feel good (colour, motion, a rising sound);
- pickups easy to spot (floating, blinking faster before they vanish);
- warnings that blink (low health, time running out);
- trails behind fast things;
- a background with variety that stores nothing: pick details from a hash of the cell coordinates.
Keep big moments readable: an effect must never hide what the player needs to see.

## 9. Sound
- Every action the player takes and every event that matters gets a sound (design_sfx, then
  render_sound to check it).
- Music sets the mood more than anything else: one loop for play, another for menus or tension.
- Pitch small variations on repeated sounds so they do not grate.

## 10. Performance
- Cap everything: entities, particles, items on the ground. Past the cap, recycle or merge.
- Use a grid or spatial hash for collisions between many entities instead of testing all pairs.
- Reuse tables in hot loops instead of building new ones every frame.
- Each _update and _draw has an instruction budget: spread heavy work over several frames.

## 11. Build, test, iterate
- Split a growing game into code tabs (one per system). Tabs run in order and there is no require.
- Put tuning values (speeds, durations, chances, amounts) in constants at the top of the code.
- A debug flag that skips to the late game (everything unlocked, the busiest screen) tests
  performance, readability and balance in seconds. Leave it off in what you hand back.
- Run what you wrote (check_code, run_game) and look at it (render_sheet, render_map,
  render_sound) before saying it is done.
`;

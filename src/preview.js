// Runs in an offline page with the packaged browser engine. No game code becomes JavaScript.
const { openState, bytesToBase64, Engine, WebGL2Backend, heldInput, netPermissionsOf, STEP_MS, SoundEngine, createProcessor } = Naucto;

// Advance the editor's synth worklet by exactly 800 stereo samples per 60 Hz frame.
function audioSink(game) {
  let receive = () => {};
  const port = { postMessage: event => receive(event) };
  const synth = createProcessor(48000, port);
  const sound = new SoundEngine({
    ready: true, unlock: async () => {}, destroy: () => {},
    post: data => port.onmessage({ data }),
    onEvent(listener) { receive = listener; return () => { receive = () => {}; }; },
  }, game);
  return {
    sound,
    render() {
      const pcm = new Int16Array(1600);
      for (let at = 0; at < 800; at += 128) {
        const length = Math.min(128, 800 - at);
        const left = new Float32Array(length), right = new Float32Array(length);
        synth.process([], [[left, right]]);
        for (let i = 0; i < length; i++) {
          pcm[2 * (at + i)] = Math.round(Math.max(-1, Math.min(1, left[i])) * 32767);
          pcm[2 * (at + i) + 1] = Math.round(Math.max(-1, Math.min(1, right[i])) * 32767);
        }
      }
      return bytesToBase64(new Uint8Array(pcm.buffer));
    },
  };
}

globalThis.startPreview = ({ snapshot, held, capture, record, scenario, profile, replay }) => {
  const open = openState(snapshot);
  const { game } = open;
  const gfx = new WebGL2Backend(document.createElement('canvas'), game);
  const audio = record?.audio ? audioSink(game) : undefined;
  const probe = globalThis.createProbe?.(scenario, profile);
  if (probe) held.push(...probe.generated);
  let frame = 0, stopped = false, tickMs = 0;
  const engine = new Engine({
    game, gfx, inspection: probe?.inspection, sound: audio?.sound, inputs: [heldInput(held, () => frame)],
    netPermissions: netPermissionsOf(game), consoleCapacity: 200,
    driver: { request: () => 0, cancel: () => {} },
  });
  if (!engine.load()) engine.run();
  const selected = new Set(capture);
  globalThis.advancePreview = end => {
    const pictures = [], samples = [];
    while (frame < end && !engine.error && !stopped) {
      frame++;
      probe?.input(frame);
      const start = performance.now();
      engine.tick(STEP_MS);
      tickMs += performance.now() - start;
      if (engine.error) break;
      if (selected.has(frame) || (record && (frame - 1) % (60 / record.fps) === 0)) {
        const pixels = engine.screenshot();
        if (!pixels) throw new Error('The WebGL framebuffer is unavailable');
        pictures.push({ frame, rgba: bytesToBase64(pixels) });
      }
      if (audio) samples.push(audio.render());
      stopped = !replay && !!probe?.stopped;
    }
    const done = !!engine.error || stopped;
    return { pictures, samples, done, frames: engine.stats.frame - (engine.error && engine.stats.frame ? 1 : 0) };
  };
  globalThis.finishPreview = () => {
    const error = engine.error;
    const lines = engine.console.lines.slice(-100).map(({ level, frame, text }) => ({ level, frame, text: text.slice(0, 300) }));
    const report = probe?.report(error, engine.stats.frame);
    engine.destroy();
    gfx.destroy();
    audio?.sound.destroy();
    open.close();
    return { ...report, meanTickMs: frame ? Math.round(tickMs * 1000 / frame) / 1000 : 0, error: error && { ...error, message: error.message.slice(0, 300), traceback: error.traceback?.slice(0, 300) }, console: lines };
  };
};

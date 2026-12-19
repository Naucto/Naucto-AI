// Shared by the isolated Node worker and the offline WebGL page. Only the engine evaluates Lua.
globalThis.createProbe = (scenario = {}, profile = false) => {
  const { setup, watch = [], stopWhen, playtest } = scenario;
  const seed = scenario.seed ?? (playtest ? 1 : undefined);
  const { actions, interval = 12, assertions = [], progress = [], stuckFrames = 120, goal } = playtest ?? {};
  const inspection = { afterInit: setup };
  // Games often reseed from os.time during level loading. Bind the clock before any game tab runs.
  if (seed !== undefined) inspection.beforeLoad = `
math.randomseed(${seed})
local realTime, frame = os.time, sys.frame
os.time = function(t)
  if t ~= nil then return realTime(t) end
  return ${1704067200 + seed % 31536000} + frame() // 60
end
os.clock = function() return frame() / 60 end`;

  // Use one mutable hold in the engine's input list, even for long simulations. Keep one
  // release frame per interval so a repeated choice can generate a new press edge.
  let random = seed, stoppedAt = null, verdict, previous, changedAt;
  const generated = actions ? [{ action: actions[0], from: 1, to: 0 }] : [];
  const recentInputs = [];
  function input(frame) {
    if (!actions || (frame - 1) % interval) return;
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const action = actions[Math.floor(random * actions.length / 4294967296)];
    Object.assign(generated[0], { action, from: frame, to: frame + interval - 2 });
    recentInputs.push({ ...generated[0] });
    if (recentInputs.length > 4) recentInputs.shift();
  }

  const metrics = Object.create(null);
  const numeric = new Map();
  function observe(key, value) {
    const metric = metrics[key] ??= { samples: 0 };
    metric.last = value ?? null;
    metric.samples++;
    if (Number.isFinite(value)) {
      const count = (numeric.get(key) ?? 0) + 1;
      numeric.set(key, count);
      metric.min = Math.min(metric.min ?? value, value);
      metric.max = Math.max(metric.max ?? value, value);
      metric.mean = (metric.mean ?? 0) + (value - (metric.mean ?? 0)) / count;
    }
    const count = numeric.get(key);
    if (count && count !== metric.samples) metric.numericSamples = count;
  }
  const watches = [...new Set(watch)];
  const scalar = expression => `__scalar((${expression}))`;
  const truth = expression => expression ? `((${expression}) and true or false)` : 'false';
  if (watches.length || stopWhen || assertions.length || progress.length || goal) {
    inspection.afterUpdate = `
local function __scalar(v)
  if type(v) == 'number' or type(v) == 'boolean' or v == nil then return v end
  return string.sub(tostring(v), 1, 100)
end
return ${[...watches.map(scalar), truth(stopWhen), truth(goal),
    ...assertions.map(check => truth(check.condition)), ...progress.map(scalar)].join(', ')}`;
    inspection.observe = (frame, values) => {
      let at = 0;
      for (const key of watches) observe(key, values[at++]);
      const stop = values[at++], reached = values[at++];
      const failed = assertions.find((_, i) => !values[at + i]);
      const current = values.slice(at + assertions.length);
      if (failed) verdict = { status: 'failed', reason: 'assertion', assertion: failed.name };
      else if (reached) verdict = { status: 'passed', reason: 'goal' };
      else if (progress.length) {
        if (!previous || current.some((value, i) => value !== previous[i])) changedAt = frame;
        previous = current;
        if (frame - changedAt >= stuckFrames)
          verdict = { status: 'failed', reason: 'stalled', since: changedAt, progress: Object.fromEntries(progress.map((key, i) => [key, current[i] ?? null])) };
      }
      if (verdict || stop) stoppedAt = frame;
    };
  }
  const stats = profile ? profiler(inspection) : null;
  return {
    inspection, generated, input,
    get stopped() { return stoppedAt !== null; },
    resume() { stoppedAt = null; },
    draws: stats?.draws,
    report(error, frame) {
      const report = { metrics, stoppedAt };
      if (playtest) {
        const outcome = error ? { status: 'failed', reason: 'crash' } : verdict ??
          (goal ? { status: 'failed', reason: 'goal-unreached' } : { status: 'passed', reason: stoppedAt ? 'stopWhen' : 'completed' });
        report.playtest = { ...outcome, seed, frame, ...(actions && { recentInputs }) };
      }
      if (stats) report.profile = stats.report();
      return report;
    },
  };
};

function profiler(inspection) {
  const ticks = [], sites = new Map(), totals = Object.create(null);
  let samples = 0, peak = null;
  const round = value => Math.round(value * 1000) / 1000;
  inspection.sample = (file, line, name, definedAt) => {
    samples++;
    const key = JSON.stringify([file, line, name, definedAt]);
    const site = sites.get(key);
    if (site) site.samples++;
    else if (sites.size < 512) sites.set(key, { file, line, name, definedAt, samples: 1 });
  };
  inspection.timing = (frame, updateMs, drawMs, scanlineMs) => {
    ticks.push({ frame, updateMs, drawMs, scanlineMs, totalMs: updateMs + drawMs + scanlineMs });
  };
  function distribution(key) {
    if (!ticks.length) return null;
    const sorted = ticks.map(tick => tick[key]).sort((a, b) => a - b);
    const percentile = fraction => round(sorted[Math.ceil(sorted.length * fraction) - 1]);
    return { mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
      p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
  }
  return {
    draws(frame, counts) {
      let count = 0;
      for (const [op, calls] of counts) {
        totals[op] = (totals[op] ?? 0) + calls;
        count += calls;
      }
      if (!peak || count > peak.count) peak = { frame, count };
    },
    report() {
      return {
        frames: ticks.length, budgetMs: round(1000 / 60), overBudget: ticks.filter(tick => tick.totalMs > 1000 / 60).length,
        totalMs: distribution('totalMs'), updateMs: distribution('updateMs'), drawMs: distribution('drawMs'), scanlineMs: distribution('scanlineMs'),
        slowest: ticks.sort((a, b) => b.totalMs - a.totalMs).slice(0, 5).map(tick =>
          Object.fromEntries(Object.entries(tick).map(([key, value]) => [key, round(value)]))),
        samples, hotspots: [...sites.values()].sort((a, b) => b.samples - a.samples).slice(0, 10)
          .map(site => ({ ...site, percent: round(site.samples * 100 / samples) })),
        ...(peak && { drawCalls: { totals, peak } }),
      };
    },
  };
}

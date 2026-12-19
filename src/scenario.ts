import { z } from 'zod';

const expression = z.string().trim().min(1).max(120);
export const scenarioFields = {
  seed: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
  setup: z.string().max(8000).optional(),
  watch: z.array(expression).max(16).optional(),
  stopWhen: expression.optional(),
};
export const playtestSchema = z.object({
  actions: z.array(z.string().min(1).max(24)).min(1).max(32).optional(),
  interval: z.number().int().min(2).max(3600).optional(),
  assertions: z.array(z.object({ name: z.string().trim().min(1).max(60), condition: expression }).strict()).min(1).max(8).optional(),
  progress: z.array(expression).min(1).max(4).optional(),
  stuckFrames: z.number().int().min(1).max(7200).optional(),
  goal: expression.optional(),
}).strict().refine(value => !value.stuckFrames || value.progress, 'Supply progress expressions to detect stalls')
  .refine(value => !value.interval || value.actions, 'Supply actions for generated inputs').optional();

export type Scenario = z.infer<z.ZodObject<typeof scenarioFields>> & { playtest?: z.infer<typeof playtestSchema> };
export type ScenarioMetric = { samples: number; numericSamples?: number; last: unknown; min?: number; max?: number; mean?: number };
export interface Observation {
  metrics: Record<string, ScenarioMetric>;
  stoppedAt: number | null;
  playtest?: {
    status: 'passed' | 'failed'; reason: string; frame: number; seed: number;
    assertion?: string; recentInputs?: { action: string; from: number; to: number }[];
  };
  profile?: {
    frames: number; overBudget: number; samples: number;
    hotspots: { file: string; line: number; name: string | null; definedAt: number; samples: number; percent: number }[];
    slowest: { frame: number; totalMs: number; updateMs: number; drawMs: number; scanlineMs: number }[];
    drawCalls?: { totals: Record<string, number>; peak: { frame: number; count: number } | null };
  };
}

export function knownControls(names: readonly string[], holds: readonly { action: string }[], playtest?: Scenario['playtest']) {
  const known = new Set(names);
  const unknown = [...holds.map(each => each.action), ...playtest?.actions ?? []].find(action => !known.has(action));
  if (unknown !== undefined) throw new Error(`No control named ${unknown}: ${[...known].join(', ')}`);
}

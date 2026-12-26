import { performance } from 'node:perf_hooks';
import { Request } from 'express';

export interface StageTiming {
  authMs?: number;
  redisMs?: number;
  logMs?: number;
  selectionMs?: number;
  proxyMs?: number;
}

export interface TimedRequest extends Request {
  stageTiming?: StageTiming;
}

const stageSamples: Record<keyof StageTiming, number[]> = {
  authMs: [],
  redisMs: [],
  logMs: [],
  selectionMs: [],
  proxyMs: []
};

export function nowMs(): number {
  return performance.now();
}

export function markStage(req: TimedRequest, stage: keyof StageTiming, elapsedMs: number): void {
  req.stageTiming = req.stageTiming || {};
  req.stageTiming[stage] = elapsedMs;
}

export function recordRequestTiming(req: TimedRequest): void {
  if (!req.stageTiming) return;
  for (const stage of Object.keys(req.stageTiming) as Array<keyof StageTiming>) {
    const value = req.stageTiming[stage];
    if (typeof value !== 'number') continue;
    const samples = stageSamples[stage];
    samples.push(value);
    if (samples.length > 1000) samples.shift();
  }
}

function percentile(values: number[], percentileValue: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(percentileValue * sorted.length) - 1);
  return sorted[index];
}

export function getStageTimingMetrics() {
  return Object.fromEntries(
    (Object.keys(stageSamples) as Array<keyof StageTiming>).map(stage => {
      const values = stageSamples[stage];
      const average = values.length
        ? values.reduce((sum, value) => sum + value, 0) / values.length
        : 0;
      return [stage, {
        averageMs: Number(average.toFixed(3)),
        p95Ms: Number(percentile(values, 0.95).toFixed(3)),
        samples: values.length
      }];
    })
  );
}

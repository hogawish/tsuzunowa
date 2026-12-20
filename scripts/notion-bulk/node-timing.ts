import { createHistogram } from 'node:perf_hooks';

// The node phase can run for hours. Retain aggregates only, even on retries.
export class NodePhaseTiming {
  private readonly started = performance.now();
  private readonly batches = createHistogram();
  private readonly stages = {
    select: { count: 0, ms: 0 },
    encode: { count: 0, ms: 0 },
    mutate: { count: 0, ms: 0 },
    checkpoint: { count: 0, ms: 0 },
  };
  attempts = 0;

  start(stage: keyof NodePhaseTiming['stages']) {
    const start = performance.now();
    return () => {
      const elapsed = performance.now() - start;
      const row = this.stages[stage];
      row.count++;
      row.ms += elapsed;
      if (stage === 'mutate') {
        this.batches.record(Math.max(1, Math.round(elapsed * 1000)));
      }
    };
  }

  report(recorded: number, concurrency: number, rateLimitWaits: number) {
    if (!this.batches.count) return;
    const elapsedMs = performance.now() - this.started;
    console.error(
      JSON.stringify({
        event: 'node-phase-timing',
        concurrency,
        recorded,
        elapsedMs,
        recordedPerSecond: (recorded * 1000) / elapsedMs,
        retries: this.attempts - this.batches.count,
        rateLimitWaits,
        batchP50Ms: this.batches.percentile(50) / 1000,
        batchP95Ms: this.batches.percentile(95) / 1000,
        stages: this.stages,
      })
    );
  }
}

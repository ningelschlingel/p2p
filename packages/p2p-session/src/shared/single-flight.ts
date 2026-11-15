/**
 * Runs each named job at most once at a time. Periodic duties call it on every tick; a job that is
 * still in flight is not started twice, and a failed one is simply tried again by the next tick.
 */
export class SingleFlight {
  private readonly inFlight = new Set<string>();

  constructor(private readonly onFailure: (key: string, error: unknown) => void) {}

  run(key: string, job: () => Promise<unknown>): void {
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    job()
      .catch((error: unknown) => this.onFailure(key, error))
      .finally(() => this.inFlight.delete(key));
  }
}

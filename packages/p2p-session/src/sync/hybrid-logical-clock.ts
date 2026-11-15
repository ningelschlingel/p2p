/**
 * Wall-clock time, but never lower than anything seen before. Strictly increasing on one host; it
 * also survives a host reload (time moved on) and a host change (the new host has seen the old
 * host's values, whatever its own clock says).
 */
export class HybridLogicalClock {
  private latest = 0;

  next(): number {
    this.latest = Math.max(Date.now(), this.latest + 1);
    return this.latest;
  }

  observe(value: number): void {
    this.latest = Math.max(this.latest, value);
  }

  reset(): void {
    this.latest = 0;
  }
}

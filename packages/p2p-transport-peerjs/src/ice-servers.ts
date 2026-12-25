/** Refreshing failed: this soon again. The old servers stay in use meanwhile. */
const RETRY_MS = 10_000;

/** The ICE servers to connect with: fixed ones, or fetched ones that are renewed before they expire. */
export class IceServers {
  /** Null until the first fetch succeeded. */
  current: readonly RTCIceServer[] | null;
  private readonly fetch: (() => Promise<readonly RTCIceServer[]>) | null;
  private nextRefreshAt = 0;
  private inFlight: Promise<void> | null = null;

  constructor(
    source: readonly RTCIceServer[] | (() => Promise<readonly RTCIceServer[]>),
    private readonly refreshMs: number,
  ) {
    this.fetch = typeof source === 'function' ? source : null;
    this.current = typeof source === 'function' ? null : source;
  }

  isDue(now: number): boolean {
    return this.fetch !== null && !this.inFlight && now >= this.nextRefreshAt;
  }

  /** Never rejects: a failure is tried again once isDue() says so. */
  refresh(): Promise<void> {
    this.inFlight ??= this.load().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async load(): Promise<void> {
    if (!this.fetch) return;
    try {
      this.current = await this.fetch();
      this.nextRefreshAt = Date.now() + this.refreshMs;
    } catch (error) {
      this.nextRefreshAt = Date.now() + RETRY_MS;
      console.warn('[p2p-transport-peerjs] ICE servers not fetched, trying again', error);
    }
  }
}

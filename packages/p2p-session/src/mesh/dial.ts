import type { DataChannel } from '../ports/transport.js';

const FIRST_BACKOFF_MS = 1_000;
const FIRST_REPAIR_DELAY_MS = 500;

/** Our attempts to open a channel to one peer, with exponential back-off between failures. */
export class Dial {
  /** The handshake in flight, if any. */
  channel: DataChannel | null = null;
  startedAt = 0;
  /**
   * Since when the signaling service has answered "nobody registered there". Stands until there is
   * proof to the contrary: a link, an incoming dial, a new address, or our own re-registration.
   */
  unavailableSince: number | null = null;
  private attempts = 0;
  private nextAttemptAt = 0;

  constructor(private readonly maxBackoffMs: number) {}

  get inFlight(): boolean {
    return this.channel !== null;
  }

  isDue(now: number): boolean {
    return !this.inFlight && now >= this.nextAttemptAt;
  }

  hasTimedOut(now: number, timeoutMs: number): boolean {
    return this.inFlight && now - this.startedAt > timeoutMs;
  }

  begin(channel: DataChannel, now: number): void {
    this.channel = channel;
    this.startedAt = now;
  }

  fail(now: number): void {
    const channel = this.channel;
    this.channel = null;
    this.attempts++;
    this.nextAttemptAt = now + Math.min(this.maxBackoffMs, FIRST_BACKOFF_MS * 2 ** (this.attempts - 1));
    channel?.close();
  }

  /** The handshake ended, one way or another: no longer in flight. */
  settle(channel: DataChannel): void {
    if (this.channel === channel) this.channel = null;
  }

  succeed(): void {
    this.restartBackoff();
  }

  /** What we learned before no longer applies: our registration with the signaling service was renewed. */
  restartBackoff(): void {
    this.attempts = 0;
    this.nextAttemptAt = 0;
    this.unavailableSince = null;
  }

  /** A link just broke: the first repair comes quickly. */
  repairSoon(now: number): void {
    this.attempts = 0;
    this.nextAttemptAt = now + FIRST_REPAIR_DELAY_MS;
  }

  /** Start over: the peer has a new address, or our own registration was renewed. */
  reset(): void {
    this.channel?.close();
    this.channel = null;
    this.attempts = 0;
    this.nextAttemptAt = 0;
    this.unavailableSince = null;
  }
}

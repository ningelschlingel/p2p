/**
 * Thrown by createRoom() and joinRoom() when something newer took their place: another attempt,
 * leave() or dispose(). Not a failure to report: whoever called the newer thing knows about it.
 */
export class AttemptSupersededError extends Error {
  override readonly name = 'AttemptSupersededError';

  constructor() {
    super('Superseded by a newer create, join, leave or dispose');
  }
}

export function isAttemptSuperseded(error: unknown): error is AttemptSupersededError {
  return error instanceof AttemptSupersededError;
}

/** One go at changing rooms. */
export interface Turn {
  readonly isCurrent: boolean;
  /** Throws an AttemptSupersededError once a newer turn began. */
  assertCurrent(): void;
}

/**
 * Entering and leaving rooms takes several round trips, and the application may change its mind
 * in between. Every such operation takes a turn; the newest one wins, and older ones find out at
 * their next step and clean up after themselves.
 */
export class Turns {
  private latest = 0;

  begin(): Turn {
    const id = ++this.latest;
    const isCurrent = (): boolean => this.latest === id;
    return {
      get isCurrent() {
        return isCurrent();
      },
      assertCurrent() {
        if (!isCurrent()) throw new AttemptSupersededError();
      },
    };
  }
}

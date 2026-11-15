import { isValidNamespace } from '../domain/peer-address.js';
import { HOUR, MINUTE, SECOND } from '../shared/time.js';

export interface SessionConfig {
  /**
   * Prefix of every peer address. Lets several applications share one signaling server without
   * reaching each other. Letters and digits only.
   */
  readonly namespace: string;
  /** Seat limit for new rooms. */
  readonly maxPlayers: number;
  /** Player names are cut to this length. Match it to what the room directory accepts. */
  readonly maxNameLength: number;
  /** A saved session older than this is not restored. */
  readonly savedSessionTtlMs: number;
  /**
   * A player we cannot reach, and know nothing more about, keeps their seat this long: their tab
   * may just be frozen in the background (phones do that), or their network may be flaky.
   */
  readonly seatGraceMs: number;
  /** A player who has demonstrably left keeps their seat only this long. Long enough for a reload. */
  readonly leftGraceMs: number;
  /** Peers ping each other this often, and answer every ping at once ... */
  readonly heartbeatMs: number;
  /** ... and a link that has been silent this long is declared dead ... */
  readonly deadAfterMs: number;
  /** ... with more patience for a tab in the background, whose timers the browser slows down. */
  readonly hiddenDeadAfterMs: number;
  /** A dial that has neither opened nor failed after this long is abandoned. */
  readonly dialTimeoutMs: number;
  /** Upper bound of the exponential redial back-off. */
  readonly redialMaxMs: number;
  /** The host must be known gone (goodbye, or not registered for signaling) this long before a takeover. */
  readonly hostGoneMs: number;
  /** A host nobody in the room can reach for this long is replaced, even without such proof. */
  readonly hostLostMs: number;
  /** Last resort: a host whose sign of life in the directory is this old is replaced. Keep well above roomTouchMs. */
  readonly hostLeaseMs: number;
  /** Extra wait per rank in the line of succession, so that the first candidate usually wins alone. */
  readonly takeoverStaggerMs: number;
  /** How often the host refreshes its sign of life and the room's expiry in the directory. */
  readonly roomTouchMs: number;
}

export const DEFAULT_SESSION_CONFIG: SessionConfig = Object.freeze({
  namespace: 'p2p',
  maxPlayers: 10,
  maxNameLength: 40,
  savedSessionTtlMs: 6 * HOUR,
  seatGraceMs: 2 * MINUTE,
  leftGraceMs: 15 * SECOND,
  heartbeatMs: 3 * SECOND,
  deadAfterMs: 10 * SECOND,
  hiddenDeadAfterMs: 20 * SECOND,
  dialTimeoutMs: 10 * SECOND,
  redialMaxMs: 10 * SECOND,
  hostGoneMs: 6 * SECOND,
  hostLostMs: 30 * SECOND,
  hostLeaseMs: 3 * MINUTE,
  takeoverStaggerMs: 2 * SECOND,
  roomTouchMs: MINUTE,
});

export function resolveSessionConfig(overrides: Partial<SessionConfig> = {}): SessionConfig {
  const config = { ...DEFAULT_SESSION_CONFIG, ...overrides };
  if (!isValidNamespace(config.namespace)) {
    throw new RangeError(`Session namespace "${config.namespace}" must consist of letters and digits only`);
  }
  if (!Number.isInteger(config.maxPlayers) || config.maxPlayers < 2) {
    throw new RangeError(`maxPlayers must be an integer of at least 2, got ${config.maxPlayers}`);
  }
  if (!Number.isInteger(config.maxNameLength) || config.maxNameLength < 1) {
    throw new RangeError(`maxNameLength must be a positive integer, got ${config.maxNameLength}`);
  }
  if (config.hostLeaseMs <= config.roomTouchMs) {
    throw new RangeError('hostLeaseMs must be greater than roomTouchMs, or every host would look absent');
  }
  return config;
}

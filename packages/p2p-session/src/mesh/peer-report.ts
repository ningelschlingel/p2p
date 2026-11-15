import type { SeatId } from '../domain/identifiers.js';

/** What a peer last told us about itself. Outlives the link, so that it can explain a silence. */
export class PeerReport {
  hidden = false;
  /** Whom the peer is linked to, as of its last ping. */
  links: readonly SeatId[] = [];
  /** Since when we know its tab said goodbye. It may still come back (reload) under a new address. */
  departedAt: number | null = null;
  /** It left the room on purpose ("Leave"). Final: it is never redialed. */
  quit = false;
}

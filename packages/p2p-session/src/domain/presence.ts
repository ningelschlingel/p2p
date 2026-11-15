/**
 * What we know about another player, from our own point of view.
 *
 *   active      linked, their tab is in the foreground
 *   background  linked, their tab is hidden. Still fully there.
 *   suspended   no link, and the last we heard was "I am in the background": the OS has most likely
 *               frozen the tab (typical on phones). It will probably come back.
 *   lost        no link, and no explanation (network trouble, crash). May come back.
 *   left        no link, and their tab is known to be gone: it said goodbye, or the signaling server
 *               confirms it is no longer registered.
 */
export type PeerPresence = 'active' | 'background' | 'suspended' | 'lost' | 'left';

export function isLinked(presence: PeerPresence): boolean {
  return presence === 'active' || presence === 'background';
}

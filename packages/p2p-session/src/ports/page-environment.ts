import type { Unsubscribe } from '../shared/store.js';

/** The page the session runs in: visibility, connectivity and the page lifecycle. */
export interface PageEnvironment {
  isHidden(): boolean;
  isOnline(): boolean;
  onVisibilityChange(listener: () => void): Unsubscribe;
  onOnline(listener: () => void): Unsubscribe;
  /** The page is being closed, reloaded or navigated away from (not merely hidden). */
  onPageHide(listener: () => void): Unsubscribe;
  /** The page came back from the browser's back/forward cache. */
  onPageRestore(listener: () => void): Unsubscribe;
}

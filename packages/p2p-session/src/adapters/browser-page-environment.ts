import type { PageEnvironment } from '../ports/page-environment.js';
import type { Unsubscribe } from '../shared/store.js';

export function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

export function browserPageEnvironment(): PageEnvironment {
  return {
    isHidden: () => document.hidden,
    isOnline: () => navigator.onLine,
    onVisibilityChange: (listener) => listen(document, 'visibilitychange', listener),
    onOnline: (listener) => listen(window, 'online', listener),
    onPageHide: (listener) => listen(window, 'pagehide', listener),
    onPageRestore: (listener) =>
      listen(window, 'pageshow', (event) => {
        if ((event as PageTransitionEvent).persisted) listener();
      }),
  };
}

function listen(target: EventTarget, type: string, listener: (event: Event) => void): Unsubscribe {
  target.addEventListener(type, listener);
  return () => target.removeEventListener(type, listener);
}

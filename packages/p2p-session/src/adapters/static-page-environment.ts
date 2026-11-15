import type { PageEnvironment } from '../ports/page-environment.js';

/** A page that is always visible and online, and never closes: for tests and non-browser runtimes. */
export function staticPageEnvironment(): PageEnvironment {
  const never = () => () => undefined;
  return {
    isHidden: () => false,
    isOnline: () => true,
    onVisibilityChange: never,
    onOnline: never,
    onPageHide: never,
    onPageRestore: never,
  };
}

export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for `work`, but never longer than `ms`. The work itself goes on in the background. */
export async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  await Promise.race([work.then(noop, noop), sleep(ms)]);
}

function noop(): void {}

export const HEARTBEAT_MS = 60_000;

/** Repeats `work` until the returned function is called. */
export type Timer = (ms: number, work: () => void) => () => void;

export const systemTimer: Timer = (ms, work) => {
  const timer = setInterval(work, ms);
  // The shift keeps the process alive, not its heartbeat.
  timer.unref();
  return () => clearInterval(timer);
};

/**
 * Beats until the returned function is called. A beat that fails is dropped, so it can never stop a job, and none starts while
 * the one before it is still being written.
 */
export function startHeartbeat(beat: () => Promise<void>, timer: Timer = systemTimer): () => Promise<void> {
  let latest: Promise<void> | undefined;
  const stop = timer(HEARTBEAT_MS, () => {
    latest ??= Promise.resolve().then(beat).catch(() => {}).then(() => {
      latest = undefined;
    });
  });
  return async () => {
    stop();
    await latest;
  };
}

const DEFAULT_DDNS_INTERVAL_SECONDS = 600;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface UpdateLoopHandle {
  stop(): void;
}

export function parseDDNSInterval(rawInterval: string | undefined): number {
  if (rawInterval === undefined) {
    return DEFAULT_DDNS_INTERVAL_SECONDS;
  }

  if (!/^\d+$/.test(rawInterval)) {
    throw new Error(
      `Environment variable DDNS_INTERVAL must be a positive integer, received "${rawInterval}".`,
    );
  }

  const seconds = Number(rawInterval);
  if (
    !Number.isSafeInteger(seconds) ||
    seconds <= 0 ||
    seconds * 1000 > MAX_TIMEOUT_MS
  ) {
    throw new Error(
      `Environment variable DDNS_INTERVAL must be between 1 and ${Math.floor(MAX_TIMEOUT_MS / 1000)} seconds, received "${rawInterval}".`,
    );
  }

  return seconds;
}

function isShutdownCancellation(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) {
    return false;
  }
  if (error === signal.reason) {
    return true;
  }
  if (error instanceof Error) {
    return error.cause === signal.reason || error.name === 'AbortError';
  }
  return false;
}

export function startUpdateLoop(
  task: (signal: AbortSignal) => Promise<void>,
  intervalMs: number,
  onError: (error: unknown) => void,
): UpdateLoopHandle {
  if (
    !Number.isFinite(intervalMs) ||
    intervalMs <= 0 ||
    intervalMs > MAX_TIMEOUT_MS
  ) {
    throw new RangeError(
      `Update loop interval must be between 1 and ${MAX_TIMEOUT_MS} ms, received ${intervalMs}.`,
    );
  }

  const shutdownController = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = () => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void runOnce();
    }, intervalMs);
  };

  const runOnce = async () => {
    if (stopped) {
      return;
    }
    try {
      await task(shutdownController.signal);
    } catch (error: unknown) {
      if (!isShutdownCancellation(error, shutdownController.signal)) {
        onError(error);
      }
    } finally {
      scheduleNext();
    }
  };

  void runOnce();

  return {
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      shutdownController.abort(
        new DOMException('Update loop stopped.', 'AbortError'),
      );
    },
  };
}

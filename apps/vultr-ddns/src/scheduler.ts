const DEFAULT_DDNS_INTERVAL_SECONDS = 600;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface UpdateLoopHandle {
  stop(): void;
}

export function parsePositiveIntSeconds(
  envName: string,
  raw: string | undefined,
  fallbackSeconds: number,
  maxSeconds: number,
): number {
  if (raw === undefined) return fallbackSeconds;
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `Environment variable ${envName} must be a positive integer, received "${raw}".`,
    );
  }
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > maxSeconds) {
    throw new Error(
      `Environment variable ${envName} must be between 1 and ${maxSeconds} seconds, received "${raw}".`,
    );
  }
  return seconds;
}

export function parseDDNSInterval(rawInterval: string | undefined): number {
  return parsePositiveIntSeconds(
    'DDNS_INTERVAL',
    rawInterval,
    DEFAULT_DDNS_INTERVAL_SECONDS,
    Math.floor(MAX_TIMEOUT_MS / 1000),
  );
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

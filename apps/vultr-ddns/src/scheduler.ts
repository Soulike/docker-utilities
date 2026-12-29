const DEFAULT_DDNS_INTERVAL_SECONDS = 600;
const MAX_TIMEOUT_MS = 2_147_483_647;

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

export class UpdateLoop {
  private readonly task: (signal: AbortSignal) => Promise<void>;
  private readonly intervalMs: number;
  private readonly onError: (error: unknown) => void;
  private readonly shutdownController = new AbortController();
  private started = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    task: (signal: AbortSignal) => Promise<void>,
    intervalMs: number,
    onError: (error: unknown) => void,
  ) {
    if (
      !Number.isFinite(intervalMs) ||
      intervalMs <= 0 ||
      intervalMs > MAX_TIMEOUT_MS
    ) {
      throw new RangeError(
        `Update loop interval must be between 1 and ${MAX_TIMEOUT_MS} ms, received ${intervalMs}.`,
      );
    }
    this.task = task;
    this.intervalMs = intervalMs;
    this.onError = onError;
  }

  public start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.runOnce();
  }

  public stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.shutdownController.abort(
      new DOMException('Update loop stopped.', 'AbortError'),
    );
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runOnce();
    }, this.intervalMs);
  }

  private async runOnce(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.task(this.shutdownController.signal);
    } catch (error: unknown) {
      if (!this.isShutdownCancellation(error)) {
        this.onError(error);
      }
    } finally {
      this.scheduleNext();
    }
  }

  private isShutdownCancellation(error: unknown): boolean {
    const signal = this.shutdownController.signal;
    if (!signal.aborted) return false;
    if (error === signal.reason) return true;
    if (error instanceof Error) {
      return error.cause === signal.reason || error.name === 'AbortError';
    }
    return false;
  }
}

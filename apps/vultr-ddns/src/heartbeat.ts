import {randomBytes} from 'node:crypto';
import {constants as fsConstants} from 'node:fs';
import {open, rename, unlink} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import process from 'node:process';

import {z} from 'zod';

import {
  getTargetRecordKey,
  parseTargetConfig,
  type TargetRecord,
} from './config.ts';

export const DEFAULT_HEARTBEAT_FILE_PATH = '/tmp/vultr-ddns-heartbeat.json';
export const HEARTBEAT_STALE_INTERVAL_MULTIPLIER = 3;

const HeartbeatFileSchema = z.strictObject({
  targets: z.record(
    z.string(),
    z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  ),
});

export type HeartbeatStatus =
  {readonly healthy: true} | {readonly healthy: false; readonly reason: string};

export interface HeartbeatWriterOptions {
  readonly filePath?: string;
  readonly now?: () => number;
}

export interface HeartbeatWriter {
  recordTargetSuccess(target: TargetRecord): Promise<void>;
}

export interface EvaluateHeartbeatOptions {
  readonly targets: readonly TargetRecord[];
  readonly syncIntervalSeconds: number;
  readonly filePath?: string;
  readonly now?: () => number;
}

export interface EvaluateHeartbeatFromEnvOptions {
  readonly filePath?: string;
  readonly now?: () => number;
}

function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

async function writeFileAtomically(
  filePath: string,
  contents: string,
): Promise<void> {
  const tempPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let createdTempFile = false;

  try {
    const handle = await open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    createdTempFile = true;
    try {
      await handle.writeFile(contents, 'utf-8');
    } finally {
      await handle.close();
    }

    await rename(tempPath, filePath);
    createdTempFile = false;
  } catch (error: unknown) {
    if (createdTempFile) {
      await unlink(tempPath).catch(() => undefined);
    }
    throw error;
  }
}

export function createHeartbeatWriter(
  options: HeartbeatWriterOptions = {},
): HeartbeatWriter {
  const filePath = options.filePath ?? DEFAULT_HEARTBEAT_FILE_PATH;
  const now = options.now ?? Date.now;
  const lastSuccessByTarget = new Map<string, number>();
  let pendingWrite: Promise<void> = Promise.resolve();

  function recordTargetSuccess(target: TargetRecord): Promise<void> {
    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
      return Promise.reject(
        new RangeError(
          `Heartbeat clock must return a positive safe integer timestamp, received ${timestamp}.`,
        ),
      );
    }

    const key = getTargetRecordKey(target);
    const nextWrite = pendingWrite
      .catch(() => undefined)
      .then(async () => {
        lastSuccessByTarget.set(key, timestamp);
        const payload = JSON.stringify({
          targets: Object.fromEntries(lastSuccessByTarget),
        });
        await writeFileAtomically(filePath, `${payload}\n`);
      });
    pendingWrite = nextWrite;
    return nextWrite;
  }

  return {recordTargetSuccess};
}

async function readHeartbeatText(
  filePath: string,
): Promise<
  | {readonly ok: true; readonly text: string}
  | {readonly ok: false; readonly reason: string}
> {
  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(filePath, openFlags);
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT') {
      return {
        ok: false,
        reason: `Heartbeat file "${filePath}" does not exist.`,
      };
    }
    return {
      ok: false,
      reason: `Failed to open heartbeat file "${filePath}"${code ? ` (${code})` : ''}.`,
    };
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return {
        ok: false,
        reason: `Heartbeat path "${filePath}" is not a regular file.`,
      };
    }
    const text = await handle.readFile({encoding: 'utf-8'});
    return {ok: true, text};
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    return {
      ok: false,
      reason: `Failed to read heartbeat file "${filePath}"${code ? ` (${code})` : ''}.`,
    };
  } finally {
    await handle.close();
  }
}

export async function evaluateHeartbeat(
  options: EvaluateHeartbeatOptions,
): Promise<HeartbeatStatus> {
  if (options.targets.length === 0) {
    return {healthy: false, reason: 'No target records configured.'};
  }

  if (
    !Number.isFinite(options.syncIntervalSeconds) ||
    options.syncIntervalSeconds <= 0
  ) {
    return {
      healthy: false,
      reason: `Invalid sync interval: ${options.syncIntervalSeconds}.`,
    };
  }

  const filePath = options.filePath ?? DEFAULT_HEARTBEAT_FILE_PATH;
  const readResult = await readHeartbeatText(filePath);
  if (!readResult.ok) {
    return {healthy: false, reason: readResult.reason};
  }

  // Sample evaluation time after loading the snapshot so a concurrent atomic
  // heartbeat replacement published before open() cannot appear future-dated.
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    return {
      healthy: false,
      reason: `Invalid current clock timestamp: ${nowMs}.`,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readResult.text);
  } catch {
    return {
      healthy: false,
      reason: `Heartbeat file "${filePath}" contains malformed JSON.`,
    };
  }

  const validated = HeartbeatFileSchema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      healthy: false,
      reason: `Heartbeat file "${filePath}" has an invalid heartbeat schema or timestamp.`,
    };
  }

  const timestamps = new Map(Object.entries(validated.data.targets));
  const maxAgeMs =
    options.syncIntervalSeconds * 1000 * HEARTBEAT_STALE_INTERVAL_MULTIPLIER;

  for (const target of options.targets) {
    const key = getTargetRecordKey(target);
    const lastSuccessMs = timestamps.get(key);
    if (lastSuccessMs === undefined) {
      return {
        healthy: false,
        reason: `Target ${target.displayName} (${target.type}) has no recorded heartbeat.`,
      };
    }

    const ageMs = nowMs - lastSuccessMs;
    if (ageMs < 0) {
      return {
        healthy: false,
        reason: `Target ${target.displayName} (${target.type}) has a future heartbeat timestamp.`,
      };
    }

    if (ageMs > maxAgeMs) {
      return {
        healthy: false,
        reason: `Target ${target.displayName} (${target.type}) heartbeat is stale (${ageMs}ms old; max ${maxAgeMs}ms).`,
      };
    }
  }

  return {healthy: true};
}

export async function evaluateHeartbeatFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: EvaluateHeartbeatFromEnvOptions = {},
): Promise<HeartbeatStatus> {
  let targetConfig;
  try {
    targetConfig = parseTargetConfig(env);
  } catch (error: unknown) {
    return {
      healthy: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  return evaluateHeartbeat({
    targets: targetConfig.targets,
    syncIntervalSeconds: targetConfig.syncIntervalSeconds,
    ...(options.filePath !== undefined ? {filePath: options.filePath} : {}),
    ...(options.now !== undefined ? {now: options.now} : {}),
  });
}

import process from 'node:process';

import {
  evaluateHeartbeatFromEnv,
  type EvaluateHeartbeatFromEnvOptions,
} from './heartbeat.ts';

export async function runHealthcheck(
  env: NodeJS.ProcessEnv = process.env,
  options: EvaluateHeartbeatFromEnvOptions = {},
  reportError: (message: string) => void = console.error,
): Promise<number> {
  const status = await evaluateHeartbeatFromEnv(env, options);
  if (!status.healthy) {
    reportError(`Unhealthy: ${status.reason}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = await runHealthcheck(process.env);
}

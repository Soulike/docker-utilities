const POSITIVE_INTEGER_PATTERN = /^\d+$/;

export interface ParsePositiveIntegerEnvSecondsOptions {
  readonly envVarName: string;
  readonly rawValue: string | undefined;
  readonly defaultSeconds: number;
  readonly maxSeconds: number;
}

export function parsePositiveIntegerEnvSeconds(
  options: ParsePositiveIntegerEnvSecondsOptions,
): number {
  const {envVarName, rawValue, defaultSeconds, maxSeconds} = options;
  if (rawValue === undefined) {
    return defaultSeconds;
  }

  if (!POSITIVE_INTEGER_PATTERN.test(rawValue)) {
    throw new Error(
      `Environment variable ${envVarName} must be a positive integer, received "${rawValue}".`,
    );
  }

  const seconds = Number(rawValue);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > maxSeconds) {
    throw new Error(
      `Environment variable ${envVarName} must be between 1 and ${maxSeconds} seconds, received "${rawValue}".`,
    );
  }

  return seconds;
}

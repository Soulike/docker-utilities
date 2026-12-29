export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export function composeAbortSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal === undefined
    ? timeoutSignal
    : AbortSignal.any([callerSignal, timeoutSignal]);
}

export async function consumeResponseBody(response: Response): Promise<void> {
  if (response.body === null) {
    return;
  }
  try {
    await response.text();
  } catch (error: unknown) {
    await response.body.cancel().catch(() => undefined);
    throw error;
  }
}

export async function readErrorBody(
  response: Response,
  callerSignal?: AbortSignal,
): Promise<string> {
  if (response.body === null) {
    return '';
  }
  try {
    return (await response.text()).trim();
  } catch (error: unknown) {
    await response.body.cancel().catch(() => undefined);
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? error;
    }
    return '';
  }
}

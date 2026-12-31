import "./only";

export const SCAN_RETRY_DELAY_MS = 1000;

/** One retry with a short delay for transient worker failures (network, timeout, 5xx).
 *  Resume is never retried (a one-time credential envelope), and 4xx answers are returned as-is. */
export async function postScanWithRetry<P extends { command: { action: string } }>(
  post: (payload: P) => Promise<Response>,
  payload: P,
  delayMs = SCAN_RETRY_DELAY_MS,
): Promise<Response> {
  const attempts = payload.command.action === "resume" ? 1 : 2;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await post(payload);
      if (response.status < 500 || attempt === attempts - 1) return response;
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) throw error;
    }
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw lastError instanceof Error ? lastError : new Error("scan failed");
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** GET a JSON document with a short timeout. Network failures and non-2xx responses throw. */
export async function getJson<T = unknown>(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 5000,
): Promise<T> {
  const res = await fetchFn(url, {
    headers: { Accept: "application/json", ...headers },
    signal:  AbortSignal.timeout(timeoutMs),

    // A redirect would carry the key headers to wherever it points.
    redirect: "error",
  });

  if (!res.ok) {
    throw new HttpError(res.status, `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
  }

  return (await res.json()) as T;
}

/** A short human message for a failed probe. */
export function describeError(err: unknown): string {
  if (err instanceof HttpError) {
    if (err.status === 401) {
      return "unauthorized — check the key or log in again";
    }

    if (err.status === 403) {
      return "forbidden — the key lacks access to this endpoint";
    }

    if (err.status === 404) {
      return "endpoint not found";
    }

    if (err.status === 429) {
      return "rate limited — try again shortly";
    }

    return err.message;
  }

  const e = err as Error & { cause?: { code?: string } };

  if (e?.name === "TimeoutError" || e?.name === "AbortError") {
    return "timed out";
  }

  const code = e?.cause?.code;

  if (code === "ECONNREFUSED") {
    return "not running (connection refused)";
  }

  if (code === "ENOTFOUND") {
    return "host not found";
  }

  return e?.message ?? String(err);
}

export const usd = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? "?" : `$${n.toFixed(2)}`);

// A small client for the Perflo API, written only from docs.perflo.ai.
// - Sends the server key as a Bearer token and no version header (API version 2026-12-01).
// - Sends an Idempotency-Key on every POST, and reuses it when it retries.
// - Branches on error.code, never on error.message.
// - Waits for Retry-After on 401 (key getting ready), 409 idempotency_key_in_use and 429.
import { randomUUID } from "node:crypto";

export const SANDBOX = "https://api-sandbox.perflo.ai/v1";

export class PerfloError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly param: string | null,
    readonly requestId: string | null,
    readonly details: unknown,
  ) {
    super(`${status} ${code}: ${message}${requestId ? ` (request ${requestId})` : ""}`);
  }
}

type Options = { idempotencyKey?: string; query?: Record<string, string | number | undefined> };

export class Perflo {
  constructor(
    private readonly apiKey: string,
    private readonly base = SANDBOX,
  ) {
    if (!apiKey) throw new Error("PERFLO_API_KEY is not set");
    if (base === SANDBOX && !apiKey.startsWith("sk_test_")) {
      throw new Error("The sandbox takes test keys only (sk_test_...)");
    }
  }

  get<T>(path: string, opts: Options = {}) {
    return this.request<T>("GET", path, undefined, opts);
  }

  post<T>(path: string, body?: unknown, opts: Options = {}) {
    // One key per logical request; the retry loop below reuses it.
    return this.request<T>("POST", path, body, { ...opts, idempotencyKey: opts.idempotencyKey ?? randomUUID() });
  }

  patch<T>(path: string, body: unknown, opts: Options = {}) {
    return this.request<T>("PATCH", path, body, { ...opts, idempotencyKey: opts.idempotencyKey ?? randomUUID() });
  }

  delete<T>(path: string) {
    return this.request<T>("DELETE", path, undefined, {});
  }

  private async request<T>(method: string, path: string, body: unknown, opts: Options): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(100_000), // money calls get up to 95 s
      });
      const text = await res.text();
      const json = text ? JSON.parse(text) : null;
      if (res.ok) return json as T;

      const err = json?.error ?? {};
      const retryAfter = Number(res.headers.get("retry-after"));
      const retryable =
        (res.status === 401 && err.code === "invalid_api_key" && retryAfter > 0) || // key still getting ready
        (res.status === 409 && err.code === "idempotency_key_in_use") ||
        res.status === 429 ||
        (res.status === 503 && opts.idempotencyKey !== undefined);
      if (retryable && attempt < 4) {
        await new Promise((r) => setTimeout(r, Math.max(1, retryAfter || attempt * 2) * 1000));
        continue; // same Idempotency-Key, same body
      }
      throw new PerfloError(res.status, err.code ?? "unknown", err.message ?? text, err.param ?? null, err.request_id ?? null, err.details);
    }
  }
}

export type Money = { amount: string; currency: string };
export type List<T> = { object: "list"; data: T[]; has_more: boolean; next_cursor: string | null };

import type { Logger } from "./logger.js";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/120.0.0.0 Safari/537.36";

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB safety cap against oversized upstream payloads
export const DEFAULT_TIMEOUT_MS = 25_000;
export const DEFAULT_MAX_REDIRECTS = 5;
export const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public readonly bodyText: string,
    public readonly headers: Headers,
  ) {
    super(`HTTP ${status} for ${url}`);
    this.name = "HttpStatusError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor(url: string, maxBytes: number) {
    super(`Response from ${url} exceeded ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
  }
}

export class UnsafeUrlError extends Error {
  constructor(url: string, reason: string) {
    super(`Rejected URL (${reason}): ${url}`);
    this.name = "UnsafeUrlError";
  }
}

export class TooManyRedirectsError extends Error {
  constructor(url: string, maxRedirects: number) {
    super(`Exceeded maximum redirects (${maxRedirects}) for ${url}`);
    this.name = "TooManyRedirectsError";
  }
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  expiresAt?: number;
}

function defaultCookiePath(pathname?: string): string {
  if (!pathname || !pathname.startsWith("/")) return "/";
  const lastSlash = pathname.lastIndexOf("/");
  return lastSlash > 0 ? pathname.slice(0, lastSlash) : "/";
}

function domainMatches(requestHost: string, cookieDomain: string, hostOnly: boolean): boolean {
  if (!cookieDomain) return true;
  if (hostOnly) return requestHost === cookieDomain;
  return requestHost === cookieDomain || requestHost.endsWith(`.${cookieDomain}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (cookiePath.endsWith("/")) return requestPath.startsWith(cookiePath);
  return requestPath.startsWith(`${cookiePath}/`);
}

export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  storeFromHeaders(headers: Headers, requestUrl?: URL, nowMs: number = Date.now()): void {
    const rawList = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    const reqHost = requestUrl?.hostname.toLowerCase() ?? "";
    for (const raw of rawList) {
      const segments = raw.split(";");
      const pair = segments[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!name) continue;

      let domain = reqHost;
      let hostOnly = true;
      let cookiePath = defaultCookiePath(requestUrl?.pathname);
      let maxAgeMs: number | undefined;
      let expiresMs: number | undefined;

      for (let i = 1; i < segments.length; i += 1) {
        const attr = segments[i]!.trim();
        if (!attr) continue;
        const attrEq = attr.indexOf("=");
        const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
        const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";

        if (attrName === "max-age" && attrVal !== "") {
          const secs = Number.parseInt(attrVal, 10);
          if (Number.isFinite(secs)) {
            maxAgeMs = secs <= 0 ? 0 : nowMs + secs * 1000;
          }
        } else if (attrName === "expires" && attrVal !== "") {
          const parsed = Date.parse(attrVal);
          if (!Number.isNaN(parsed)) {
            expiresMs = parsed;
          }
        } else if (attrName === "domain" && attrVal !== "") {
          domain = attrVal.replace(/^\.+/, "").toLowerCase();
          hostOnly = false;
        } else if (attrName === "path" && attrVal.startsWith("/")) {
          cookiePath = attrVal;
        }
      }

      if (reqHost && !hostOnly && !domainMatches(reqHost, domain, false)) {
        continue;
      }

      const expiresAt = maxAgeMs !== undefined ? maxAgeMs : expiresMs;
      const key = `${domain}|${cookiePath}|${name}`;
      if (expiresAt !== undefined && expiresAt <= nowMs) {
        this.cookies.delete(key);
        // Also remove unscoped fallback if requestUrl was omitted on earlier store
        if (!domain) {
          for (const [existingKey, existing] of this.cookies) {
            if (existing.name === name && existing.path === cookiePath) {
              this.cookies.delete(existingKey);
            }
          }
        }
        continue;
      }

      this.cookies.set(key, { name, value, domain, hostOnly, path: cookiePath, expiresAt });
    }
  }

  toHeader(requestUrl?: URL, nowMs: number = Date.now()): string {
    if (this.cookies.size === 0) return "";
    const reqHost = requestUrl?.hostname.toLowerCase() ?? "";
    const reqPath = requestUrl?.pathname || "/";
    const parts: string[] = [];
    for (const [key, entry] of this.cookies) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= nowMs) {
        this.cookies.delete(key);
        continue;
      }
      if (requestUrl) {
        if (!domainMatches(reqHost, entry.domain, entry.hostOnly)) continue;
        if (!pathMatches(reqPath, entry.path)) continue;
      }
      parts.push(`${entry.name}=${entry.value}`);
    }
    return parts.join("; ");
  }
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  allowedHosts: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  retryableStatuses?: ReadonlySet<number>;
  cookieJar?: CookieJar;
  secretToRedact?: string;
  logger?: Logger;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  headers: Headers;
  text: string;
}

export function redactSecret(text: string, secret?: string): string {
  if (!text || !secret) return text;
  return text.split(secret).join("[REDACTED]");
}

export function assertSafeHttpsUrl(rawUrl: string, allowedHosts: readonly string[], secret?: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), "invalid URL");
  }
  const normalizedHosts = allowedHosts.map((h) => h.toLowerCase());
  if (parsed.protocol !== "https:") {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), `scheme ${parsed.protocol} not allowed`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), "userinfo not allowed");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), `port ${parsed.port} not allowed`);
  }
  if (!normalizedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), `host ${parsed.hostname} not in allowlist`);
  }
  return parsed;
}

export function retryAfterMs(headers: Headers, bodyText: string, maxDelayMs: number): number | null {
  const header = headers.get("retry-after");
  if (header) {
    const trimmed = header.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric >= 0) {
      return Math.min(numeric * 1000, maxDelayMs);
    }
    const targetMs = Date.parse(trimmed);
    if (!Number.isNaN(targetMs)) {
      return Math.min(Math.max(0, targetMs - Date.now()), maxDelayMs);
    }
  }

  if (bodyText.startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as { parameters?: { retry_after?: unknown } };
      const retryAfter = Number(parsed?.parameters?.retry_after);
      if (Number.isFinite(retryAfter) && retryAfter >= 0) {
        return Math.min(retryAfter * 1000, maxDelayMs);
      }
    } catch {
      // ignore non-JSON body
    }
  }
  return null;
}

async function readTextCapped(response: Response, safeUrl: string, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError(safeUrl, maxBytes);
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ResponseTooLargeError(safeUrl, maxBytes);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(safeUrl, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchOnceWithSafeRedirects(url: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  let currentUrl = url;
  let currentMethod = opts.method ?? "GET";
  let currentBody = opts.body;
  let currentHeaders: Record<string, string> = {
    "User-Agent": DEFAULT_USER_AGENT,
    ...opts.headers,
  };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new Error("Aborted");
    }
    const validated = assertSafeHttpsUrl(currentUrl, opts.allowedHosts, opts.secretToRedact);
    const headers: Record<string, string> = { ...currentHeaders };
    const cookieHeader = opts.cookieJar?.toHeader(validated);
    if (cookieHeader && !headers.Cookie && !headers.cookie) {
      headers.Cookie = cookieHeader;
    }

    const controller = new AbortController();
    const onOuterAbort = (): void => {
      controller.abort(opts.signal?.reason ?? new Error("Aborted"));
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onOuterAbort();
      } else {
        opts.signal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await fetchImpl(validated.toString(), {
        method: currentMethod,
        headers,
        body: currentBody,
        redirect: "manual",
        signal: controller.signal,
      });

      opts.cookieJar?.storeFromHeaders(response.headers, validated);

      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (location) {
        await response.body?.cancel().catch(() => {});
        if (hop === maxRedirects) {
          throw new TooManyRedirectsError(redactSecret(url, opts.secretToRedact), maxRedirects);
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, validated).toString();
        } catch {
          throw new UnsafeUrlError(redactSecret(location, opts.secretToRedact), "malformed redirect Location");
        }
        assertSafeHttpsUrl(nextUrl, opts.allowedHosts, opts.secretToRedact);
        currentUrl = nextUrl;
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === "POST")) {
          currentMethod = "GET";
          currentBody = undefined;
          const stripped: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            const lower = k.toLowerCase();
            if (lower !== "content-type" && lower !== "content-length") {
              stripped[k] = v;
            }
          }
          currentHeaders = stripped;
        }
        continue;
      }

      const safeUrl = redactSecret(validated.toString(), opts.secretToRedact);
      const text = await readTextCapped(response, safeUrl, maxBytes);
      if (!response.ok) {
        throw new HttpStatusError(
          response.status,
          safeUrl,
          redactSecret(text, opts.secretToRedact),
          response.headers,
        );
      }
      return {
        url: safeUrl,
        status: response.status,
        headers: response.headers,
        text,
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  throw new Error(`Unexpected redirect termination for ${redactSecret(url, opts.secretToRedact)}`);
}

function redactThrownError(err: unknown, secret?: string, seen = new WeakSet<object>()): unknown {
  if (!secret) return err;
  if (typeof err === "string") {
    return redactSecret(err, secret);
  }
  if (err instanceof Error) {
    if (seen.has(err)) {
      return new Error("[Circular]");
    }
    seen.add(err);

    const hasCause = "cause" in err && err.cause !== undefined;
    const redactedCause = hasCause ? redactThrownError(err.cause, secret, seen) : undefined;
    const messageChanged = err.message.includes(secret);
    const stackChanged = typeof err.stack === "string" && err.stack.includes(secret);
    const causeChanged = hasCause && redactedCause !== err.cause;

    if (!messageChanged && !stackChanged && !causeChanged) {
      return err;
    }

    const sanitized = new Error(
      redactSecret(err.message, secret),
      hasCause ? { cause: redactedCause } : undefined,
    );
    sanitized.name = err.name;
    if (typeof err.stack === "string") {
      sanitized.stack = redactSecret(err.stack, secret);
    }
    return sanitized;
  }
  if (err && typeof err === "object") {
    if (seen.has(err)) return "[Circular]";
    seen.add(err);
    let changed = false;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(err as Record<string, unknown>)) {
      const redactedVal = redactThrownError(v, secret, seen);
      if (redactedVal !== v) changed = true;
      copy[k] = redactedVal;
    }
    return changed ? copy : err;
  }
  return err;
}

/**
 * Fetch an HTTPS URL with strict per-hop host allowlisting (SSRF guard), response size cap,
 * cookie persistence, Retry-After support, and jittered exponential backoff.
 */
export async function safeFetchText(url: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const maxDelayMs = opts.maxDelayMs ?? 20_000;
  const retryable = opts.retryableStatuses ?? RETRYABLE_HTTP_STATUSES;
  const jitter = opts.jitter ?? true;
  const sleep = opts.sleepImpl ?? ((ms: number) => abortableSleep(ms, opts.signal));
  const safeUrl = redactSecret(url, opts.secretToRedact);
  let delayMs = opts.baseDelayMs ?? 1500;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (opts.signal?.aborted) {
      throw redactThrownError(opts.signal.reason ?? new Error("Aborted"), opts.secretToRedact);
    }
    try {
      return await fetchOnceWithSafeRedirects(url, opts);
    } catch (err) {
      if (
        err instanceof UnsafeUrlError ||
        err instanceof ResponseTooLargeError ||
        err instanceof TooManyRedirectsError
      ) {
        throw err;
      }
      if (opts.signal?.aborted) {
        throw redactThrownError(err, opts.secretToRedact);
      }
      if (err instanceof HttpStatusError) {
        if (!retryable.has(err.status) || attempt >= maxAttempts) {
          throw err;
        }
        const serverWait = retryAfterMs(err.headers, err.bodyText, maxDelayMs);
        let waitMs = serverWait ?? delayMs;
        if (serverWait === null && jitter && waitMs > 0) {
          waitMs = Math.round(waitMs * (0.8 + Math.random() * 0.4));
        }
        waitMs = Math.min(waitMs, maxDelayMs);
        opts.logger?.warning(
          `HTTP ${err.status} for ${safeUrl} (attempt ${attempt}/${maxAttempts}); retrying in ${(waitMs / 1000).toFixed(2)}s`,
        );
        if (waitMs > 0) await sleep(waitMs);
        delayMs = Math.min(delayMs * 2, maxDelayMs);
        continue;
      }

      if (attempt >= maxAttempts) {
        throw redactThrownError(err, opts.secretToRedact);
      }
      let waitMs = delayMs;
      if (jitter && waitMs > 0) {
        waitMs = Math.round(waitMs * (0.8 + Math.random() * 0.4));
      }
      waitMs = Math.min(waitMs, maxDelayMs);
      const errName = err instanceof Error ? err.name : "Error";
      opts.logger?.warning(
        `${errName} for ${safeUrl} (attempt ${attempt}/${maxAttempts}); retrying in ${(waitMs / 1000).toFixed(2)}s`,
      );
      if (waitMs > 0) await sleep(waitMs);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }

  throw new Error(`Exhausted retries for ${safeUrl}`);
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0 || signal?.aborted) return [];
  const slots: Array<{ value: R } | undefined> = new Array(items.length);
  let nextIndex = 0;
  const concurrency = Math.max(1, Math.min(limit, items.length));

  async function loop(): Promise<void> {
    while (nextIndex < items.length) {
      if (signal?.aborted) break;
      const current = nextIndex;
      nextIndex += 1;
      slots[current] = { value: await worker(items[current]!, current) };
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => loop()));

  const results: R[] = [];
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (slot !== undefined) {
      results.push(slot.value);
    }
  }
  return results;
}

/** Thin HTTP client for the Timestamped API. Never throws on HTTP status; callers branch on it. */

export interface ClientConfig {
  baseUrl: string; // e.g. https://timestamped.io/api/v1
  apiKey?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  userAgent?: string;
}

export interface ApiResponse {
  status: number;
  body: any;
  retryAfter?: number;
}

export interface RequestOptions {
  json?: unknown;
  form?: Record<string, string>;
  query?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export class TimestampedClient {
  readonly baseUrl: string;
  readonly hasKey: boolean;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;

  constructor(cfg: ClientConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.apiKey = cfg.apiKey || undefined;
    this.hasKey = Boolean(this.apiKey);
    this.fetchImpl = cfg.fetch ?? fetch;
    this.sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = cfg.now ?? Date.now;
    this.userAgent = cfg.userAgent ?? "timestamped-mcp";
  }

  url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  async request(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResponse> {
    const url = new URL(this.url(path));
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);

    const headers: Record<string, string> = { ...opts.headers, Accept: "application/json", "User-Agent": this.userAgent };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(opts.form)) fd.append(k, v);
      body = fd;
    }

    const res = await this.fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body: keep the text */
    }
    const ra = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
    return { status: res.status, body: parsed, retryAfter: Number.isFinite(ra) ? ra : undefined };
  }
}

/** The API's error detail as one readable string. */
export function detailOf(r: ApiResponse): string {
  const d = r.body?.detail ?? r.body;
  if (typeof d === "string") return d;
  if (Array.isArray(d)) return d.map((e) => e?.msg ?? JSON.stringify(e)).join("; ");
  return JSON.stringify(d);
}

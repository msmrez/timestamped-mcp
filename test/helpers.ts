import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { TimestampedClient } from "../src/client.js";
import { createServer } from "../src/server.js";

export const H = "a".repeat(64);
export const TX = "b".repeat(64);
export const BASE = "https://api.test/api/v1";

export type Route = (req: { method: string; path: string; url: URL; body: any }) => { status?: number; body?: any; headers?: Record<string, string> } | undefined;

/** Fake API: routes answer in order; records every request. Nothing touches the network or spends coins. */
export function fakeApi(route: Route, clock: { t: number; latencyMs: number }) {
  const calls: { method: string; path: string; query: Record<string, string>; body: any; auth: string | null; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: URL | string, init: RequestInit = {}) => {
    clock.t += clock.latencyMs;
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    let body: any = init.body;
    if (typeof body === "string") body = JSON.parse(body);
    else if (body instanceof FormData) body = Object.fromEntries(body.entries());
    const headers = (init.headers as Record<string, string>) ?? {};
    const auth = headers.Authorization ?? null;
    const method = init.method ?? "GET";
    calls.push({ method, path, query: Object.fromEntries(url.searchParams), body, auth, headers });
    const r = route({ method, path, url, body }) ?? { status: 404, body: { detail: "no route" } };
    return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

export async function connect(route: Route, { apiKey = "tsk_test" as string | null, latencyMs = 0, remote = false } = {}) {
  const clock = { t: 0, latencyMs };
  const api = fakeApi(route, clock);
  const tc = new TimestampedClient({
    baseUrl: BASE, apiKey: apiKey ?? undefined, fetch: api.fetchImpl,
    sleep: async (ms) => { clock.t += ms; }, now: () => clock.t,
  });
  const server = createServer(tc, { pollMs: 1000, maxWaitSeconds: 50, remote });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name, arguments: args });
    const text: string = res.content[0].text;
    let data: any = text; // schema validation errors come back as plain text
    try { data = JSON.parse(text); } catch { /* keep text */ }
    return { isError: Boolean(res.isError), data };
  };
  return { client, call, calls: api.calls, clock };
}

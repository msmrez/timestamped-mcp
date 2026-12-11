import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpApp } from "../src/http.js";

const H = "a".repeat(64);
let closers: (() => void)[] = [];
afterEach(() => {
  closers.forEach((c) => c());
  closers = [];
});

/** The hosted server on a free port, with a fake API behind it that records the key each call carried. */
async function start(allowedOrigins?: string[]) {
  const keys: (string | null)[] = [];
  const requests: { headers: Record<string, string>; body: unknown }[] = [];
  const fetchImpl = (async (_input: URL | string, init: RequestInit = {}) => {
    keys.push((init.headers as Record<string, string>)?.Authorization ?? null);
    requests.push({ headers: (init.headers as Record<string, string>) ?? {}, body: init.body });
    return new Response(JSON.stringify({ file_hash: H, timestamps: [] }), { status: 200 });
  }) as typeof fetch;
  const server = createHttpApp({ apiBaseUrl: "https://api.test/api/v1", fetchImpl, allowedOrigins }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  closers.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, keys, requests };
}

async function connect(url: string, key: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  closers.push(() => void client.close());
  return client;
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
const post = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(init) });

describe("hosted MCP over HTTP", () => {
  it("serves the same tools to a caller with an API key, and calls the API with that caller's key", async () => {
    const { url, keys } = await start();
    const alice = await connect(url, "ts_alice");
    const bob = await connect(url, "ts_bob");
    const names = (await alice.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["buy_credits", "check_url_changed", "get_credits", "get_evidence_pack", "get_invoice", "get_proof", "get_receipt", "reanchor_batch", "record_run", "record_steps", "stamp_hash", "stamp_url", "verify_receipt", "verify_stamp"]);
    await alice.callTool({ name: "verify_stamp", arguments: { txid: "b".repeat(64), sha256: H } });
    await bob.callTool({ name: "verify_stamp", arguments: { txid: "b".repeat(64), sha256: H } });
    expect(new Set(keys)).toEqual(new Set(["Bearer ts_alice", "Bearer ts_bob"]));
    expect(keys.indexOf("Bearer ts_alice")).toBeLessThan(keys.indexOf("Bearer ts_bob"));
  });

  it("refuses to read a file on the server's own disk", async () => {
    const { url, keys } = await start();
    const client = await connect(url, "ts_alice");
    const r = (await client.callTool({ name: "stamp_hash", arguments: { file_path: "/etc/passwd" } })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("cannot read files");
    const v = (await client.callTool({ name: "verify_receipt", arguments: { receipt: {}, file_path: "/etc/passwd" } })) as { isError?: boolean; content: { text: string }[] };
    expect(v.isError).toBe(true);
    expect(v.content[0].text).toContain("cannot read files");
    expect(keys).toEqual([]);
  });

  it("record_steps uses the caller's key, sends the Idempotency-Key, and hashes content in memory", async () => {
    const { url, keys, requests } = await start();
    const client = await connect(url, "ts_alice");
    await client.callTool({ name: "record_steps", arguments: { steps: [{ content: "private step text" }], idempotency_key: "k-1" } });
    expect(keys).toEqual(["Bearer ts_alice"]);
    expect(requests[0].headers["Idempotency-Key"]).toBe("k-1");
    expect(String(requests[0].body)).not.toContain("private step text");
  });

  it("needs an API key, and takes no browser origin it was not told about", async () => {
    const { url } = await start(["https://app.example"]);
    const noKey = await post(url);
    expect(noKey.status).toBe(401);
    expect(noKey.headers.get("www-authenticate")).toContain("Bearer");
    expect((await post(url, { Authorization: "Bearer not-a-key" })).status).toBe(401);
    expect((await post(url, { Authorization: "Bearer ts_x", Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(url, { Authorization: "Bearer ts_x", Origin: "https://app.example" })).status).toBe(200);
    expect((await fetch(url)).status).toBe(405);
  });
});

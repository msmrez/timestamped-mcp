import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { TimestampedClient } from "../src/client.js";
import { createServer } from "../src/server.js";

const H = "a".repeat(64);
const TX = "b".repeat(64);
const BASE = "https://api.test/api/v1";

type Route = (req: { method: string; path: string; url: URL; body: any }) => { status?: number; body?: any; headers?: Record<string, string> } | undefined;

/** Fake API: routes answer in order; records every request. Nothing touches the network or spends coins. */
function fakeApi(route: Route, clock: { t: number; latencyMs: number }) {
  const calls: { method: string; path: string; query: Record<string, string>; body: any; auth: string | null }[] = [];
  const fetchImpl = (async (input: URL | string, init: RequestInit = {}) => {
    clock.t += clock.latencyMs;
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    let body: any = init.body;
    if (typeof body === "string") body = JSON.parse(body);
    else if (body instanceof FormData) body = Object.fromEntries(body.entries());
    const auth = (init.headers as Record<string, string>)?.Authorization ?? null;
    const method = init.method ?? "GET";
    calls.push({ method, path, query: Object.fromEntries(url.searchParams), body, auth });
    const r = route({ method, path, url, body }) ?? { status: 404, body: { detail: "no route" } };
    return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function connect(route: Route, { apiKey = "tsk_test" as string | null, latencyMs = 0 } = {}) {
  const clock = { t: 0, latencyMs };
  const api = fakeApi(route, clock);
  const tc = new TimestampedClient({
    baseUrl: BASE, apiKey: apiKey ?? undefined, fetch: api.fetchImpl,
    sleep: async (ms) => { clock.t += ms; }, now: () => clock.t,
  });
  const server = createServer(tc, { pollMs: 1000, maxWaitSeconds: 50 });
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

describe("server", () => {
  it("lists the five tools with descriptions and annotations", async () => {
    const { client } = await connect(() => undefined);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["check_url_changed", "get_proof", "stamp_hash", "stamp_url", "verify_stamp"]);
    for (const t of tools) expect(t.description!.length).toBeGreaterThan(100);
    expect(tools.find((t) => t.name === "verify_stamp")!.annotations?.readOnlyHint).toBe(true);
  });
});

describe("stamp_hash", () => {
  it("private by default: sync txid, returns proof_blob, sends the key", async () => {
    const { call, calls } = await connect(({ path }) =>
      path === "/timestamp/silent" ? { status: 202, body: { record_id: 7, status: "processing", txid: TX, proof_blob: "beef", derived_address: "1Addr" } } : undefined);
    const { data } = await call("stamp_hash", { sha256: H.toUpperCase() });
    expect(data).toMatchObject({ status: "broadcast", txid: TX, proof_blob: "beef", visibility: "private", sha256: H });
    expect(calls[0].body).toEqual({ file_hash: H });
    expect(calls[0].auth).toBe("Bearer tsk_test");
  });

  it("hashes a local file without uploading it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsmcp-"));
    const f = join(dir, "doc.txt");
    writeFileSync(f, "hello");
    const { call, calls } = await connect(() => ({ status: 202, body: { record_id: 1, status: "processing", txid: TX, proof_blob: "00" } }));
    const { data } = await call("stamp_hash", { file_path: f });
    const helloSha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    expect(data.sha256).toBe(helloSha);
    expect(JSON.stringify(calls[0].body)).not.toContain("hello");
  });

  it("public: posts JSON metadata to the verifiable endpoint", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: { record_id: 2, status: "processing", txid: TX } }));
    const { data } = await call("stamp_hash", { sha256: H, visibility: "public", public_metadata: { agent: "x" } });
    expect(calls[0].path).toBe("/timestamp/verifiable");
    expect(calls[0].body).toEqual({ file_hash: H, user_metadata: { agent: "x" } });
    expect(data.proof_blob).toBeUndefined();
  });

  it("202 without txid, then polls status until broadcast", async () => {
    let polls = 0;
    const { call } = await connect(({ path }) => {
      if (path === "/timestamp/silent") return { status: 202, body: { record_id: 9, status: "pending", proof_blob: "cafe" } };
      if (path === "/timestamp/status/9") return { body: { status: "processing", txid: ++polls >= 2 ? TX : null } };
    });
    const { data } = await call("stamp_hash", { sha256: H });
    expect(polls).toBe(2);
    expect(data).toMatchObject({ status: "broadcast", txid: TX, proof_blob: "cafe" });
  });

  it("timeout returns pending, keeps proof_blob, names the resume call", async () => {
    let polls = 0;
    const { call } = await connect(({ path }) => {
      if (path === "/timestamp/silent") return { status: 202, body: { record_id: 9, status: "pending", proof_blob: "cafe" } };
      polls++;
      return { body: { status: "pending", txid: null } };
    });
    const { data } = await call("stamp_hash", { sha256: H, wait_seconds: 15 });
    expect(polls).toBeGreaterThan(0);
    expect(data).toMatchObject({ status: "pending", proof_blob: "cafe", next_step: { tool: "get_proof", arguments: { record_id: 9 } } });
  });

  it("keeps proof_blob even when polling throws", async () => {
    const { call } = await connect(({ path }) => {
      if (path === "/timestamp/silent") return { status: 202, body: { record_id: 9, status: "pending", proof_blob: "cafe" } };
      throw new Error("network down");
    });
    const { data } = await call("stamp_hash", { sha256: H });
    expect(data).toMatchObject({ status: "pending", proof_blob: "cafe" });
    expect(data.error).toContain("network down");
  });

  it("reports a failed record", async () => {
    const { call } = await connect(({ path }) =>
      path === "/timestamp/silent" ? { status: 202, body: { record_id: 9, status: "pending", proof_blob: "cafe" } }
        : { body: { status: "failed", txid: null, error_message: "no utxo" } });
    const { data } = await call("stamp_hash", { sha256: H });
    expect(data).toMatchObject({ status: "failed", error: "no utxo", proof_blob: "cafe" });
  });

  it("needs an API key and never calls the API without one", async () => {
    const { call, calls } = await connect(() => undefined, { apiKey: null });
    const r = await call("stamp_hash", { sha256: H });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("maps 401 and 429", async () => {
    let n = 0;
    const { call } = await connect(() => (n++ === 0 ? { status: 401, body: { detail: "bad" } } : { status: 429, body: { detail: "Daily transaction limit reached" }, headers: { "retry-after": "120" } }));
    expect((await call("stamp_hash", { sha256: H })).data.error).toMatch(/TIMESTAMPED_API_KEY/);
    const rl = await call("stamp_hash", { sha256: H });
    expect(rl.isError).toBe(true);
    expect(rl.data).toMatchObject({ status: "rate_limited", retry_after_seconds: 120 });
  });

  it("rejects bad input before calling the API", async () => {
    const { call, calls } = await connect(() => undefined);
    expect((await call("stamp_hash", {})).isError).toBe(true);
    expect((await call("stamp_hash", { sha256: H, file_path: "/x" })).isError).toBe(true);
    expect((await call("stamp_hash", { sha256: H, public_metadata: { a: 1 } })).isError).toBe(true);
    expect((await call("stamp_hash", { sha256: "zz" })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("stamp_url", () => {
  const rec = (status: string, extra = {}) => ({ id: "11111111-1111-4111-8111-111111111111", url: "https://ex.com/", status, privacy_mode: "private", ...extra });

  it("polls the record to completion and links the screenshot", async () => {
    let n = 0;
    const { call, calls } = await connect(({ method }) =>
      method === "POST" ? { status: 202, body: rec("pending") } : { body: ++n < 3 ? rec("processing") : rec("completed", { txid: TX, combined_hash: H }) });
    const { data } = await call("stamp_url", { url: "https://ex.com/" });
    expect(calls[0].body).toEqual({ url: "https://ex.com/", privacy_mode: "private" });
    expect(data).toMatchObject({ status: "completed", txid: TX, combined_hash: H });
    expect(data.screenshot_url).toBe(`${BASE}/url-timestamps/${rec("x").id}/screenshot`);
  });

  it("surfaces the server's failure message (e.g. SSRF guard)", async () => {
    const { call } = await connect(({ method }) =>
      method === "POST" ? { status: 202, body: rec("pending") } : { body: rec("failed", { error_message: "URL points to a non-public network address" }) });
    const { data } = await call("stamp_url", { url: "https://ex.com/" });
    expect(data).toMatchObject({ status: "failed", error: expect.stringContaining("non-public") });
  });

  it("pending names the resume call", async () => {
    const { call } = await connect(({ method }) => (method === "POST" ? { status: 202, body: rec("pending") } : { body: rec("processing") }));
    const { data } = await call("stamp_url", { url: "https://ex.com/", wait_seconds: 15 });
    expect(data).toMatchObject({ status: "pending", next_step: { tool: "get_proof", arguments: { url_record_id: rec("x").id } } });
  });

  it("rejects non-http URLs", async () => {
    const { call, calls } = await connect(() => undefined);
    expect((await call("stamp_url", { url: "file:///etc/passwd" })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("check_url_changed", () => {
  it("starts a refetch job as form data and returns the comparison", async () => {
    let n = 0;
    const { call, calls } = await connect(({ method }) =>
      method === "POST" ? { status: 202, body: { job_id: "j1", status: "pending" } }
        : { body: ++n < 2 ? { job_id: "j1", status: "processing" } : { job_id: "j1", status: "completed", result: { content_changed: false, txid: TX } } });
    const { data } = await call("check_url_changed", { txid: TX });
    expect(calls[0].body).toEqual({ mode: "check_changes", txid: TX });
    expect(data).toMatchObject({ status: "completed", content_changed: false, txid: TX });
  });

  it("resumes by job_id and treats failed as possibly retried", async () => {
    const { call } = await connect(() => ({ body: { job_id: "j1", status: "failed", error_message: "timeout" } }));
    const { data } = await call("check_url_changed", { job_id: "j1" });
    expect(data).toMatchObject({ status: "failed", next_step: { tool: "check_url_changed", arguments: { job_id: "j1" } } });
  });

  it("surfaces per-IP rate limiting with retry time", async () => {
    const { call } = await connect(() => ({ status: 429, body: { detail: "Too many requests" }, headers: { "retry-after": "300" } }));
    const { data } = await call("check_url_changed", { txid: TX });
    expect(data).toMatchObject({ status: "rate_limited", retry_after_seconds: 300 });
  });
});

describe("verify_stamp", () => {
  it("verified true, works without a key, passes proof_blob", async () => {
    const { call, calls } = await connect(() => ({ body: { status: "confirmed", block_height: 900000, timestamp_mode: "silent" } }), { apiKey: null });
    const { data } = await call("verify_stamp", { txid: TX, sha256: H, proof_blob: "beef" });
    expect(calls[0].query).toEqual({ file_hash: H, txid: TX, proof_blob: "beef" });
    expect(calls[0].auth).toBeNull();
    expect(data).toMatchObject({ verified: true, block_height: 900000 });
  });

  it.each([404, 409, 400])("HTTP %i is verified=false with a reason, not a tool error", async (status) => {
    const { call } = await connect(() => ({ status, body: { detail: "Hash Mismatch" } }));
    const r = await call("verify_stamp", { txid: TX, sha256: H });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ verified: false, reason: "Hash Mismatch" });
  });
});

describe("get_proof", () => {
  it("by txid returns raw tx and merkle proof", async () => {
    const { call } = await connect(() => ({ body: { txid: TX, raw_transaction_hex: "0100", merkle_proof: { index: 1 } } }));
    const { data } = await call("get_proof", { txid: TX });
    expect(data).toMatchObject({ status: "mined", raw_transaction_hex: "0100", merkle_proof: { index: 1 } });
  });

  it("by record_id resolves the txid, or says pending", async () => {
    const a = await connect(({ path }) => (path === "/timestamp/status/5" ? { body: { status: "processing", txid: TX } } : { body: { txid: TX, raw_transaction_hex: "01" } }));
    expect((await a.call("get_proof", { record_id: 5 })).data).toMatchObject({ status: "broadcast", txid: TX, record_id: 5 });
    const b = await connect(() => ({ body: { status: "pending", txid: null } }));
    expect((await b.call("get_proof", { record_id: 5 })).data).toMatchObject({ status: "pending", next_step: { tool: "get_proof", arguments: { record_id: 5 } } });
  });

  it("by url_record_id returns the proof package", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const { call } = await connect(({ path }) =>
      path.endsWith("/proof") ? { body: { proof_version: "1", hashes: {} } } : { body: { id, url: "https://ex.com/", status: "completed", txid: TX, privacy_mode: "public" } });
    const { data } = await call("get_proof", { url_record_id: id });
    expect(data).toMatchObject({ status: "completed", proof_package: { proof_version: "1" } });
  });

  it("requires exactly one identifier", async () => {
    const { call } = await connect(() => undefined);
    expect((await call("get_proof", {})).isError).toBe(true);
    expect((await call("get_proof", { txid: TX, record_id: 1 })).isError).toBe(true);
  });
});

describe("time budget", () => {
  it.each(["stamp_hash", "stamp_url", "check_url_changed"])("%s ends within wait_seconds even with slow requests", async (tool) => {
    const { call, clock } = await connect(({ method }) => {
      if (method === "POST") return { status: 202, body: { record_id: 1, id: "11111111-1111-4111-8111-111111111111", job_id: "j", status: "pending", proof_blob: "ab" } };
      return { body: { status: "processing", txid: null, id: "11111111-1111-4111-8111-111111111111" } };
    }, { latencyMs: 8000 });
    const args = tool === "stamp_hash" ? { sha256: H } : tool === "stamp_url" ? { url: "https://ex.com/" } : { txid: TX };
    const { data } = await call(tool, args);
    expect(data.status).toBe("pending");
    expect(clock.t).toBeLessThanOrEqual(45_000);
  });

  it("a create request that throws warns against blind retries", async () => {
    const { call } = await connect(() => { throw new Error("socket hang up"); });
    const r = await call("stamp_url", { url: "https://ex.com/" });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatch(/may have been created/);
  });

  it("stamp_url keeps the record id when polling throws", async () => {
    let n = 0;
    const { call } = await connect(() => {
      if (n++ === 0) return { status: 202, body: { id: "11111111-1111-4111-8111-111111111111", status: "pending", url: "https://ex.com/" } };
      throw new Error("network down");
    });
    const { data } = await call("stamp_url", { url: "https://ex.com/" });
    expect(data).toMatchObject({ status: "pending", record_id: "11111111-1111-4111-8111-111111111111", poll_error: expect.stringContaining("network down") });
  });

  it("stamp_url no longer offers anonymous", async () => {
    const { call, calls } = await connect(() => undefined);
    expect((await call("stamp_url", { url: "https://ex.com/", privacy: "anonymous" })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

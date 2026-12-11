import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { H, TX, connect } from "./helpers.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/receipts.json", import.meta.url), "utf8"));
const BATCH = "22222222-2222-4222-8222-222222222222";
const REC = ["33333333-3333-4333-8333-333333333331", "33333333-3333-4333-8333-333333333332"];
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const clone = (x: unknown) => JSON.parse(JSON.stringify(x));

/** A batch view as GET/POST /timestamp/batch return it, with each record at the given state. */
function batchView(states: string[], txid: string | null = null) {
  const records = states.map((state, i) => {
    const receipt = clone(fx.merkle_batch_of_5[i]);
    receipt.anchor.txid = state === "pending" || state === "failed" ? null : txid;
    return { record_id: REC[i], state, receipt };
  });
  const order = ["failed", "pending", "anchored", "confirmed"];
  return { batch_id: BATCH, method: "merkle", size: states.length, root: fx.merkle_batch_of_5[0].anchor.merkle.root,
    state: order.find((s) => states.includes(s)), created_at: "2026-12-01T00:00:00", records };
}

describe("record_steps", () => {
  it("asks for the observed source address only when told to, and says the statement is not checked here", async () => {
    const view = batchView(["pending"]);
    view.records[0].receipt.observed = { source_address: "2001:db8::7", key_id: "0123456789abcdef", signature: "00" };
    const { call, calls } = await connect(() => ({ status: 202, body: view }));
    await call("record_steps", { steps: [{ sha256: H }] });
    await call("record_steps", { steps: [{ sha256: H }], observe_source: false });
    const asked = await call("record_steps", { steps: [{ sha256: H }], observe_source: true });
    expect(calls.map((c) => "observe_source" in (c.body as object))).toEqual([false, false, true]);
    expect((calls[2].body as { observe_source: unknown }).observe_source).toBe(true);
    expect(JSON.stringify(asked.data)).toContain("2001:db8::7"); // the receipt is handed over as the service sent it
    const checked = await call("verify_receipt", { receipt: view.records[0].receipt });
    expect(JSON.stringify(checked.data)).toContain("the observed source address in observed (section 10.15)");
  });

  it("hashes content locally, sends metadata and stream fields, and returns receipts with next_step", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: batchView(["pending", "pending"]) }));
    const { isError, data } = await call("record_steps", {
      steps: [
        { content: '{"tool":"search","result":"secret page text"}', metadata: { agent_id: "a1", action: "read" }, stream_id: "agent-7", sequence: 1 },
        { sha256: H.toUpperCase() },
      ],
    });
    expect(isError).toBe(false);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/timestamp/batch", auth: "Bearer tsk_test" });
    expect(calls[0].body).toEqual({
      method: "merkle",
      items: [
        { file_hash: sha('{"tool":"search","result":"secret page text"}'), metadata: { agent_id: "a1", action: "read" }, stream_id: "agent-7", sequence: 1 },
        { file_hash: H },
      ],
    });
    expect(JSON.stringify(calls[0].body)).not.toContain("secret page text");
    expect(data).toMatchObject({
      status: "pending", batch_id: BATCH, state: "pending",
      next_step: { tool: "get_receipt", arguments: { batch_id: BATCH } },
    });
    expect(data.records).toHaveLength(2);
    expect(data.records[0]).toMatchObject({ record_id: REC[0], state: "pending", txid: null, receipt: { format: "timestamped.io/receipt" } });
  });

  it("generates an Idempotency-Key, sends it as a header and returns it", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: batchView(["pending"]) }));
    const { data } = await call("record_steps", { steps: [{ sha256: H }], method: "single" });
    const key = calls[0].headers["Idempotency-Key"];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.idempotency_key).toBe(key);
    expect(calls[0].body.method).toBe("single");
  });

  it("passes a caller's Idempotency-Key through unchanged, so a retry reuses it", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: batchView(["pending"]) }));
    await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "run-42/step-7" });
    await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "run-42/step-7" });
    expect(calls.map((c) => c.headers["Idempotency-Key"])).toEqual(["run-42/step-7", "run-42/step-7"]);
  });

  it("a request that throws returns the key and says to retry with it", async () => {
    const { call } = await connect(() => { throw new Error("socket hang up"); });
    const r = await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "k1" });
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({ idempotency_key: "k1" });
    expect(r.data.error).toMatch(/same idempotency_key/);
  });

  it("keeps the key on 409, 429 and 5xx, and explains a 404", async () => {
    const answers = [
      { status: 409, body: { detail: "this Idempotency-Key was used for a different request" } },
      { status: 429, body: { detail: "daily transaction limit" }, headers: { "retry-after": "60" } },
      { status: 503, body: { detail: "could not queue 1 of 1 anchors" } },
      { status: 404, body: { detail: "Not Found" } },
    ];
    let n = 0;
    const { call } = await connect(() => answers[n++]);
    const conflict = await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "k" });
    expect(conflict.data).toMatchObject({ idempotency_key: "k", error: expect.stringContaining("different request") });
    const limited = await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "k" });
    expect(limited.data).toMatchObject({ idempotency_key: "k", status: "rate_limited", retry_after_seconds: 60 });
    const down = await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "k" });
    expect(down.data).toMatchObject({ idempotency_key: "k", error: expect.stringContaining("503") });
    const off = await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "k" });
    expect(off.data.error).toMatch(/not available/);
  });

  it("an unexpected 2xx body is an error, not a failed recording", async () => {
    const { call } = await connect(() => ({ status: 202, body: { batch_id: BATCH, records: [] } }));
    const r = await call("record_steps", { steps: [{ sha256: H }], idempotency_key: "k" });
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({ idempotency_key: "k", error: expect.stringContaining("Unexpected response") });
  });

  it("rejects bad input before calling the API", async () => {
    const { call, calls } = await connect(() => undefined);
    for (const args of [
      { steps: [] },
      { steps: [{}] },
      { steps: [{ sha256: H, content: "x" }] },
      { steps: [{ sha256: H, sequence: 2 }] },
      { steps: [{ sha256: H, stream_id: "has space" }] },
      { steps: [{ sha256: H }], idempotency_key: "has space" },
      { steps: [{ sha256: H }], idempotency_key: "x".repeat(101) },
    ]) expect((await call("record_steps", args)).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("needs an API key", async () => {
    const { call, calls } = await connect(() => undefined, { apiKey: null });
    expect((await call("record_steps", { steps: [{ sha256: H }] })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("get_receipt", () => {
  it("polls a batch until every record has a txid", async () => {
    let n = 0;
    const { call, calls } = await connect(() => ({ body: ++n < 3 ? batchView(["pending", "pending"]) : batchView(["anchored", "anchored"], TX) }));
    const { data } = await call("get_receipt", { batch_id: BATCH });
    expect(calls.every((c) => c.path === `/timestamp/batch/${BATCH}` && c.method === "GET")).toBe(true);
    expect(n).toBe(3);
    expect(data).toMatchObject({ status: "broadcast", batch_id: BATCH, state: "anchored" });
    expect(data.records.map((r: any) => r.txid)).toEqual([TX, TX]);
    expect(data.records[0].receipt.anchor.txid).toBe(TX);
    expect(data.next_step).toBeUndefined();
  });

  it("one record by record_id; confirmed once mined", async () => {
    const receipt = clone(fx.single_plain);
    const { call, calls } = await connect(() => ({ body: { record_id: REC[0], batch_id: BATCH, state: "confirmed", receipt } }));
    const { data } = await call("get_receipt", { record_id: REC[0] });
    expect(calls[0].path).toBe(`/records/${REC[0]}`);
    expect(data).toMatchObject({ status: "confirmed", record_id: REC[0], txid: receipt.anchor.txid, receipt: { digest: receipt.digest } });
  });

  it("timeout returns pending with the exact resume call", async () => {
    const { call } = await connect(() => ({ body: batchView(["pending"]) }));
    const { data } = await call("get_receipt", { batch_id: BATCH, wait_seconds: 15 });
    expect(data).toMatchObject({ status: "pending", next_step: { tool: "get_receipt", arguments: { batch_id: BATCH } } });
  });

  it("decides per record: a failed record does not hide a pending one", async () => {
    const { call } = await connect(() => ({ body: batchView(["failed", "pending"]) }));
    const { data } = await call("get_receipt", { batch_id: BATCH, wait_seconds: 0 });
    expect(data.state).toBe("failed"); // the API's overall state
    expect(data).toMatchObject({ status: "pending", next_step: { tool: "get_receipt", arguments: { batch_id: BATCH } } });
    expect(data.failed_note).toMatch(/reanchor_batch/);
  });

  it("partly failed once nothing is pending", async () => {
    const { call } = await connect(() => ({ body: batchView(["failed", "anchored"], TX) }));
    const { data } = await call("get_receipt", { batch_id: BATCH });
    expect(data.status).toBe("partly_failed");
    expect(data.next_step).toBeUndefined();
  });

  it("a network error on the first request is pending, not lost", async () => {
    const { call } = await connect(() => { throw new Error("network down"); });
    const { data } = await call("get_receipt", { record_id: REC[1] });
    expect(data).toMatchObject({ status: "pending", poll_error: "network down", next_step: { tool: "get_receipt", arguments: { record_id: REC[1] } } });
  });

  it("an unexpected body is an error", async () => {
    const { call } = await connect(() => ({ body: { batch_id: BATCH, records: [] } }));
    expect((await call("get_receipt", { batch_id: BATCH })).data.error).toMatch(/Unexpected response/);
  });

  it("not found, and exactly one id", async () => {
    const { call } = await connect(() => ({ status: 404, body: { detail: "batch not found" } }));
    expect((await call("get_receipt", { batch_id: BATCH })).data).toMatchObject({ status: "not_found", reason: "batch not found" });
    expect((await call("get_receipt", {})).isError).toBe(true);
    expect((await call("get_receipt", { batch_id: BATCH, record_id: REC[0] })).isError).toBe(true);
    expect((await call("get_receipt", { batch_id: "../../admin" })).isError).toBe(true);
  });

  it("ends within wait_seconds even with slow requests", async () => {
    const { call, clock } = await connect(() => ({ body: batchView(["pending"]) }), { latencyMs: 8000 });
    const { data } = await call("get_receipt", { batch_id: BATCH, wait_seconds: 45 });
    expect(data.status).toBe("pending");
    expect(clock.t).toBeLessThanOrEqual(45_000);
  });
});

describe("verify_receipt", () => {
  it("checks a valid Merkle receipt locally without calling any server, and says what it did not check", async () => {
    const { call, calls } = await connect(() => undefined, { apiKey: null });
    const rc = fx.merkle_batch_of_5[2];
    const { isError, data } = await call("verify_receipt", { receipt: rc });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(0);
    expect(data).toMatchObject({ locally_consistent: true, anchored_hash: rc.anchor.merkle.root, method: "merkle", txid: rc.anchor.txid });
    expect(data.checks.map((c: any) => c.ok)).toEqual([true, true, true]);
    expect(data.verified).toBeUndefined();
    expect(data.not_checked.join("\n")).toMatch(/carries .* as a Public-mode stamp tagged \{"t":"batch","v":"1.0","n":5\}/);
    expect(data.not_checked.join("\n")).toMatch(/pins the batch size/);
    expect(data.not_checked.join("\n")).toMatch(/in a block/);
    expect(data.not_checked.join("\n")).toMatch(/no service signature/);
    expect(data.full_check.command).toMatch(/^python3 timestamped_verify\.py receipt --receipt/);
  });

  it("a swapped txid still passes locally, and the txid is reported as unchecked", async () => {
    const { call } = await connect(() => undefined);
    const rc = clone(fx.single_plain);
    rc.anchor.txid = "d".repeat(64);
    const { data } = await call("verify_receipt", { receipt: rc });
    expect(data.locally_consistent).toBe(true);
    expect(data.not_checked[0]).toContain(`that transaction ${"d".repeat(64)} exists`);
  });

  it("accepts the receipt as JSON text and compares content by its exact UTF-8 bytes", async () => {
    const { call } = await connect(() => undefined);
    const rc = fx.single_metadata_tricky; // file_hash = sha256("hello")
    const good = await call("verify_receipt", { receipt: JSON.stringify(rc), content: "hello" });
    expect(good.data.locally_consistent).toBe(true);
    expect(good.data.checks[0]).toEqual({ check: "the document matches the receipt's file hash", ok: true });
    expect(good.data.not_checked.join("\n")).toMatch(/links to other records of the stream/);
    const bad = await call("verify_receipt", { receipt: rc, content: "hello " });
    expect(bad.data.locally_consistent).toBe(false);
    expect(bad.data.checks[0]).toEqual({ check: "the document matches the receipt's file hash", ok: false });
    expect((await call("verify_receipt", { receipt: rc, sha256: sha("hello").toUpperCase() })).data.locally_consistent).toBe(true);
  });

  it("hashes a local file in stdio mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsmcp-"));
    const f = join(dir, "doc.txt");
    writeFileSync(f, "hello");
    const { call } = await connect(() => undefined);
    expect((await call("verify_receipt", { receipt: fx.single_metadata_tricky, file_path: f })).data.locally_consistent).toBe(true);
  });

  it.each([
    ["metadata", (r: any) => { r.metadata.json = r.metadata.json.replace("accept_quote", "reject_quote"); }],
    ["Merkle path", (r: any) => { r.anchor.merkle.path[1] = "00".repeat(32); }],
    ["file hash", (r: any) => { r.record.file_hash = "bb".repeat(32); }],
  ])("tampered %s is not locally consistent", async (_, tamper) => {
    const { call } = await connect(() => undefined);
    const rc = clone(fx.merkle_batch_of_5[2]);
    tamper(rc);
    const { isError, data } = await call("verify_receipt", { receipt: rc });
    expect(isError).toBe(false);
    expect(data.locally_consistent).toBe(false);
  });

  it("a commitment without metadata is listed as unchecked", async () => {
    const { call } = await connect(() => undefined);
    const { data } = await call("verify_receipt", { receipt: fx.single_stream_commitment_only });
    expect(data.locally_consistent).toBe(true);
    expect(data.not_checked.join("\n")).toMatch(/not the metadata itself/);
  });

  it("not a receipt, bad JSON, or two comparisons", async () => {
    const { call } = await connect(() => undefined);
    expect((await call("verify_receipt", { receipt: { format: "other" } })).data).toMatchObject({ locally_consistent: false, reason: expect.stringContaining("receipt 1.0") });
    expect((await call("verify_receipt", { receipt: "{not json" })).isError).toBe(true);
    expect((await call("verify_receipt", { receipt: fx.single_plain, content: "a", sha256: H })).isError).toBe(true);
  });
});

describe("reanchor_batch", () => {
  it("posts to the batch's reanchor path and returns the records pending with the resume call", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: batchView(["pending", "anchored"], TX) }));
    const { isError, data } = await call("reanchor_batch", { batch_id: BATCH });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", path: `/timestamp/batch/${BATCH}/reanchor`, auth: "Bearer tsk_test" });
    expect(data).toMatchObject({ status: "pending", batch_id: BATCH, next_step: { tool: "get_receipt", arguments: { batch_id: BATCH } } });
    expect(data.records).toHaveLength(2);
  });

  it("nothing failed (409) is an answer, not an error: a retry after a lost reply lands here", async () => {
    const { call } = await connect(() => ({ status: 409, body: { detail: "no record of this batch has a failed anchor" } }));
    const { isError, data } = await call("reanchor_batch", { batch_id: BATCH });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ status: "nothing_failed", next_step: { tool: "get_receipt", arguments: { batch_id: BATCH } } });
  });

  it("not covered (429 without Retry-After) points to the credit tools", async () => {
    const { call } = await connect(() => ({ status: 429, body: { detail: "monthly agent-record allowance (100) does not leave room" } }));
    const { isError, data } = await call("reanchor_batch", { batch_id: BATCH });
    expect(isError).toBe(true);
    expect(data).toMatchObject({ status: "limit_reached", batch_id: BATCH });
    expect(data.hint).toMatch(/buy_credits/);
  });

  it("a request that throws says to look with get_receipt before asking again", async () => {
    const { call } = await connect(() => { throw new Error("socket hang up"); });
    const { isError, data } = await call("reanchor_batch", { batch_id: BATCH });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/get_receipt first/);
    expect(data.next_step).toEqual({ tool: "get_receipt", arguments: { batch_id: BATCH } });
  });

  it("needs an API key and makes no request without one", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: {} }), { apiKey: null });
    expect((await call("reanchor_batch", { batch_id: BATCH })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("record_run", () => {
  const vectors = JSON.parse(readFileSync(new URL("./fixtures/run_receipt_vectors.json", import.meta.url), "utf8"));
  const args = {
    stream_id: "agent-7-runs", run_id: "r1", agent_id: "agent-7", model: "provider/model", input: "the question", output: "the answer — ✓",
    steps: [{ tool: "search", args: '{"q":"x"}', result: "secret page text", at: "2026-12-11T14:02:31Z" }, { tool: "noop" }],
    started: "2026-12-11T14:02:10Z", ended: "2026-12-11T14:03:55Z", cost: { amount: "0.42", unit: "USD" },
  };

  it("writes documents exactly as the shared vectors of the helpers say", async () => {
    const { canonDocument } = await import("../src/record-tools.js");
    for (const v of vectors.documents) expect(canonDocument(v.document)).toBe(v.canon);
  });

  it("records only the run document's hash, in the stream, and returns the documents it hashed", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: batchView(["pending"]) }));
    const { isError, data } = await call("record_run", args);
    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ method: "merkle", items: [{ file_hash: sha(data.run_document), stream_id: "agent-7-runs",
      metadata: { action_type: "run", run_id: "r1", agent_id: "agent-7" } }] });
    expect(JSON.stringify(calls[0].body)).not.toContain("secret");
    const run = JSON.parse(data.run_document);
    expect(run).toMatchObject({ format: "timestamped.io/run", version: "1.0", run_id: "r1", steps_recorded: false, outcome: "completed",
      input_sha256: sha("the question"), output_sha256: sha("the answer — ✓"), cost: { amount: "0.42", unit: "USD" } });
    expect(run.steps).toEqual(data.step_documents.map((d: string) => sha(d)));
    expect(JSON.parse(data.step_documents[0])).toEqual({ format: "timestamped.io/run-step", version: "1.0", run_id: "r1", n: 1, tool: "search",
      args_sha256: sha('{"q":"x"}'), result_sha256: sha("secret page text"), at: "2026-12-11T14:02:31Z" });
    expect(JSON.parse(data.step_documents[1])).toMatchObject({ n: 2, args_sha256: sha("null"), at: "2026-12-11T14:03:55Z" });
    expect(data.sha256).toBe(sha(data.run_document));
    expect(data.next_step).toEqual({ tool: "get_receipt", arguments: { batch_id: BATCH } });
  });

  it("sends the same run again as the same request, so a retry records nothing new", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: batchView(["pending"]) }));
    await call("record_run", args);
    await call("record_run", args);
    await call("record_run", { ...args, stream_id: "another-log" });
    expect(calls[1].body).toEqual(calls[0].body);
    expect(calls[1].headers["Idempotency-Key"]).toBe(calls[0].headers["Idempotency-Key"]);
    expect(calls[2].headers["Idempotency-Key"]).not.toBe(calls[0].headers["Idempotency-Key"]);
  });

  it("hands back the documents and what to retry with when the request fails", async () => {
    const { call } = await connect(() => ({ status: 500, body: { detail: "boom" } }));
    const { isError, data } = await call("record_run", { stream_id: "s", steps: [{ tool: "t" }] });
    expect(isError).toBe(true);
    expect(data.retry_with).toMatchObject({ run_id: expect.any(String), started: expect.any(String), ended: expect.any(String) });
    expect(JSON.parse(data.run_document).run_id).toBe(data.retry_with.run_id);
    expect(data.step_documents).toHaveLength(1);
  });

  it("saves the documents before the request, never into an existing folder, and not when hosted", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "run-")), "r1");
    const down = await connect(() => ({ status: 500, body: { detail: "boom" } }));
    const failed = await down.call("record_run", { ...args, save_dir: dir });
    expect(failed.isError).toBe(true);
    expect(readFileSync(join(dir, "run.json"), "utf8")).toBe(failed.data.run_document);
    expect(readFileSync(join(dir, "step-0002.json"), "utf8")).toBe(failed.data.step_documents[1]);
    // a retry of the same run takes the folder it made; another run never does
    const again = await connect(() => ({ status: 202, body: batchView(["pending"]) }));
    expect((await again.call("record_run", { ...args, save_dir: dir })).isError).toBe(false);
    expect(again.calls[0].body).toEqual(down.calls[0].body);
    expect((await again.call("record_run", { ...args, output: "another answer", save_dir: dir })).isError).toBe(true);
    expect(again.calls).toHaveLength(1);
    expect(readFileSync(join(dir, "run.json"), "utf8")).toBe(failed.data.run_document);
    const hosted = await connect(() => ({ status: 202, body: batchView(["pending"]) }), { remote: true });
    expect((await hosted.call("record_run", { ...args, save_dir: dir + "x" })).isError).toBe(true);
    expect(hosted.calls).toHaveLength(0);
  });

  it("explains a run id that was already used, and names its own arguments in the retry advice", async () => {
    const used = await connect(() => ({ status: 409, body: { detail: "this Idempotency-Key was used for a different request" } }));
    const conflict = await used.call("record_run", { stream_id: "s", run_id: "r1" });
    expect(conflict.data.error).toContain("this run_id was already recorded in this stream");
    const down = await connect(() => { throw new Error("offline"); });
    const lost = await down.call("record_run", { stream_id: "s" });
    expect(lost.data.error).toContain("retry_with");
    expect(lost.data.error).not.toContain("idempotency_key");
  });

  it("refuses a run id that is not a plain name, and needs a key", async () => {
    const { call, calls } = await connect(() => ({ status: 202, body: batchView(["pending"]) }));
    expect((await call("record_run", { stream_id: "s", run_id: "../x" })).isError).toBe(true);
    expect(calls).toHaveLength(0);
    const noKey = await connect(() => ({ status: 202, body: batchView(["pending"]) }), { apiKey: null });
    expect((await noKey.call("record_run", { stream_id: "s" })).isError).toBe(true);
  });
});

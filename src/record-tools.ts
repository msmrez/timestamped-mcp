import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type ApiResponse, type TimestampedClient, detailOf } from "./client.js";
import { checkReceipt } from "./receipt.js";
import {
  CREATE_TIMEOUT_MS, GET_TIMEOUT_MS, NO_FILES, type ToolOptions, apiProblem, fail, ok, poll, sha256File, sha256Hex, waitSchema,
} from "./tools.js";

const VERIFIER = "https://timestamped.io/verifier/timestamped_verify.py";
const FORMAT = "https://timestamped.io/verifier/proof-format.md";
const sha256Text = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** A run or step document as written before hashing (proof-format 10.17): sorted keys, no spaces. Its UTF-8 bytes are what is recorded. */
export function canonDocument(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonDocument).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonDocument(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const utcNow = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** One record of a batch or GET /records/{id}, as the tools return it. */
function recordView(r: any) {
  return { record_id: r?.record_id, state: r?.state, txid: r?.receipt?.anchor?.txid ?? null, receipt: r?.receipt };
}

/** A record is settled once its anchor is broadcast (txid) or has finally failed. */
const settled = (r: any) => Boolean(r?.receipt?.anchor?.txid) || r?.state === "failed";

/** Status of a set of records, decided per record: the batch's own `state` says "failed" while others may still be pending. */
function summarize(records: ReturnType<typeof recordView>[], resume: Record<string, unknown>): Record<string, unknown> {
  const pending = records.filter((r) => !r.txid && r.state !== "failed").length;
  const failed = records.filter((r) => r.state === "failed").length;
  const status = pending ? "pending" : failed === records.length ? "failed" : failed ? "partly_failed"
    : records.every((r) => r.state === "confirmed") ? "confirmed" : "broadcast";
  const out: Record<string, unknown> = { status };
  if (pending) out.next_step = { tool: "get_receipt", arguments: resume };
  if (failed) out.failed_note = "Failed records are not anchored and what paid for them is given back. Once nothing is pending, reanchor_batch broadcasts the failed anchors of the batch again (it is paid for again, like a new batch); the records and their place in a stream stay the same.";
  return out;
}

export function registerRecordTools(server: McpServer, client: TimestampedClient, opts: ToolOptions = {}): void {
  const pollMs = opts.pollMs ?? 2000;
  const maxWait = opts.maxWaitSeconds ?? 45;
  const needKey = () => (client.hasKey ? null : fail("TIMESTAMPED_API_KEY is not set. Recording needs an API key; verify_receipt does not."));

  /** POST /timestamp/batch for record_steps and record_run: the batch, or the tool result that says what went wrong. */
  async function submit(tool: string, items: Record<string, unknown>[], method: string, key: string, observe = false, extra: Record<string, unknown> = {},
    words = { retry: "with the same idempotency_key and the same steps", rejected: "Steps rejected", conflict: "" }): Promise<{ batch: any } | { problem: ReturnType<typeof fail> }> {
    const withKey = { idempotency_key: key, ...extra };
    let res: ApiResponse;
    try {
      res = await client.request("POST", "/timestamp/batch", {
        // sent only when asked: a request without it is the same request it always was (also for a retry's fingerprint)
        json: observe ? { items, method, observe_source: true } : { items, method },
        headers: { "Idempotency-Key": key }, timeoutMs: CREATE_TIMEOUT_MS,
      });
    } catch (e) {
      return { problem: fail(`Request failed (${(e as Error).message}). The steps may have been recorded anyway: call ${tool} again ` +
        `${words.retry}; the server then returns the existing batch instead of recording twice.`, withKey) };
    }
    if (res.status === 404) {
      return { problem: fail("Agent records are not available on this Timestamped server (POST /timestamp/batch returned 404; the feature may be switched off).", withKey) };
    }
    const problem = apiProblem(res, res.status === 429
      ? { ...withKey, hint: "If the allowance and the credits are used up: get_credits shows the balance, buy_credits starts a purchase." }
      : withKey);
    if (problem) return { problem };
    if (res.status === 409) return { problem: fail(`Conflict: ${detailOf(res)}${/Idempotency-Key/i.test(detailOf(res)) ? words.conflict : ""}`, withKey) };
    if (res.status >= 400) return { problem: fail(`${words.rejected}: ${detailOf(res)}`, withKey) };

    const b = res.body;
    if (!b?.batch_id || !Array.isArray(b.records) || !b.records.length) return { problem: fail(`Unexpected response ${res.status}: ${JSON.stringify(b)}`, withKey) };
    return { batch: b };
  }

  // ---------------------------------------------------------------- record_steps
  server.registerTool(
    "record_steps",
    {
      title: "Record agent steps with verifiable receipts",
      description:
        "Keep an independent, tamper-evident record of what you saw, did or agreed to: a tool result you relied on, a decision, an action you took, terms you accepted. " +
        "Call it once per step, or once per batch of steps. Each step becomes an agent record anchored on BSV (merkle: one transaction for the whole batch, the default; single: one transaction per step), " +
        "and you get one receipt per step. Keep every receipt with your logs: it proves later, offline, that this exact data existed by the block time. " +
        "Each step is a SHA-256, or text/JSON content given as a string; content is hashed locally from its exact UTF-8 bytes and never sent to the API (keep the same string to verify later). " +
        "metadata (who/what/why, e.g. {agent_id, action, counterparty}) IS sent to the API and stored encrypted; only a salted commitment to it is anchored. " +
        "stream_id chains records into an ordered log (each links to the previous). Returns immediately: anchoring happens in the background, so the receipts' txid is null at first; " +
        "call get_receipt (the returned next_step) to get them with txid. Send the same idempotency_key and the same steps to retry safely without recording or paying twice. Billing: merkle steps use the plan's monthly agent-receipt allowance, then prepaid credits (1 per 100 steps, rounded up per call); single steps use the daily transaction quota.",
      inputSchema: {
        steps: z.array(z.object({
          sha256: sha256Hex.optional().describe("SHA-256 of what is being recorded. Give this or content."),
          content: z.string().optional().describe("Text or JSON (as a string) to record; hashed locally with SHA-256, never sent. Give this or sha256."),
          metadata: z.record(z.unknown()).optional().describe("Private JSON object about this step. Sent to the API and stored encrypted; returned inside the receipt. Max 16 KB."),
          stream_id: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/, "1-64 characters of [A-Za-z0-9._:-]").optional()
            .describe("Append this step to an ordered stream (per account), e.g. one per agent session."),
          sequence: z.number().int().min(1).optional().describe("With stream_id: the sequence number you expect this step to get; the call fails (409) if the stream has moved on."),
        })).min(1).max(1000).describe("The steps to record, in order. single takes at most 20."),
        method: z.enum(["merkle", "single"]).default("merkle")
          .describe("merkle: one transaction anchors a Merkle root of all steps (cheaper). single: one transaction per step."),
        idempotency_key: z.string().regex(/^[\x21-\x7e]{1,100}$/, "1-100 printable ASCII characters, no spaces").optional()
          .describe("Reuse the key returned by an earlier call to retry it safely. Generated when omitted."),
        observe_source: z.boolean().optional()
          .describe("true: ask the service to state, under its own signature, the public IP address this request reached it from (receipt.observed, proof-format section 10.15). " +
            "It is the address of the machine this MCP server runs on as the service sees it; a proxy, gateway or VPN shows as itself. The service stores that address with the batch. " +
            "It is the service's own statement, not fixed by a block. The call is refused if the request does not reach the service from a public address. Leave out when not needed."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ steps, method, idempotency_key, observe_source }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      const items: Record<string, unknown>[] = [];
      for (const [i, s] of steps.entries()) {
        if ((s.sha256 === undefined) === (s.content === undefined)) return fail(`steps[${i}]: give exactly one of sha256 or content.`);
        if (s.sequence !== undefined && s.stream_id === undefined) return fail(`steps[${i}]: sequence needs stream_id.`);
        items.push({
          file_hash: s.sha256 !== undefined ? s.sha256.toLowerCase() : sha256Text(s.content!),
          metadata: s.metadata, stream_id: s.stream_id, sequence: s.sequence,
        });
      }
      const key = idempotency_key ?? randomUUID();
      const withKey = { idempotency_key: key };
      const sent = await submit("record_steps", items, method, key, observe_source === true);
      if ("problem" in sent) return sent.problem;
      const b = sent.batch;
      const records = b.records.map(recordView);
      return ok({
        ...summarize(records, { batch_id: b?.batch_id }),
        batch_id: b?.batch_id, method: b?.method, size: b?.size, state: b?.state, root: b?.root ?? null, ...withKey,
        records,
        note: "Keep every receipt with the data it records: it verifies offline (verify_receipt checks it locally; " +
          "timestamped_verify.py receipt checks it on-chain). receipt.record.file_hash is the SHA-256 that was recorded.",
      });
    },
  );

  // ---------------------------------------------------------------- record_run
  server.registerTool(
    "record_run",
    {
      title: "Record one agent run as a single receipt",
      description:
        "Record a whole piece of work (a run) as one agent record, at its end: what you were asked, which tools you called, what you answered. " +
        "The tool writes a run document and one step document per tool call in the fixed form of proof-format section 10.17, hashes them locally, and records only the run document's SHA-256 " +
        "(one record, in the stream you name). The input, the output, and each tool's arguments and result are hashed locally from their exact UTF-8 text and never sent; " +
        "run_id and agent_id ARE sent as private metadata. The documents are returned (and saved when save_dir is given): keep them byte for byte, " +
        "they are what the receipt is checked against (https://timestamped.io/verify/pack compares them with an evidence pack). " +
        "What the receipt shows: this run document existed, unchanged, by the block time, at this place in the stream. What it does not show: that the document is true; " +
        "the times and names in it are your own statements, and the steps are not recorded one by one (steps_recorded is false). To record each step when it happens, use the run_receipt helpers named in section 10.17. " +
        "Returns immediately with the receipt (txid null at first; get_receipt, the returned next_step, fetches it again). " +
        "Pass input, output, args and result as the exact text you will keep: a changed copy will not match its fingerprint later. " +
        "To retry after a failed request, call again with the run_id, started and ended that the failed call returned (retry_with) and the same other arguments, save_dir included: the same run is never recorded twice.",
      inputSchema: {
        stream_id: z.string().regex(NAME, "1-64 characters of [A-Za-z0-9._:-], starting with a letter or digit").describe("The ordered stream (per account) this agent's runs go into, e.g. one per agent."),
        run_id: z.string().regex(NAME, "1-64 characters of [A-Za-z0-9._:-], starting with a letter or digit").optional().describe("A name for this run, used once per stream. Generated when omitted."),
        agent_id: z.string().max(200).optional().describe("The agent that did the run: a name its operator chose."),
        model: z.string().max(200).optional().describe("The model used, as you know it, e.g. provider/model-name."),
        input: z.string().optional().describe("What the run was asked: hashed locally, never sent."),
        output: z.string().optional().describe("What the run answered: hashed locally, never sent."),
        steps: z.array(z.object({
          tool: z.string().min(1).max(200).describe("The tool's name."),
          args: z.string().optional().describe("The tool's arguments as text: hashed locally, never sent."),
          result: z.string().optional().describe("The tool's result as text: hashed locally, never sent."),
          at: z.string().max(40).optional().describe("When the call was made, e.g. 2026-12-11T14:02:31Z."),
        })).max(1000).default([]).describe("The tool calls of the run, in order."),
        started: z.string().max(40).optional().describe("When the run started (UTC, like 2026-12-11T14:02:10Z). Default: now."),
        ended: z.string().max(40).optional().describe("When the run ended. Default: now."),
        outcome: z.string().min(1).max(200).default("completed").describe("How the run ended, e.g. completed or failed."),
        cost: z.object({ amount: z.string().max(40), unit: z.string().max(20) }).optional().describe("What the run cost, as text, e.g. {amount: \"0.42\", unit: \"USD\"}."),
        save_dir: z.string().optional().describe("A folder to create on the machine this server runs on (give an absolute path; it must not exist yet, except when retrying the same run): run.json and step-0001.json … are written there."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ stream_id, run_id, agent_id, model, input, output, steps, started, ended, outcome, cost, save_dir }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      if (opts.remote && save_dir) return fail("This server is hosted and cannot write files: call again without save_dir and keep the returned documents yourself.");
      const runId = run_id ?? `${utcNow().replace(/[-:]/g, "")}-${randomBytes(4).toString("hex")}`;
      const end = ended ?? utcNow();
      const start = started ?? end;
      const stepDocuments = steps.map((s, i) => canonDocument({
        format: "timestamped.io/run-step", version: "1.0", run_id: runId, n: i + 1, tool: s.tool,
        // a tool called with nothing, or giving nothing back, is written as the JSON value null, as the helpers do
        args_sha256: sha256Text(s.args ?? "null"), result_sha256: sha256Text(s.result ?? "null"), at: s.at ?? end,
      }));
      const run: Record<string, unknown> = {
        format: "timestamped.io/run", version: "1.0", run_id: runId, started: start, ended: end,
        steps: stepDocuments.map(sha256Text), steps_recorded: false, outcome,
      };
      if (agent_id !== undefined) run.agent_id = agent_id;
      if (model !== undefined) run.model = model;
      if (input !== undefined) run.input_sha256 = sha256Text(input);
      if (output !== undefined) run.output_sha256 = sha256Text(output);
      if (cost !== undefined) run.cost = { amount: cost.amount, unit: cost.unit };
      const runDocument = canonDocument(run);
      const documents = { run_document: runDocument, step_documents: stepDocuments };

      let savedTo: string | null = null;
      if (save_dir) { // before the request: the documents must not be lost if it fails
        savedTo = resolve(save_dir);
        try {
          const files: [string, string][] = [["run.json", runDocument], ...stepDocuments.map((d, i): [string, string] => [`step-${String(i + 1).padStart(4, "0")}.json`, d])];
          // An existing folder is taken only when it holds this very run (a retry); nothing in it is ever changed.
          const retried = await mkdir(savedTo).then(() => false, async (e) => {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST" || await readFile(join(savedTo!, "run.json"), "utf8").catch(() => null) !== runDocument) throw e;
            return true;
          });
          for (const [name, text] of files) {
            await writeFile(join(savedTo, name), text, { flag: "wx" }).catch((e) => { if (!retried || (e as NodeJS.ErrnoException).code !== "EEXIST") throw e; });
          }
        } catch (e) {
          return fail(`Could not save the documents: ${(e as Error).message}. save_dir must be a folder that does not exist yet, unless it already holds this same run.`);
        }
      }
      const metadata: Record<string, unknown> = { action_type: "run", run_id: runId };
      if (agent_id !== undefined) metadata.agent_id = agent_id;
      const retry = { run_id: runId, started: start, ended: end };
      // the key names the stream and the run, so the same run sent again is never a second record
      const sent = await submit("record_run", [{ file_hash: sha256Text(runDocument), metadata, stream_id }], "merkle",
        sha256Text(`run-receipt/${stream_id}/${runId}/run.json`), false, { retry_with: retry, ...documents, ...(savedTo ? { saved_to: savedTo } : {}) }, {
          retry: "with run_id, started and ended from retry_with and the same other arguments",
          rejected: "Run rejected",
          conflict: ". record_run makes that key from stream_id and run_id: this run_id was already recorded in this stream with other content. " +
            "To retry the same run, send exactly retry_with and the same other arguments; for another run, use a new run_id.",
        });
      if ("problem" in sent) return sent.problem;
      const records = sent.batch.records.map(recordView);
      return ok({
        ...summarize(records, { batch_id: sent.batch.batch_id }),
        batch_id: sent.batch.batch_id, run_id: runId, sha256: sha256Text(runDocument), record: records[0], ...documents,
        ...(savedTo ? { saved_to: savedTo } : {}),
        note: "Keep run_document and step_documents exactly as returned (their UTF-8 bytes are what was hashed), with the input, output and tool results they name. " +
          "The receipt shows that the run document existed by the block time at this place in the stream; it does not show that the document is true.",
      });
    },
  );

  // ---------------------------------------------------------------- get_receipt
  server.registerTool(
    "get_receipt",
    {
      title: "Get agent-record receipts",
      description:
        "Fetch the receipts of a batch from record_steps (batch_id) or of one record (record_id), including the BSV txid once the anchor is broadcast. " +
        "Records are anchored in the background, so txid is null at first: this call waits for it, and if it is still not ready returns status 'pending' with the exact call to resume. " +
        "Use it after record_steps, or later to fetch a receipt again (receipts include the record's private metadata, so only the owning account can read them). " +
        "Status: pending, broadcast, confirmed (mined), failed or partly_failed.",
      inputSchema: {
        batch_id: z.string().uuid().optional().describe("batch_id returned by record_steps."),
        record_id: z.string().uuid().optional().describe("record_id of one record."),
        wait_seconds: waitSchema(maxWait, 30),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ batch_id, record_id, wait_seconds }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      if (Boolean(batch_id) === Boolean(record_id)) return fail("Give exactly one of batch_id or record_id.");
      const deadline = client.now() + wait_seconds * 1000;
      const ids = batch_id ? { batch_id } : { record_id };
      const path = batch_id ? `/timestamp/batch/${batch_id}` : `/records/${record_id}`;
      const get = () => client.request("GET", path, { timeoutMs: GET_TIMEOUT_MS });
      const recordsOf = (body: any): any[] => (batch_id ? body?.records ?? [] : [body]);
      const done = (r: ApiResponse) => recordsOf(r.body).every(settled);

      let res: ApiResponse;
      try {
        res = await get();
      } catch (e) {
        return ok({ status: "pending", ...ids, poll_error: (e as Error).message, next_step: { tool: "get_receipt", arguments: ids } });
      }
      if (res.status !== 200) return apiProblem(res) ?? ok({ status: "not_found", ...ids, reason: detailOf(res) });
      let pollError: string | null = null;
      if (!done(res)) {
        const { last, error } = await poll(client, get, done, deadline, pollMs);
        if (last?.status === 200) res = last;
        pollError = error;
      }

      const b = res.body;
      if (!recordsOf(b).length || !recordsOf(b).every((r) => r?.receipt)) return fail(`Unexpected response ${res.status}: ${JSON.stringify(b)}`, ids);
      const records = recordsOf(b).map(recordView);
      const head = batch_id
        ? { batch_id: b.batch_id, method: b.method, size: b.size, root: b.root ?? null, state: b.state, records }
        : { record_id: b.record_id, batch_id: b.batch_id, state: b.state, txid: records[0].txid, receipt: b.receipt };
      const out: Record<string, unknown> = { ...summarize(records, ids), ...head };
      if (pollError) out.poll_error = pollError;
      if (out.status === "broadcast" || out.status === "confirmed") {
        out.note = "Keep the receipts. verify_receipt checks one locally; timestamped_verify.py receipt also checks the transaction and its block.";
      }
      return ok(out);
    },
  );

  // ---------------------------------------------------------------- reanchor_batch
  server.registerTool(
    "reanchor_batch",
    {
      title: "Anchor a failed batch again",
      description:
        "For a batch whose records have status failed or partly_failed in get_receipt: broadcast the failed anchors again. " +
        "The records, their digests and their sequence numbers stay the same, so a gap the failure left in a stream closes once the new anchor is in a block. " +
        "It is paid for again like a new batch (the failure gave the first payment back): a merkle batch from the monthly agent-receipt allowance or prepaid credits, each failed single record from the daily transaction quota or credits. " +
        "Returns at once with the records pending; call get_receipt (the returned next_step) for the receipts with their new txid, and replace receipts saved earlier. " +
        "If nothing in the batch has failed, it changes nothing and says so. Do not use record_steps to repeat failed records: that makes new records and leaves the gap open.",
      inputSchema: {
        batch_id: z.string().uuid().describe("batch_id returned by record_steps."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ batch_id }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      const ids = { batch_id };
      const next_step = { tool: "get_receipt", arguments: ids };
      let res: ApiResponse;
      try {
        res = await client.request("POST", `/timestamp/batch/${batch_id}/reanchor`, { timeoutMs: CREATE_TIMEOUT_MS });
      } catch (e) {
        // The request may have reached the API and been paid for: look before asking again.
        return fail(`Request failed: ${(e as Error).message}. It may have gone through: call get_receipt first, and call reanchor_batch again only if the records are still failed.`, { ...ids, next_step });
      }
      // A 5xx may have queued some anchors and given back what paid for the rest: look before asking again.
      const problem = apiProblem(res, res.status >= 500 ? { ...ids, next_step } : ids);
      if (problem) return problem;
      if (res.status === 409) return ok({ status: "nothing_failed", ...ids, reason: detailOf(res), note: "Nothing to anchor again; do not call reanchor_batch for this batch again unless get_receipt shows a new failure.", next_step });
      if (res.status === 404) return ok({ status: "not_found", ...ids, reason: detailOf(res) });
      if (res.status >= 400) return fail(`Rejected: ${detailOf(res)}`, ids);

      const b = res.body;
      if (!Array.isArray(b?.records) || !b.records.length) return fail(`Unexpected response ${res.status}: ${JSON.stringify(b)}`, { ...ids, next_step });
      const records = b.records.map(recordView);
      return ok({ ...summarize(records, ids), batch_id: b.batch_id, method: b.method, size: b.size, state: b.state, root: b.root ?? null, records });
    },
  );

  // ---------------------------------------------------------------- get_evidence_pack
  server.registerTool(
    "get_evidence_pack",
    {
      title: "Get a stream as one evidence file",
      description:
        "Fetch an evidence pack for a stream recorded with record_steps (stream_id): one JSON document with the stream's receipts, its signed checkpoint, the service's public key, " +
        "and the raw transaction, Merkle proof and block header of every anchor that is in a block. Hand it to an auditor, a customer or a court: it checks offline with one open-source file and nothing is fetched from this service. " +
        "Private metadata is not included. Give file_path to save the pack (an existing file is never overwritten) and get a short summary back; that is the right choice for anything but a small stream. " +
        "Without file_path the pack itself is returned, limited to the last 20 records unless you set limit. Anchors not yet in a block have no evidence in the pack: fetch it again later.",
      inputSchema: {
        stream_id: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/, "1-64 characters of [A-Za-z0-9._:-]").describe("The stream_id given to record_steps."),
        file_path: z.string().optional().describe("Where to save the pack on the machine this server runs on; give an absolute path (a relative one is taken from the server's working directory). Must not exist yet."),
        from_sequence: z.number().int().min(1).optional().describe("First sequence number in the pack. Default: the last `limit` records."),
        limit: z.number().int().min(1).max(1000).optional().describe("Most records in the pack (max 1000). Default 1000 with file_path, 20 without."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ stream_id, file_path, from_sequence, limit }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      if (opts.remote && file_path) return fail("This server is hosted and cannot write files: call again without file_path to get the pack itself.");
      const res = await client.request("GET", `/streams/${encodeURIComponent(stream_id)}/evidence`, {
        query: { limit: String(limit ?? (file_path ? 1000 : 20)), from_sequence: from_sequence?.toString() }, timeoutMs: CREATE_TIMEOUT_MS,
      });
      if (res.status === 404) return ok({ status: "not_found", stream_id, reason: detailOf(res) });
      if (res.status !== 200) return apiProblem(res) ?? fail(`Could not fetch the evidence pack: ${detailOf(res)}`);
      const pack = res.body;
      if (!Array.isArray(pack?.receipts) || !pack.receipts.length) return fail(`Unexpected response ${res.status}: ${JSON.stringify(pack).slice(0, 300)}`);
      const seqs: number[] = pack.receipts.map((r: any) => r?.record?.sequence).filter((n: unknown) => typeof n === "number");
      const txids = new Set<string>(pack.receipts.map((r: any) => r?.anchor?.txid).filter(Boolean));
      const cpTxid: string | null = pack.checkpoint?.anchored?.anchor?.txid ?? null;
      const cpWaiting = Boolean(pack.checkpoint?.anchored) && !(cpTxid && pack.evidence?.[cpTxid]);
      const saveTo = file_path ? resolve(file_path) : null;
      const withEvidence = [...txids].filter((t) => pack.evidence?.[t]).length;
      const unanchored = pack.receipts.filter((r: any) => !r?.anchor?.txid).length;
      const keyId: string | null = pack.issuer_key?.key_id ?? null;
      const out: Record<string, unknown> = {
        status: unanchored || withEvidence < txids.size || cpWaiting ? "incomplete" : "complete",
        stream_id, records: pack.receipts.length, first_sequence: seqs.length ? Math.min(...seqs) : null, last_sequence: seqs.length ? Math.max(...seqs) : null,
        has_checkpoint: Boolean(pack.checkpoint), anchors: txids.size, anchors_with_block_evidence: withEvidence, records_not_anchored_yet: unanchored, checkpoint_anchor_in_block: pack.checkpoint?.anchored ? !cpWaiting : null,
        check: {
          command: `python3 timestamped_verify.py pack --pack ${saveTo ? JSON.stringify(saveTo) : "pack.json"} --key-id ${keyId ?? "<key id>"} --offline`,
          verifier: VERIFIER, format: FORMAT,
          key_id_note: "Whoever checks the pack should take the key id from somewhere other than the pack (GET /receipt-key, or the website); without it the service signatures and the checkpoint are not checked.",
        },
      };
      if (out.status === "incomplete") out.note = "Some anchors are not in a block yet, so the pack checks as UNCONFIRMED. Fetch it again later (a record whose anchor failed never gets one; get_receipt shows that).";
      if (!pack.checkpoint) out.checkpoint_note = "No checkpoint: the pack does not reach the end of the stream, or receipts are not signed.";
      if (!saveTo) return ok({ ...out, pack });
      try {
        await writeFile(saveTo, JSON.stringify(pack), { flag: "wx" }); // wx: never overwrite
      } catch (e) {
        return fail(`Could not save the pack: ${(e as Error).message}`);
      }
      return ok({ ...out, saved_to: saveTo });
    },
  );

  // ---------------------------------------------------------------- verify_receipt
  server.registerTool(
    "verify_receipt",
    {
      title: "Check an agent-record receipt locally",
      description:
        "Check a receipt from record_steps or get_receipt without trusting or contacting any server, and optionally that it records given content. " +
        "Checks: the record fields hash to the digest, the private metadata matches its commitment, and the Merkle path leads from the digest to the batch root (proof-format section 10.6 steps 1-2 and the Merkle-path part of step 3). " +
        "It does NOT check the blockchain: not that the transaction exists, carries the anchored hash or is in a block, and not who issued the receipt. " +
        "A fabricated but self-consistent receipt passes these checks; for the on-chain check run the offline verifier (the result names the exact command). " +
        "Pass the receipt object, and content (the same string given to record_steps), sha256, or a local file_path to compare with the recorded hash.",
      inputSchema: {
        receipt: z.union([z.record(z.unknown()), z.string()]).describe("The receipt object (or its JSON text)."),
        content: z.string().optional().describe("The exact string given to record_steps as content."),
        sha256: sha256Hex.optional().describe("SHA-256 of the recorded data."),
        file_path: z.string().optional().describe("Local file to hash and compare (never uploaded)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ receipt, content, sha256, file_path }) => {
      if (opts.remote && file_path) return fail(NO_FILES);
      if ([content, sha256, file_path].filter((v) => v !== undefined).length > 1) return fail("Give at most one of content, sha256 or file_path.");
      let rc: any = receipt;
      if (typeof receipt === "string") {
        try {
          rc = JSON.parse(receipt);
        } catch {
          return fail("receipt is not valid JSON.");
        }
      }
      let result: ReturnType<typeof checkReceipt>;
      try {
        result = checkReceipt(rc);
      } catch (e) {
        return ok({ locally_consistent: false, reason: (e as Error).message });
      }
      const { checks, anchored } = result;
      if (content !== undefined || sha256 !== undefined || file_path !== undefined) {
        let hash: string;
        try {
          hash = content !== undefined ? sha256Text(content) : sha256 !== undefined ? sha256.toLowerCase() : await sha256File(file_path!);
        } catch (e) {
          return fail(`Could not read file: ${(e as Error).message}`);
        }
        checks.unshift({ check: "the document matches the receipt's file hash", ok: hash === rc.record.file_hash });
      }

      const txid: string | null = rc.anchor?.txid ?? null;
      const method: string = rc.anchor.method;
      const tag = method === "merkle" ? `{"t":"batch","v":"1.0","n":${rc.anchor.merkle?.size}}` : '{"t":"record","v":"1.0"}';
      const notChecked = [
        txid
          ? `that transaction ${txid} exists and carries ${anchored} as a Public-mode stamp tagged ${tag} (section 10.4)` +
            (method === "merkle" ? "; that tag is also the only thing that pins the batch size" : "")
          : "the anchor: the receipt has no txid yet (call get_receipt later)",
        "that the transaction is in a block, and the block time (Merkle proof and block header, section 7)",
        rc.issuer
          ? "the service signature in issuer (section 10.8): needs the service's public key, which this tool does not take"
          : "who created the receipt: it has no service signature, and anyone can build a self-consistent receipt",
      ];
      if (rc.record.metadata_commitment && (rc.metadata === null || rc.metadata === undefined) && (rc.fields === null || rc.fields === undefined)) {
        notChecked.push("the private metadata: the receipt has a metadata commitment but not the metadata itself");
      }
      if (Array.isArray(rc.fields) && rc.fields.some((f: any) => f?.name === "@signer" && "value" in f)) {
        notChecked.push("the agent's own signature in the @signer field (proof-format section 10.12): the offline verifier checks it, and it shows who signed only together with the recorded content");
      }
      if (Array.isArray(rc.fields) && rc.fields.some((f: any) => f?.name === "@direct-signer" && "value" in f)) {
        notChecked.push("the direct signature in the @direct-signer field (proof-format section 10.16): the offline verifier checks it");
      }
      if (rc.observed !== undefined && rc.observed !== null) {
        notChecked.push("the observed source address in observed (section 10.15): it is the service's own statement and needs the service's public key, which this tool does not take");
      }
      if (rc.record.stream_id) {
        notChecked.push("the links to other records of the stream (pass all of the stream's receipts to the offline verifier)");
      }
      return ok({
        locally_consistent: checks.every((c) => c.ok),
        checks, anchored_hash: anchored, method, txid, not_checked: notChecked,
        full_check: {
          command: "python3 timestamped_verify.py receipt --receipt receipt.json" + (rc.issuer ? " --issuer-key receipt-key.pem" : "") + " [--file <recorded document>]",
          verifier: VERIFIER, format: FORMAT,
        },
        note: "Local checks show the receipt is internally consistent. They do not show that anything was anchored on-chain.",
      });
    },
  );
}

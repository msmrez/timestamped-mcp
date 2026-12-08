import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type ApiResponse, type TimestampedClient, detailOf } from "./client.js";

export interface ToolOptions {
  /** Poll interval while waiting for a broadcast or a capture. */
  pollMs?: number;
  /** Hard cap on any wait; must stay under the MCP client request timeout (60 s by default). */
  maxWaitSeconds?: number;
  /** Hosted server: `file_path` would name a file on OUR disk, so it is refused; callers send `sha256`. */
  remote?: boolean;
}

export const NO_FILES = "This server is hosted and cannot read files: hash the file yourself and send sha256.";

export const HEX64 = /^[0-9a-fA-F]{64}$/;
export const sha256Hex = z.string().regex(HEX64, "must be 64 hex characters (SHA-256)");
const txidHex = z.string().regex(HEX64, "must be a 64-hex-character BSV transaction id");
const explorer = (txid: string) => `https://bitails.io/tx/${txid}`;

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export function ok(data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function fail(message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message, ...extra }, null, 2) }], isError: true };
}

/** Auth, rate-limit and server errors share one shape across tools. */
export function apiProblem(r: ApiResponse, extra: Record<string, unknown> = {}): ToolResult | null {
  if (r.status === 401) return fail("Unauthorized: set a valid TIMESTAMPED_API_KEY (create one at https://timestamped.io/settings/api-keys).", extra);
  if (r.status === 403) return fail(`Forbidden: ${detailOf(r)}`, extra);
  if (r.status === 429) {
    // An allowance that ran out: the API's own text, and no Retry-After (its rate limiters always send one; the
    // web server's 429 has neither). Waiting a minute will not help there.
    if (r.retryAfter == null && typeof r.body?.detail === "string") return fail(`Limit reached: ${detailOf(r)}`, { status: "limit_reached", hint: "get_credits shows the balance, buy_credits starts a purchase.", ...extra });
    return fail(`Rate limited: ${detailOf(r)}`, { status: "rate_limited", retry_after_seconds: r.retryAfter ?? null, ...extra });
  }
  if (r.status >= 500) return fail(`Timestamped API error ${r.status}: ${detailOf(r)}`, extra);
  return null;
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

export const GET_TIMEOUT_MS = 10_000;
export const CREATE_TIMEOUT_MS = 30_000;

/**
 * Poll `get` until `done`, an error status, or the wall-clock `deadline` (which the
 * caller starts before its create request). Never throws: a network error ends the
 * wait and is returned, so the caller can still hand back the record/job id.
 */
export async function poll(
  client: TimestampedClient,
  get: () => Promise<ApiResponse>,
  done: (r: ApiResponse) => boolean,
  deadline: number,
  pollMs: number,
): Promise<{ last: ApiResponse | null; error: string | null }> {
  let last: ApiResponse | null = null;
  // Leave room for one more GET so the whole call ends by the deadline.
  while (client.now() + pollMs + GET_TIMEOUT_MS <= deadline) {
    await client.sleep(pollMs);
    try {
      last = await get();
    } catch (e) {
      return { last, error: `polling failed: ${(e as Error).message}` };
    }
    if (last.status !== 200 || done(last)) break;
  }
  return { last, error: null };
}

/** A create request that throws may still have created (and paid for) the stamp. */
async function create(client: TimestampedClient, path: string, opts: { json?: unknown; form?: Record<string, string> }) {
  try {
    return { res: await client.request("POST", path, { ...opts, timeoutMs: CREATE_TIMEOUT_MS }), error: null };
  } catch (e) {
    return {
      res: null,
      error: fail(`Request failed (${(e as Error).message}). The stamp may have been created anyway: ` +
        "check the account history on timestamped.io before retrying, to avoid paying twice."),
    };
  }
}

export const waitSchema = (maxWait: number, dflt: number) =>
  z.number().int().min(0).max(maxWait).default(Math.min(dflt, maxWait))
    .describe(`Total seconds this call may take, request included (max ${maxWait}). On timeout you get status "pending" and the exact call to resume.`);

export function registerTools(server: McpServer, client: TimestampedClient, opts: ToolOptions = {}): void {
  const pollMs = opts.pollMs ?? 2000;
  // Whole-call budget, create request included; MCP clients time out at 60 s by default.
  const maxWait = opts.maxWaitSeconds ?? 45;
  const waitArg = (dflt: number) => waitSchema(maxWait, dflt);
  const needKey = () => (client.hasKey ? null : fail("TIMESTAMPED_API_KEY is not set. Stamping needs an API key; verifying does not."));

  // ---------------------------------------------------------------- stamp_hash
  server.registerTool(
    "stamp_hash",
    {
      title: "Timestamp a hash or local file",
      description:
        "Create an independent, tamper-evident timestamp (a BSV blockchain transaction) proving that a piece of data existed at this moment. " +
        "Use it to keep a receipt of what you produced, received, or agreed to: a generated report, a downloaded document, a contract or quote you are about to accept, a log of your actions. " +
        "Pass either a SHA-256 hex digest or a local file path; files are hashed locally and never uploaded. " +
        "Default visibility 'private' puts nothing identifying on-chain and returns a proof_blob that is needed to prove the stamp later: store it with the data (the account that made the stamp can also fetch it again from the stamp's record). " +
        "'public' puts the hash (and optional public_metadata) on-chain so anyone can look it up by hash. " +
        "Costs one transaction from the account's daily quota.",
      inputSchema: {
        sha256: sha256Hex.optional().describe("SHA-256 of the data, 64 hex chars. Give this or file_path."),
        file_path: z.string().optional().describe("Local file to hash (read locally, never uploaded). Give this or sha256."),
        visibility: z.enum(["private", "public"]).default("private")
          .describe("private: nothing identifying on-chain, proof_blob returned. public: hash and public_metadata visible on-chain."),
        public_metadata: z.record(z.unknown()).optional()
          .describe("Only with visibility=public. Small JSON object (truncated at ~200 bytes) written PUBLICLY on-chain. Never put secrets or personal data here."),
        note: z.string().max(255).optional()
          .describe("Only with visibility=private. Short note embedded in the proof_blob (not sent on-chain)."),
        wait_seconds: waitArg(30),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ sha256, file_path, visibility, public_metadata, note, wait_seconds }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      if (opts.remote && file_path) return fail(NO_FILES);
      if (Boolean(sha256) === Boolean(file_path)) return fail("Give exactly one of sha256 or file_path.");
      if (visibility === "private" && public_metadata) return fail("public_metadata is only allowed with visibility=public.");
      if (visibility === "public" && note) return fail("note is only allowed with visibility=private.");

      let hash: string;
      try {
        hash = (sha256 ?? (await sha256File(file_path!))).toLowerCase();
      } catch (e) {
        return fail(`Could not read file: ${(e as Error).message}`);
      }

      const deadline = client.now() + wait_seconds * 1000;
      const { res: created, error: createError } =
        visibility === "private"
          ? await create(client, "/timestamp/silent", { json: { file_hash: hash, user_notes: note } })
          : await create(client, "/timestamp/verifiable", { json: { file_hash: hash, user_metadata: public_metadata } });
      if (!created) return createError!;
      const problem = apiProblem(created);
      if (problem) return problem;
      if (created.status >= 400) return fail(`Timestamp rejected: ${detailOf(created)}`);

      const b = created.body;
      // The caller should not have to fetch proof_blob again: every result below carries it.
      const base: Record<string, unknown> = { sha256: hash, visibility, record_id: b.record_id };
      if (visibility === "private") {
        Object.assign(base, {
          proof_blob: b.proof_blob,
          derived_address: b.derived_address,
          proof_blob_warning: "Store proof_blob with the data: this private stamp cannot be checked without it. The account that made the stamp can fetch it again from the stamp's record; nobody else can.",
        });
      }

      let txid: string | null = b.txid ?? null;
      let state: string = b.status;
      let errorMessage: string | null = null;
      if (!txid && state !== "failed") {
        const { last, error } = await poll(
          client,
          () => client.request("GET", `/timestamp/status/${b.record_id}`, { timeoutMs: GET_TIMEOUT_MS }),
          (r) => Boolean(r.body?.txid) || r.body?.status === "failed",
          deadline,
          pollMs,
        );
        if (last?.status === 200) {
          txid = last.body.txid ?? null;
          state = last.body.status;
          errorMessage = last.body.error_message ?? null;
        }
        errorMessage = error ?? errorMessage;
      }

      if (txid) {
        return ok({
          status: "broadcast", ...base, txid, explorer_url: explorer(txid),
          note: "Transaction broadcast; it is mined into a block within minutes. Verify later with verify_stamp.",
        });
      }
      if (state === "failed") return ok({ status: "failed", ...base, error: errorMessage });
      return ok({
        status: "pending", ...base, error: errorMessage,
        next_step: { tool: "get_proof", arguments: { record_id: b.record_id } },
      });
    },
  );

  // ---------------------------------------------------------------- stamp_url
  server.registerTool(
    "stamp_url",
    {
      title: "Timestamp what a web page shows right now",
      description:
        "Have the Timestamped server load a URL in a headless browser, take a full-page screenshot, hash the visible text and the screenshot, and anchor the combined hash on BSV. " +
        "Call before accepting terms, a quote, a price or an offer, or before acting on what a page says, to record exactly what was shown. " +
        "The page is fetched by Timestamped's server, not by you, so pages behind your login show the logged-out view. " +
        "WARNING: the URL itself is written to the blockchain in plain text in every privacy mode; do not stamp URLs that contain tokens, session ids or personal data. " +
        "'privacy' only controls who can view the screenshot and record on timestamped.io. Takes about 10-40 seconds. Costs one transaction from the daily quota.",
      inputSchema: {
        url: z.string().url().refine((u) => /^https?:\/\//i.test(u), "only http(s) URLs"),
        privacy: z.enum(["private", "public"]).default("private")
          .describe("private: record and screenshot visible only to this account. public: visible to anyone and findable by URL."),
        wait_seconds: waitArg(45),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ url, privacy, wait_seconds }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      const deadline = client.now() + wait_seconds * 1000;
      const { res: created, error: createError } = await create(client, "/url-timestamps/", { json: { url, privacy_mode: privacy } });
      if (!created) return createError!;
      const problem = apiProblem(created);
      if (problem) return problem;
      if (created.status >= 400) return fail(`URL timestamp rejected: ${detailOf(created)}`);

      const id: string = created.body.id;
      let rec = created.body;
      const terminal = (s: string) => s === "completed" || s === "failed";
      let pollError: string | null = null;
      if (!terminal(rec.status)) {
        const getRec = () => client.request("GET", `/url-timestamps/${id}`, { timeoutMs: GET_TIMEOUT_MS });
        const { last, error } = await poll(client, getRec, (r) => terminal(r.body?.status), deadline, pollMs);
        if (last?.status === 200) rec = last.body;
        pollError = error;
      }
      const summary = urlRecordSummary(client, rec);
      if (pollError) summary.poll_error = pollError;
      return ok(summary);
    },
  );

  // ---------------------------------------------------------------- check_url_changed
  server.registerTool(
    "check_url_changed",
    {
      title: "Check whether a timestamped page has changed",
      description:
        "Re-fetch the page behind an earlier URL timestamp (by its txid) and report whether it still matches what was recorded. " +
        "Use it when a counterparty disputes what a page said, or before relying on a page you stamped earlier. " +
        "The comparison is exact (text and screenshot bytes), so pages with ads, clocks or other dynamic content usually report content_changed=true even if the terms did not change; " +
        "use get_proof for the original screenshot and compare yourself when that matters. Takes about 10-40 seconds; it starts a server job (rate-limited per IP) but does not spend transaction quota.",
      inputSchema: {
        txid: txidHex.optional().describe("txid of the original URL timestamp. Give this to start a check."),
        job_id: z.string().optional().describe("Resume a check that returned status 'pending'."),
        wait_seconds: waitArg(45),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ txid, job_id, wait_seconds }) => {
      if (Boolean(txid) === Boolean(job_id)) return fail("Give exactly one of txid (new check) or job_id (resume).");
      const deadline = client.now() + wait_seconds * 1000;
      let jobId = job_id;
      if (txid) {
        const { res: started, error: startError } = await create(client, "/url-timestamps/verify", { form: { mode: "check_changes", txid } });
        if (!started) return startError!;
        const problem = apiProblem(started);
        if (problem) return problem;
        if (started.status >= 400) return ok({ status: "not_checked", txid, reason: detailOf(started) });
        jobId = started.body.job_id;
      }
      const getJob = () => client.request("GET", `/url-timestamps/verify/${jobId}`, { timeoutMs: GET_TIMEOUT_MS });
      const resume = { tool: "check_url_changed", arguments: { job_id: jobId } };
      let job: ApiResponse | null = null;
      if (job_id) {
        try {
          job = await getJob();
        } catch (e) {
          return ok({ status: "pending", job_id: jobId, poll_error: (e as Error).message, next_step: resume });
        }
        if (job.status !== 200) return apiProblem(job) ?? ok({ status: "not_found", job_id: jobId, reason: detailOf(job) });
      }
      let pollError: string | null = null;
      if (!job || !["completed", "failed"].includes(job.body?.status)) {
        const { last, error } = await poll(client, getJob, (r) => ["completed", "failed"].includes(r.body?.status), deadline, pollMs);
        if (last) job = last;
        pollError = error;
      }
      const s = job?.body?.status;
      if (s === "completed") {
        const r = job!.body.result ?? {};
        return ok({
          status: "completed", job_id: jobId, content_changed: r.content_changed, reason: r.reason ?? null,
          txid: r.txid, url: r.url, timestamped_at: r.timestamped_at, rechecked_at: r.rechecked_at,
          blockchain_confirmed: r.blockchain_confirmed, block_height: r.block_height, explorer_url: r.explorer_url,
        });
      }
      if (s === "failed") {
        return ok({
          status: "failed", job_id: jobId, error: job!.body.error_message ?? null,
          note: "The server may still retry this job; calling again with job_id can show a later result.",
          next_step: { tool: "check_url_changed", arguments: { job_id: jobId } },
        });
      }
      return ok({ status: "pending", job_id: jobId, poll_error: pollError ?? undefined, next_step: resume });
    },
  );

  // ---------------------------------------------------------------- verify_stamp
  server.registerTool(
    "verify_stamp",
    {
      title: "Verify a hash timestamp",
      description:
        "Check that data (a SHA-256 or a local file) was timestamped in a given BSV transaction. " +
        "Use it before trusting a receipt someone hands you, or to confirm your own stamp. Private stamps also need the proof_blob returned at creation. " +
        "This asks the Timestamped API and does not need an API key. For private stamps the server checks the proof_blob against the transaction on-chain; " +
        "for public stamps it compares the hash with its own record of that transaction (for a check that does not trust the server, use get_proof and verify the transaction yourself). " +
        "Returns verified=false with a reason (unknown txid, hash mismatch, bad proof) rather than an error.",
      inputSchema: {
        txid: txidHex,
        sha256: sha256Hex.optional().describe("SHA-256 of the data. Give this or file_path."),
        file_path: z.string().optional().describe("Local file to hash and check (never uploaded)."),
        proof_blob: z.string().regex(/^[0-9a-fA-F]+$/, "hex").optional().describe("Required for private stamps."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ txid, sha256, file_path, proof_blob }) => {
      if (opts.remote && file_path) return fail(NO_FILES);
      if (Boolean(sha256) === Boolean(file_path)) return fail("Give exactly one of sha256 or file_path.");
      let hash: string;
      try {
        hash = (sha256 ?? (await sha256File(file_path!))).toLowerCase();
      } catch (e) {
        return fail(`Could not read file: ${(e as Error).message}`);
      }
      const r = await client.request("GET", "/verify", { query: { file_hash: hash, txid, proof_blob } });
      if (r.status === 200) {
        return ok({
          verified: true, sha256: hash, txid, status: r.body.status, block_height: r.body.block_height ?? null,
          broadcast_at: r.body.processed_at ?? null, timestamp_mode: r.body.timestamp_mode ?? null,
          public_metadata: r.body.user_metadata ?? null, explorer_url: explorer(txid),
          note: r.body.block_height ? undefined : "Broadcast but not yet mined into a block; the time is final once mined.",
        });
      }
      if ([400, 404, 409, 422].includes(r.status)) return ok({ verified: false, sha256: hash, txid, reason: detailOf(r) });
      return apiProblem(r) ?? fail(`Unexpected response ${r.status}: ${detailOf(r)}`);
    },
  );

  // ---------------------------------------------------------------- get_proof
  server.registerTool(
    "get_proof",
    {
      title: "Get the proof for a timestamp",
      description:
        "Fetch the evidence behind a timestamp so it can be stored or handed to a third party. " +
        "txid: the raw BSV transaction and its Merkle proof (available once mined) for a hash stamp; for URL stamps use url_record_id. format picks the proof format (TSC, BUMP, or a BEEF for BSV wallets). " +
        "record_id: status of a hash stamp from stamp_hash (use when stamp_hash returned 'pending'), plus its proof once broadcast. " +
        "url_record_id: the proof package of a URL stamp (hashes, transaction, block data, verification steps) and a link to the original screenshot. Does not need an API key except for private records.",
      inputSchema: {
        txid: txidHex.optional(),
        record_id: z.number().int().positive().optional().describe("record_id returned by stamp_hash."),
        url_record_id: z.string().uuid().optional().describe("record_id returned by stamp_url."),
        format: z.enum(["tsc", "bump", "beef"]).optional().describe(
          "With txid or record_id. tsc (default): TSC Merkle proof. bump: the proof as a BRC-74 BUMP. beef: the BUMP plus `beef`, the transaction and its proof as one BRC-62 BEEF hex string to hand to a BSV wallet or SDK. bump and beef need a mined transaction."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ txid, record_id, url_record_id, format }) => {
      if ([txid, record_id, url_record_id].filter((v) => v !== undefined).length !== 1) {
        return fail("Give exactly one of txid, record_id or url_record_id.");
      }

      if (url_record_id && format) return fail("format applies to txid or record_id; a URL stamp has its own proof package.");
      if (url_record_id) {
        const rec = await client.request("GET", `/url-timestamps/${url_record_id}`);
        if (rec.status !== 200) return apiProblem(rec) ?? ok({ status: "not_found", url_record_id, reason: detailOf(rec) });
        const summary = urlRecordSummary(client, rec.body);
        if (rec.body.status !== "completed") return ok(summary);
        const proof = await client.request("GET", `/url-timestamps/${url_record_id}/proof`);
        if (proof.status !== 200) return apiProblem(proof) ?? fail(`Could not fetch proof package: ${detailOf(proof)}`);
        return ok({ ...summary, proof_package: proof.body });
      }

      let id = txid;
      let header: Record<string, unknown> = {};
      if (record_id !== undefined) {
        const st = await client.request("GET", `/timestamp/status/${record_id}`);
        if (st.status !== 200) return apiProblem(st) ?? ok({ status: "not_found", record_id, reason: detailOf(st) });
        header = { record_id, record_status: st.body.status, error: st.body.error_message ?? null };
        if (!st.body.txid) {
          if (st.body.status === "failed") return ok({ status: "failed", ...header });
          return ok({ status: "pending", ...header, next_step: { tool: "get_proof", arguments: { record_id } } });
        }
        id = st.body.txid;
      }

      const p = await client.request("GET", `/proof/${id}`, { query: { format } });
      // 409: the BUMP or BEEF does not exist until the transaction is in a block.
      if (p.status === 409) {
        return ok({ status: "broadcast", ...header, txid: id, reason: detailOf(p),
          next_step: { tool: "get_proof", arguments: { ...(record_id !== undefined ? { record_id } : { txid: id }), format } } });
      }
      if (p.status !== 200) return apiProblem(p) ?? ok({ status: "not_found", txid: id, ...header, reason: detailOf(p) });
      return ok({
        status: p.body.merkle_proof ? "mined" : "broadcast", ...header, txid: id, explorer_url: explorer(id!),
        raw_transaction_hex: p.body.raw_transaction_hex, merkle_proof: p.body.merkle_proof ?? null,
        ...(format === "beef" ? { beef: p.body.beef ?? null } : {}),
        note: p.body.merkle_proof ? undefined : "No Merkle proof yet: the transaction is not mined. Try again in a few minutes.",
      });
    },
  );
}

function urlRecordSummary(client: TimestampedClient, rec: any): Record<string, unknown> {
  const out: Record<string, unknown> = {
    status: rec.status === "completed" ? "completed" : rec.status === "failed" ? "failed" : "pending",
    record_id: rec.id, url: rec.url, final_url: rec.final_url ?? null, page_title: rec.page_title ?? null,
    privacy: rec.privacy_mode, txid: rec.txid ?? null, combined_hash: rec.combined_hash ?? null,
    text_content_hash: rec.text_content_hash ?? null, screenshot_hash: rec.screenshot_hash ?? null,
    block_height: rec.block_height ?? null, completed_at: rec.completed_at ?? null,
  };
  if (rec.txid) out.explorer_url = explorer(rec.txid);
  if (rec.status === "completed") out.screenshot_url = client.url(`/url-timestamps/${rec.id}/screenshot`);
  if (rec.status === "failed") out.error = rec.error_message ?? null;
  if (out.status === "pending") out.next_step = { tool: "get_proof", arguments: { url_record_id: rec.id } };
  return out;
}

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { H, TX, connect } from "./helpers.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/receipts.json", import.meta.url), "utf8"));
const INVOICE = { invoice_id: "inv_1", credits: 500, amount: 500, currency: "USD", asset_symbol: "BSV", address: "1Addr", amount_crypto: "0.44115052",
  expires_at: "2026-12-06T13:30:00", status: "pending" };

describe("get_credits", () => {
  it("returns the balance and prices, asking for no history", async () => {
    const { call, calls } = await connect(() => ({ body: { balance: 1000, prices: { stamp: 1, url_stamp: 5, merkle_records_per_credit: 100 }, history: [{ id: 1 }] } }));
    const { data } = await call("get_credits", {});
    expect(calls[0]).toMatchObject({ method: "GET", path: "/credits", query: { limit: "1" }, auth: "Bearer tsk_test" });
    expect(data).toEqual({ balance: 1000, prices: { stamp: 1, url_stamp: 5, merkle_records_per_credit: 100 } });
  });

  it("needs an API key", async () => {
    const { call, calls } = await connect(() => undefined, { apiKey: null });
    for (const [tool, args] of [["get_credits", {}], ["buy_credits", { credits: 500 }], ["get_evidence_pack", { stream_id: "s" }]] as const) {
      expect((await call(tool, args)).isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("buy_credits", () => {
  it("creates an invoice and says how to pay, without paying", async () => {
    const { call, calls } = await connect(() => ({ status: 201, body: INVOICE }));
    const { isError, data } = await call("buy_credits", { credits: 500 });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/credits/invoices", body: { credits: 500, asset_symbol: "BSV" } });
    expect(data).toMatchObject({
      status: "awaiting_payment", invoice_id: "inv_1", credits: 500, price_usd: 5, asset_symbol: "BSV", address: "1Addr", amount_crypto: "0.44115052",
      expires_at: "2026-12-06T13:30:00Z", next_step: { tool: "get_invoice", arguments: { invoice_id: "inv_1" } },
    });
    expect(data.how_to_pay).toMatch(/exactly.*one payment.*own network only/);
  });

  it("rejects amounts and coins outside the limits before calling the API", async () => {
    const { call, calls } = await connect(() => undefined);
    for (const args of [{ credits: 499 }, { credits: 1_000_001 }, { credits: 500.5 }, { credits: 500, asset_symbol: "DOGE" }, {}]) {
      expect((await call("buy_credits", args)).isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("reports the open-invoice cap as such, not as a rate limit", async () => {
    const { call } = await connect(() => ({ status: 429, body: { detail: "You already have 3 open credit invoices; pay one or wait for it to expire." } }));
    const r = await call("buy_credits", { credits: 500 });
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({ status: "too_many_open_invoices", error: expect.stringContaining("3 open credit invoices") });
  });

  it("passes on a refused coin, a provider failure, and an answer without an address", async () => {
    for (const [answer, text] of [
      [{ status: 400, body: { detail: "LTC is not a coin we accept." } }, /not created: LTC is not/],
      [{ status: 502, body: { detail: "The payment provider could not create the invoice. Try again in a minute." } }, /502/],
      [{ status: 201, body: {} }, /Unexpected response/],
    ] as const) {
      const { call } = await connect(() => answer);
      const r = await call("buy_credits", { credits: 500, asset_symbol: "LTC" });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatch(text);
    }
  });

  it("an invoice without an address yet is not retried: it points at get_invoice", async () => {
    const { call } = await connect(() => ({ status: 201, body: { ...INVOICE, amount_crypto: null } }));
    const r = await call("buy_credits", { credits: 500 });
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({ invoice_id: "inv_1", next_step: { tool: "get_invoice", arguments: { invoice_id: "inv_1" } }, error: expect.stringContaining("Do not create another") });
  });

  it("a request that throws warns that an invoice may exist and that nothing was paid", async () => {
    const { call } = await connect(() => { throw new Error("socket hang up"); });
    const r = await call("buy_credits", { credits: 500 });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatch(/may have been created.*Nothing was paid/);
  });
});

describe("get_invoice", () => {
  const view = (over: Record<string, unknown>) => ({ invoice_id: "inv_1", credits: 500, status: "pending", address: "1Addr", amount_crypto: "0.44115052", asset_symbol: "BSV",
    expires_at: "2026-12-06T13:30:00Z", txid: null, tx_status: null, confirmations: null, confirmations_required: null, paid_at: null, ...over });

  it("unpaid: repeats how to pay and how to check again; works without an API key", async () => {
    const { call, calls } = await connect(() => ({ body: view({}) }), { apiKey: null });
    const { data } = await call("get_invoice", { invoice_id: "inv_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/payment/invoice/inv_1");
    expect(data).toMatchObject({ status: "pending", payment_seen: false, address: "1Addr", amount_crypto: "0.44115052", next_step: { tool: "get_invoice", arguments: { invoice_id: "inv_1" } } });
  });

  it("payment seen: shows confirmations, no address, and says not to pay again", async () => {
    const { call } = await connect(() => ({ body: view({ txid: TX, tx_status: "confirming", confirmations: 2, confirmations_required: 5 }) }));
    const { data } = await call("get_invoice", { invoice_id: "inv_1" });
    expect(data).toMatchObject({ status: "pending", payment_seen: true, txid: TX, confirmations: 2, confirmations_required: 5 });
    expect(data.note).toMatch(/Do not pay again/);
    expect(data.address).toBeUndefined();
    expect(data.how_to_pay).toBeUndefined();
  });

  it("paid: says the credits were added and offers no further step", async () => {
    const { call } = await connect(() => ({ body: view({ status: "paid", txid: TX, paid_at: "2026-12-06T13:10:00Z" }) }));
    const { data } = await call("get_invoice", { invoice_id: "inv_1" });
    expect(data.note).toMatch(/500 credits were added/);
    expect(data.next_step).toBeUndefined();
    expect(data.address).toBeUndefined();
  });

  it("expired: gives no address and warns against a second payment", async () => {
    const { call } = await connect(() => ({ body: view({ status: "expired" }) }));
    const { data } = await call("get_invoice", { invoice_id: "inv_1" });
    expect(data.address).toBeUndefined();
    expect(data.note).toMatch(/do not send another/);
  });

  it("cancelled, unknown and expired-with-payment statuses never show an address or a reason to pay", async () => {
    for (const [over, text] of [
      [{ status: "cancelled" }, /do not pay this invoice\. If you sent nothing/],
      [{ status: "underpaid", txid: TX }, /Do not send another payment.*tell your operator/],
      [{ status: "expired", txid: TX }, /with a payment seen.*Do not send another payment/],
    ] as const) {
      const { call } = await connect(() => ({ body: view(over) }));
      const { data } = await call("get_invoice", { invoice_id: "inv_1" });
      expect(data.note).toMatch(text);
      expect(data.address).toBeUndefined();
      expect(data.next_step).toBeUndefined();
    }
  });

  it("near expiry the address is withheld; a seen payment still unpaid two hours after expiry goes to the operator", async () => {
    const soon = await connect(() => ({ body: view({ expires_at: "1970-01-01T00:04:00Z" }) }));
    const a = (await soon.call("get_invoice", { invoice_id: "inv_1" })).data;
    expect(a.address).toBeUndefined();
    expect(a.note).toMatch(/about to expire/);
    const stuck = await connect(() => ({ body: view({ txid: TX, expires_at: "1969-12-31T21:00:00Z" }) }));
    const b = (await stuck.call("get_invoice", { invoice_id: "inv_1" })).data;
    expect(b.note).toMatch(/Do not pay again.*tell your operator/);
    expect(b.next_step).toBeUndefined();
  });

  it("a plan invoice is named as such; an unknown one is not_found; a bad id never reaches the API", async () => {
    const plan = await connect(() => ({ body: view({ credits: null, status: "paid" }) }));
    expect((await plan.call("get_invoice", { invoice_id: "inv_1" })).data.note).toMatch(/plan, not for credits/);
    const none = await connect(() => ({ status: 404, body: { detail: "Invoice not found" } }));
    expect((await none.call("get_invoice", { invoice_id: "nope" })).data).toMatchObject({ status: "not_found" });
    const bad = await connect(() => undefined);
    expect((await bad.call("get_invoice", { invoice_id: "../credits" })).isError).toBe(true);
    expect(bad.calls).toHaveLength(0);
  });
});

describe("record_steps out of allowance", () => {
  it("points at the credit tools on 429", async () => {
    const { call } = await connect(() => ({ status: 429, body: { detail: "monthly agent-record allowance (5000) does not leave room" } }));
    const r = await call("record_steps", { steps: [{ sha256: H }] });
    expect(r.isError).toBe(true);
    expect(r.data.hint).toMatch(/get_credits.*buy_credits/);
    expect(r.data.idempotency_key).toBeTruthy();
    expect(r.data.status).toBe("limit_reached");
  });

  it("calls a used-up daily quota a limit, not a rate limit, on other tools", async () => {
    const { call } = await connect(() => ({ status: 429, body: { detail: "Daily transaction limit reached (5 per day)." } }));
    const r = await call("stamp_hash", { sha256: H });
    expect(r.data).toMatchObject({ status: "limit_reached", hint: expect.stringMatching(/buy_credits/) });
    expect(r.data.error).toMatch(/^Limit reached/);
    const web = await connect(() => ({ status: 429, body: "<html>429 Too Many Requests</html>" }));
    expect((await web.call("stamp_hash", { sha256: H })).data).toMatchObject({ status: "rate_limited", retry_after_seconds: null });
  });
});

describe("get_evidence_pack", () => {
  const receipts = (txid: string | null) => fx.merkle_batch_of_5.slice(0, 2).map((r: any, i: number) => ({
    ...r, record: { ...r.record, stream_id: "agent-7", sequence: i + 1 }, anchor: { ...r.anchor, txid } }));
  const pack = (txid: string | null, evidence: Record<string, unknown>) => ({ format: "timestamped.io/evidence-pack", version: "1.0", stream_id: "agent-7",
    receipts: receipts(txid), checkpoint: { head: {} }, issuer_key: { key_id: "k1", public_key_pem: "PEM" }, evidence });

  it("saves the pack to a new file and returns a summary with the check command", async () => {
    const body = pack(TX, { [TX]: { raw_tx: "00", merkle_proof: {}, block_header: "00" } });
    const { call, calls } = await connect(() => ({ body }));
    const dir = mkdtempSync(join(tmpdir(), "pack-"));
    const file = join(dir, "pack.json");
    const { isError, data } = await call("get_evidence_pack", { stream_id: "agent-7", file_path: file });
    expect(isError).toBe(false);
    expect(calls[0]).toMatchObject({ method: "GET", path: "/streams/agent-7/evidence", query: { limit: "1000" } });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(body);
    expect(data).toMatchObject({ status: "complete", records: 2, first_sequence: 1, last_sequence: 2, has_checkpoint: true, anchors: 1, anchors_with_block_evidence: 1, saved_to: file });
    expect(data.pack).toBeUndefined();
    expect(data.check.command).toContain(`--pack ${JSON.stringify(file)} --key-id k1 --offline`);
  });

  it("a checkpoint whose own anchor is not in a block makes the pack incomplete", async () => {
    const body = { ...pack(TX, { [TX]: {} }), checkpoint: { head: {}, anchored: { anchor: { txid: H } } } };
    const { call } = await connect(() => ({ body }));
    expect((await call("get_evidence_pack", { stream_id: "agent-7" })).data).toMatchObject({ status: "incomplete", checkpoint_anchor_in_block: false });
  });

  it("never overwrites a file", async () => {
    const { call } = await connect(() => ({ body: pack(TX, {}) }));
    const file = join(mkdtempSync(join(tmpdir(), "pack-")), "pack.json");
    writeFileSync(file, "mine");
    const r = await call("get_evidence_pack", { stream_id: "agent-7", file_path: file });
    expect(r.isError).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("mine");
  });

  it("without file_path returns a small pack inline, and says when anchors are not in a block yet", async () => {
    const { call, calls } = await connect(() => ({ body: { ...pack(TX, {}), checkpoint: null } }));
    const { data } = await call("get_evidence_pack", { stream_id: "agent-7", from_sequence: 3 });
    expect(calls[0].query).toEqual({ limit: "20", from_sequence: "3" });
    expect(data).toMatchObject({ status: "incomplete", has_checkpoint: false, anchors_with_block_evidence: 0 });
    expect(data.pack.receipts).toHaveLength(2);
    expect(data.note).toMatch(/UNCONFIRMED/);
  });

  it("hosted: refuses file_path; unknown stream is not_found", async () => {
    const hosted = await connect(() => ({ body: pack(TX, {}) }), { remote: true });
    expect((await hosted.call("get_evidence_pack", { stream_id: "agent-7", file_path: "/tmp/x.json" })).isError).toBe(true);
    expect(hosted.calls).toHaveLength(0);
    const none = await connect(() => ({ status: 404, body: { detail: "stream not found, or it has no record in that range" } }));
    expect((await none.call("get_evidence_pack", { stream_id: "nope" })).data.status).toBe("not_found");
  });
});

describe("get_proof format", () => {
  it("asks for a BEEF and returns it", async () => {
    const { call, calls } = await connect(() => ({ body: { txid: TX, raw_transaction_hex: "0100", merkle_proof: { blockHeight: 9, path: [] }, beef: "0100beef01" } }));
    const { data } = await call("get_proof", { txid: TX, format: "beef" });
    expect(calls[0]).toMatchObject({ path: `/proof/${TX}`, query: { format: "beef" } });
    expect(data).toMatchObject({ status: "mined", beef: "0100beef01", merkle_proof: { blockHeight: 9 } });
  });

  it("without format sends no format and returns no beef field", async () => {
    const { call, calls } = await connect(() => ({ body: { txid: TX, raw_transaction_hex: "0100", merkle_proof: null, beef: null } }));
    const { data } = await call("get_proof", { txid: TX });
    expect(calls[0].query).toEqual({});
    expect("beef" in data).toBe(false);
  });

  it("not mined yet (409) is 'broadcast' with the call to resume, not 'not_found'", async () => {
    const { call } = await connect(() => ({ status: 409, body: { detail: "No BUMP yet: this transaction is not in a block" } }));
    const { isError, data } = await call("get_proof", { txid: TX, format: "bump" });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ status: "broadcast", next_step: { tool: "get_proof", arguments: { txid: TX, format: "bump" } } });
  });

  it("409 through record_id resumes with the record_id", async () => {
    const { call } = await connect(({ path }) => path.startsWith("/timestamp/status/") ? { body: { status: "completed", txid: TX } } : { status: 409, body: { detail: "No BUMP yet" } });
    const { data } = await call("get_proof", { record_id: 7, format: "beef" });
    expect(data.next_step).toEqual({ tool: "get_proof", arguments: { record_id: 7, format: "beef" } });
  });

  it("is refused with url_record_id", async () => {
    const { call, calls } = await connect(() => undefined);
    expect((await call("get_proof", { url_record_id: "11111111-1111-4111-8111-111111111111", format: "beef" })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

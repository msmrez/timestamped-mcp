import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type ApiResponse, type TimestampedClient, detailOf } from "./client.js";
import { CREATE_TIMEOUT_MS, GET_TIMEOUT_MS, type ToolOptions, apiProblem, fail, ok } from "./tools.js";

const HOW_TO_PAY =
  "Send exactly amount_crypto of asset_symbol to address, in one payment, before expires_at (UTC). " +
  "Pay on that coin's own network only: a BSV address also looks valid to a BTC wallet, and a payment on the wrong network is lost. " +
  "A smaller, larger or split payment is not accepted and may not be refunded. Then call get_invoice until status is 'paid'.";
const LATE = "The service keeps checking for 48 hours, and a payment that confirms in that time is normally still credited.";
const OPERATOR = "Stop checking and tell your operator, who can ask Timestamped support with the invoice_id and txid.";

/** The API sends some times without a zone; they are UTC. */
const utc = (t: unknown) => (typeof t === "string" && !/(Z|[+-]\d\d:?\d\d)$/.test(t) ? `${t}Z` : (t as string | null) ?? null);

/** Prepaid credits: read the balance, ask for an invoice, see whether it is paid. The server never holds or spends coins. */
export function registerCreditTools(server: McpServer, client: TimestampedClient, _opts: ToolOptions = {}): void {
  const needKey = () => (client.hasKey ? null : fail("TIMESTAMPED_API_KEY is not set. Credits belong to an account, so this needs an API key."));

  // ---------------------------------------------------------------- get_credits
  server.registerTool(
    "get_credits",
    {
      title: "Get the prepaid credit balance",
      description:
        "Read how many prepaid credits the account has, and what they pay for. Credits are used once the plan's allowance is used up: " +
        "one credit pays for up to 100 Merkle-batched steps of record_steps (rounded up per call) or one stamp_hash, and stamp_url costs more (the returned prices say how much). " +
        "Call it before a large batch, or after a call failed with 429, to decide whether to buy credits with buy_credits.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const noKey = needKey();
      if (noKey) return noKey;
      const res = await client.request("GET", "/credits", { query: { limit: "1" }, timeoutMs: GET_TIMEOUT_MS });
      if (res.status !== 200) return apiProblem(res) ?? fail(`Could not read the balance: ${detailOf(res)}`);
      return ok({ balance: res.body?.balance, prices: res.body?.prices ?? null });
    },
  );

  // ---------------------------------------------------------------- buy_credits
  server.registerTool(
    "buy_credits",
    {
      title: "Create an invoice for prepaid credits",
      description:
        "Start buying prepaid credits ($0.01 each) with cryptocurrency. This creates an invoice and returns an address and an exact amount; it does NOT pay. " +
        "Paying is a separate step done with a wallet you or your operator control, and it spends real money: pay only if you are allowed to spend that amount. " +
        "The exact amount must arrive in one payment before the invoice expires. After paying, call get_invoice (the returned next_step) until status is 'paid'; " +
        "the credits are on the account by then. Confirmation takes minutes to about an hour, depending on the coin. " +
        "An account can have at most 3 unpaid credit invoices at a time, so do not create a new one for each attempt: reuse the invoice you have until it expires.",
      inputSchema: {
        credits: z.number().int().min(500).max(1_000_000).describe("How many credits to buy (500 to 1,000,000). 500 credits cost $5."),
        asset_symbol: z.enum(["BSV", "BCH", "BTC", "LTC"]).default("BSV").describe("The coin to pay with."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ credits, asset_symbol }) => {
      const noKey = needKey();
      if (noKey) return noKey;
      let res: ApiResponse;
      try {
        res = await client.request("POST", "/credits/invoices", { json: { credits, asset_symbol }, timeoutMs: CREATE_TIMEOUT_MS });
      } catch (e) {
        return fail(`Request failed (${(e as Error).message}). An invoice may have been created anyway. ` +
          "Nothing was paid. Wait a minute before trying again: only 3 unpaid invoices can be open at a time.");
      }
      // Here 429 is the open-invoice cap, not a request rate limit.
      if (res.status === 429) return fail(`Too many unpaid invoices: ${detailOf(res)}`, { status: "too_many_open_invoices" });
      const problem = apiProblem(res);
      if (problem) return problem;
      if (res.status >= 400) return fail(`Invoice not created: ${detailOf(res)}`);
      const b = res.body;
      if (!b?.invoice_id) return fail(`Unexpected response ${res.status}: ${JSON.stringify(b)}`);
      if (!b.address || !b.amount_crypto) {
        return fail("The invoice was created, but the answer has no address or amount yet. Do not create another one: get_invoice returns them.",
          { invoice_id: b.invoice_id, next_step: { tool: "get_invoice", arguments: { invoice_id: b.invoice_id } } });
      }
      return ok({
        status: "awaiting_payment", invoice_id: b.invoice_id, credits: b.credits,
        price_usd: typeof b.amount === "number" ? b.amount / 100 : null,
        asset_symbol: b.asset_symbol, address: b.address, amount_crypto: b.amount_crypto, expires_at: utc(b.expires_at),
        how_to_pay: HOW_TO_PAY,
        next_step: { tool: "get_invoice", arguments: { invoice_id: b.invoice_id } },
      });
    },
  );

  // ---------------------------------------------------------------- get_invoice
  server.registerTool(
    "get_invoice",
    {
      title: "Check whether a credit invoice is paid",
      description:
        "Read the state of an invoice from buy_credits: pending (not paid, or paid and waiting for confirmations), paid (the credits are on the account), expired or cancelled. " +
        "It answers at once and does not wait: a payment needs several confirmations, so call it again every minute or two, not in a tight loop. " +
        "Never pay the same invoice twice, and never pay a new invoice to replace one you already paid: a payment that confirms late is normally still credited.",
      inputSchema: {
        invoice_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, "the invoice_id returned by buy_credits").describe("invoice_id returned by buy_credits."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ invoice_id }) => {
      const ids = { invoice_id };
      const res = await client.request("GET", `/payment/invoice/${invoice_id}`, { timeoutMs: CREATE_TIMEOUT_MS });
      if (res.status === 404) return ok({ status: "not_found", ...ids, reason: detailOf(res) });
      if (res.status !== 200) return apiProblem(res, ids) ?? fail(`Could not read the invoice: ${detailOf(res)}`, ids);
      const b = res.body;
      const seen = Boolean(b.txid);
      const out: Record<string, unknown> = {
        status: b.status, ...ids, credits: b.credits ?? null, asset_symbol: b.asset_symbol,
        payment_seen: seen, txid: b.txid ?? null, tx_status: b.tx_status ?? null,
        confirmations: b.confirmations ?? null, confirmations_required: b.confirmations_required ?? null,
        expires_at: utc(b.expires_at), paid_at: b.paid_at ?? null,
      };
      if (b.credits === null || b.credits === undefined) out.note = "This invoice is for a plan, not for credits.";
      else if (b.status === "paid") out.note = `Paid: ${b.credits} credits were added to the account. get_credits shows the balance.`;
      else if (b.status === "pending" || b.status === "waiting") {
        const msLeft = Date.parse(utc(b.expires_at) ?? "") - client.now(); // NaN when there is no expiry: neither branch below fires
        if (seen && msLeft < -2 * 3600_000) {
          out.note = `A payment was seen but the invoice is still not paid two hours after it expired; the amount may have been wrong. Do not pay again. ${OPERATOR}`;
        } else if (seen) {
          out.note = "The payment was seen and is waiting for confirmations. Do not pay again; check later.";
          out.next_step = { tool: "get_invoice", arguments: ids };
        } else if (msLeft < 5 * 60_000) {
          out.note = "Not paid, and the invoice is about to expire: do not start a payment now, it could arrive too late. If you sent nothing, create a new invoice with buy_credits.";
        } else {
          Object.assign(out, { address: b.address, amount_crypto: b.amount_crypto, how_to_pay: HOW_TO_PAY });
          out.next_step = { tool: "get_invoice", arguments: ids };
        }
      } else if (b.status === "expired" && !seen) {
        out.note = "Expired with no payment seen. Do not pay this invoice any more. If you did send a payment, do not send another: " +
          `check again later. ${LATE} If you sent nothing, create a new invoice with buy_credits.`;
      } else {
        // expired with a payment seen, cancelled, or a status the payment provider added: never a reason to pay.
        out.note = `Status "${b.status}"${seen ? " with a payment seen" : ""}: do not pay this invoice. ` +
          (seen ? `Do not send another payment. ${LATE} If it is not paid by then: ${OPERATOR}` : "If you sent nothing, create a new invoice with buy_credits.");
      }
      return ok(out);
    },
  );
}

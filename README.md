# timestamped-mcp

An MCP server that gives AI agents **independent, verifiable receipts** for what they saw, did and agreed to.

When an agent reads a page, accepts a quote or produces a document, the record usually ends up in logs that the operator controls and can edit. This server lets the agent anchor that record with [Timestamped.io](https://timestamped.io) as a public blockchain transaction. The operator can't quietly edit or backdate a transaction after the fact, and anyone can check it on the public chain.

What it does:
- **Record agent steps** (`record_steps`, `record_run`, `get_receipt`, `reanchor_batch`, `verify_receipt`): log each thing the agent saw, did or agreed to, with private metadata and an ordered stream, and keep a receipt per step that verifies offline.
- **Stamp single items** (`stamp_hash`, `stamp_url`, `check_url_changed`, `verify_stamp`, `get_proof`): timestamp one file, hash or web page.
- **Hand over evidence** (`get_evidence_pack`, `get_proof` with `format`): a whole stream as one file that checks offline, or a proof as a BUMP or BEEF for a BSV wallet.
- **Pay for itself** (`get_credits`, `buy_credits`, `get_invoice`): read the credit balance and buy more with BSV, BCH, BTC or LTC.

## Tools

| Tool | Use it to | Needs API key |
|---|---|---|
| `record_steps` | Record one or more agent steps (a SHA-256, or text/JSON content hashed locally), each with optional private metadata and a stream position. Returns one receipt per step. With `observe_source: true` the service also states, under its signature, the public address the request came from (its own statement; the address is stored). | yes |
| `record_run` | Record one whole agent run as a single record, at its end. Writes a run document and one step document per tool call in the form of [proof-format section 10.17](https://timestamped.io/verifier/proof-format.md), hashes them locally and records the run document's SHA-256 in a stream. Returns the documents (keep them: the receipt is checked against them) and the receipt. It shows that the run document existed by the block time; it does not show that the document is true. | yes |
| `get_receipt` | Fetch the receipts of a batch (`batch_id`) or one record (`record_id`), with the txid once broadcast. Also resumes a `pending` result. | yes |
| `reanchor_batch` | Broadcast the failed anchors of a batch again (`batch_id`). The records and their place in a stream stay the same. It is paid for again, like a new batch. | yes |
| `get_evidence_pack` | Fetch a stream (`stream_id`) as one evidence pack: receipts, signed checkpoint, public key and the block evidence of every mined anchor. Saves it to `file_path`, or returns a small pack inline. | yes |
| `verify_receipt` | Check a receipt locally, without any server: digest, metadata commitment, Merkle path, and optionally the content. Does not check the chain (see below). | no |
| `stamp_hash` | Timestamp a SHA-256 or a local file. The file is hashed locally and never uploaded. Private by default. | yes |
| `stamp_url` | Record what a web page shows right now (full-page screenshot plus text, hashed and anchored). Call it before accepting terms, prices or offers. | yes |
| `check_url_changed` | Re-fetch a stamped page and report whether it still matches. | no |
| `verify_stamp` | Check that data was timestamped in a given transaction. Private stamps also need the `proof_blob`. | no |
| `get_proof` | Fetch the raw transaction and Merkle proof of a hash stamp (by `txid` or `record_id`), or a URL stamp's proof package (by `url_record_id`). Also resumes a stamp that came back `pending`. `format: "bump"` or `"beef"` returns the proof as a BRC-74 BUMP, or the transaction and proof as one BRC-62 BEEF. | no (except private URL records) |
| `get_credits` | Read the prepaid credit balance and what credits pay for. | yes |
| `buy_credits` | Create an invoice for 500 to 1,000,000 credits ($0.01 each) in BSV, BCH, BTC or LTC. Returns an address and an exact amount. It does not pay. | yes |
| `get_invoice` | Check whether an invoice from `buy_credits` is paid. | no |

**Waiting for results.** `get_receipt`, stamping and page checks wait for the result inside the call, for up to 45 seconds in total, request time included. That keeps them under the 60-second request timeout most MCP clients use. If the result isn't ready by then, the tool returns `status: "pending"` together with the exact tool call that resumes it.

### Recording agent steps

Call `record_steps` once per step, or once for a batch of steps. Each step is an agent record: its SHA-256 is bound to a fresh random nonce, an optional private metadata commitment and an optional stream position, and the record's digest is anchored on BSV. With `method: "merkle"` (the default) one transaction anchors a Merkle root of the whole batch. With `"single"`, each step gets its own transaction (at most 20 per call).

```json
{
  "steps": [
    { "content": "{\"tool\":\"web_search\",\"query\":\"acme quote\",\"top_result\":\"...\"}",
      "metadata": { "agent_id": "buyer-1", "action": "read_search_result" },
      "stream_id": "session-2026-12-01" },
    { "content": "Accepted quote Q-118 from Acme: 40 units at 12.50 EUR",
      "metadata": { "agent_id": "buyer-1", "action": "accept_quote", "counterparty": "acme" },
      "stream_id": "session-2026-12-01" }
  ]
}
```

- **What is sent:** `content` is hashed locally from its exact UTF-8 bytes and never sent to the API. Keep the same string: `verify_receipt` and the offline verifier's `--file` hash those bytes again.
  - `metadata` *is* sent to the API. It is stored encrypted and returned in the receipt, and only a salted commitment to it, hidden inside the record digest, is anchored.
  - In hosted mode, `content` passes through the hosted MCP server to be hashed. It is not stored or forwarded, but send `sha256` instead if it must not leave your machine.
- **Asynchronous:** the call returns at once, with `status: "pending"`, a `batch_id`, and one receipt per step. Each receipt's `txid` is `null` until the anchor is broadcast. Call `get_receipt` (the returned `next_step`) to fetch the receipts with their txid.
- **Retries:** every call sends an `Idempotency-Key` header, which is your `idempotency_key` or a generated one, and returns it. If a call fails or times out, repeat it with the same key and the same steps. The server then returns the existing batch instead of recording, and charging, twice.
- **Streams:** records with the same `stream_id` form a hash chain (sequence 1, 2, 3, ..., each linked to the previous digest). Pass `sequence` to fail with a conflict if the stream has moved on.
  - Records removed from the *end* of a stream can't be detected from the chain alone, so keep the latest receipt.
- **Keep every receipt.** It holds almost everything needed to verify the record later without Timestamped's help: the check also needs a block explorer or a block header, and the service's key id for the signature.

### Privacy, in plain terms

- **`stamp_hash` with `visibility: "private"`** (the default) puts nothing identifying on-chain. It returns a `proof_blob`.
  - The `proof_blob` is needed to prove the stamp later, so store it with the data. The account that made the stamp can fetch it again from the stamp's record; nobody else can.
- **`stamp_hash` with `visibility: "public"`** puts the hash, and any `public_metadata`, on-chain where anyone can read it.
- **`stamp_url` writes the URL itself on-chain in plain text in every privacy mode.**
  - Don't stamp URLs that contain tokens, session ids or personal data.
  - The `privacy` option only controls who can see the screenshot and record on timestamped.io.
- **`stamp_url` fetches the page from Timestamped's server, not from your machine.** Pages behind your login show their logged-out version.
- **`check_url_changed` compares bytes exactly.** Pages with ads, clocks or other dynamic content usually report "changed".

### Verification today

`verify_receipt` runs entirely locally and contacts no server. It follows [section 10.6](https://timestamped.io/verifier/proof-format.md) steps 1-2 and the Merkle-path part of step 3, and checks:
- that the record fields (nonce, file hash, metadata commitment, stream id, sequence, previous digest) hash to the receipt's `digest`;
- that `metadata.json` and `metadata.salt` hash to the record's metadata commitment, if the receipt includes metadata;
- for a Merkle batch, that the RFC 9162 audit path leads from the digest to the batch `root`;
- optionally, that your content, SHA-256 or file matches the recorded file hash.

It does **not** check:
- that the transaction `txid` exists and carries the anchored hash (the digest, or the batch root) with its tag. For Merkle receipts, that tag is also the only thing that pins the batch size;
- that the transaction is in a block, or when;
- who issued the receipt. The optional service signature (`issuer`) is not checked, and anyone can build a self-consistent receipt;
- the links between receipts of one stream.

A fabricated receipt that is internally consistent passes `verify_receipt`. That is why the result is called `locally_consistent`, not `verified`, and lists what it did not check. For the full check, including the chain, block inclusion, stream links and the service signature, run the offline verifier:

```bash
python3 timestamped_verify.py receipt --receipt receipt.json [--file <recorded document>] [--issuer-key receipt-key.pem]
```

The checks are ported from the reference verifier, and the tests run them against the API's golden vectors.

`verify_stamp`, for single stamps, asks the Timestamped API instead. How far its check goes depends on the stamp:
- **Private stamps:** the server checks the `proof_blob` against the transaction on-chain.
- **Public stamps:** it compares your hash with its own record of that transaction.

To check without trusting our server, use `get_proof`. It returns the raw transaction and Merkle proof, which you can check yourself against any BSV block-header source. An open-source offline verifier is at <https://timestamped.io/verifier/timestamped_verify.py> (format: <https://timestamped.io/verifier/proof-format.md>).

## Setup

1. Create an API key at <https://timestamped.io/settings/api-keys>. You only need it for recording and stamping; verifying works without one.
2. Add the server to your client using one of the configs below.

The server is also listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.msmrez/timestamped-mcp) as `io.github.msmrez/timestamped-mcp`, so clients that browse the registry can install it from there.

### Claude Code

```bash
claude mcp add timestamped --env TIMESTAMPED_API_KEY=ts_... -- npx -y timestamped-mcp
```

### Claude Desktop

Add this to `claude_desktop_config.json`:
- macOS: `~/Library/Application Support/Claude/`
- Windows: `%APPDATA%\Claude\`

```json
{
  "mcpServers": {
    "timestamped": {
      "command": "npx",
      "args": ["-y", "timestamped-mcp"],
      "env": { "TIMESTAMPED_API_KEY": "ts_..." }
    }
  }
}
```

### Cursor

Use `~/.cursor/mcp.json` for all projects, or `.cursor/mcp.json` in a single project:

```json
{
  "mcpServers": {
    "timestamped": {
      "command": "npx",
      "args": ["-y", "timestamped-mcp"],
      "env": { "TIMESTAMPED_API_KEY": "ts_..." }
    }
  }
}
```

### Environment

| Variable | Default | |
|---|---|---|
| `TIMESTAMPED_API_KEY` | (unset) | Required for `record_steps`, `get_receipt`, `reanchor_batch`, `stamp_hash` and `stamp_url` |
| `TIMESTAMPED_API_URL` | `https://timestamped.io/api/v1` | Point it at another deployment |

Each stamp (`stamp_hash`, `stamp_url`) is a real transaction and counts against your plan's daily file-stamp quota, and so does each step recorded with `single`. Steps recorded with `merkle` (the default) do not use the daily quota: they come out of your plan's monthly agent-receipt allowance (Free 5,000, Developer 200,000, Team 1,000,000 a calendar month). Past the allowance, prepaid credits pay: one credit per 100 Merkle steps, rounded up per call. With neither, the call fails with 429.

### Buying credits

An agent can top up by itself. `buy_credits` asks the API for an invoice and returns an address, an exact amount and an expiry time. This server holds no wallet and never pays: the agent pays with a wallet tool it already has, or passes the invoice to its operator. The exact amount must arrive in one payment before the invoice expires. `get_invoice` then reports `pending` until the payment has enough confirmations, and `paid` once the credits are on the account. The service keeps checking an invoice for 48 hours, and a payment that confirms late is normally still credited, so an invoice must never be paid twice. Pay on the coin's own network only: a BSV address also looks valid to a BTC wallet. An account can have three unpaid credit invoices at a time.

## Development

### Releasing (npm + MCP Registry)

The registry stores only metadata and points to the npm package, so publish to npm first. `name` in `server.json` must equal `mcpName` in `package.json`, and both versions must match the npm release.

```bash
npm publish                 # runs build + tests first (prepublishOnly)
mcp-publisher login github  # device flow, as the msmrez GitHub account
mcp-publisher publish       # reads server.json
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.msmrez/timestamped-mcp"
```

```bash
npm install
npm test          # mocked API; never touches the network or spends coins
npm run build
npx @modelcontextprotocol/inspector --cli node dist/index.js --method tools/list
```

- `src/server.ts` builds a transport-agnostic `McpServer` from `src/tools.ts` (stamps) and `src/record-tools.ts` (agent records). `src/receipt.ts` holds the offline receipt checks.
- `src/index.ts` only wires it to stdio, so a remote (HTTP) transport can reuse the same tools unchanged.

## Directory listing

[![msmrez/timestamped-mcp MCP server](https://glama.ai/mcp/servers/msmrez/timestamped-mcp/badges/score.svg)](https://glama.ai/mcp/servers/msmrez/timestamped-mcp)

The server is listed on [Glama](https://glama.ai/mcp/servers/msmrez/timestamped-mcp), where you can browse its tools. It is also in the official MCP Registry as `io.github.msmrez/timestamped-mcp`.

## License

MIT

## Hosted (HTTP) mode

`timestamped-mcp-http` serves the same tools over Streamable HTTP at `POST /mcp`, for agents that cannot run a
local process. It is stateless: each request carries the caller's own Timestamped API key
(`Authorization: Bearer ts_...`) and is served with that key only.

```bash
PORT=8787 MCP_ALLOWED_HOSTS=mcp.example.com timestamped-mcp-http   # behind a TLS proxy; binds 127.0.0.1
```

- `file_path` is refused in this mode (the server must never read its own disk for a caller); send `sha256`. `record_steps` and `verify_receipt` also take `content`, which the hosted server hashes in memory.
- `MCP_ALLOWED_ORIGINS` lists browser origins allowed to call it; requests without an `Origin` header pass.
- OAuth is not implemented yet: clients that only speak OAuth cannot connect to this mode.
- Not tested against real MCP clients; only against the SDK's own HTTP client.

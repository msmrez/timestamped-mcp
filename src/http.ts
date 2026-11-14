#!/usr/bin/env node
/**
 * The same tools over Streamable HTTP, for agents that cannot run a local process.
 *
 * Stateless: every POST builds its own server bound to the caller's API key, so one caller's key is never
 * used for another's request. Auth is the caller's own Timestamped API key as a bearer token (a token we
 * issued for exactly this); OAuth is a later step. Runs behind a TLS proxy: it binds 127.0.0.1 by default.
 */
import { realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { TimestampedClient } from "./client.js";
import { createServer } from "./server.js";

export interface HttpOptions {
  apiBaseUrl?: string;
  /** Host names the proxy forwards for (e.g. mcp.timestamped.io); requests for any other Host are refused. */
  allowedHosts?: string[];
  /** Browser origins allowed to call the server. Requests without an Origin header (agents, CLIs) always pass. */
  allowedOrigins?: string[];
  fetchImpl?: typeof fetch;
}

type Req = IncomingMessage & { body?: unknown; headers: IncomingMessage["headers"] };
type Res = ServerResponse & { status(code: number): Res; json(body: unknown): void; set(name: string, value: string): Res };

const rpcError = (res: Res, status: number, message: string) =>
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

export function createHttpApp(opts: HttpOptions = {}) {
  const app = createMcpExpressApp(opts.allowedHosts ? { host: "0.0.0.0", allowedHosts: opts.allowedHosts } : {});

  app.post("/mcp", async (req: Req, res: Res) => {
    const origin = req.headers.origin;
    if (origin && !(opts.allowedOrigins ?? []).includes(origin)) return rpcError(res, 403, "Origin not allowed");
    const match = /^Bearer (ts_[A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "");
    if (!match) {
      res.set("WWW-Authenticate", 'Bearer realm="timestamped-mcp"');
      return rpcError(res, 401, "Send your Timestamped API key: Authorization: Bearer ts_... (https://timestamped.io/settings/api-keys)");
    }
    const client = new TimestampedClient({
      baseUrl: opts.apiBaseUrl ?? "https://timestamped.io/api/v1",
      apiKey: match[1],
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
    });
    const server = createServer(client, { remote: true });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("mcp request failed:", error instanceof Error ? error.message : error);  // never the key
      if (!res.headersSent) rpcError(res, 500, "Internal server error");
    }
  });

  // Stateless: there is no stream to open and no session to end.
  const notAllowed = (_req: Req, res: Res) => {
    res.set("Allow", "POST");
    rpcError(res, 405, "Method not allowed");
  };
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
  return app;
}

// Started as a program (also through the npm bin symlink), not imported by a test.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? "127.0.0.1";
  const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  createHttpApp({
    apiBaseUrl: process.env.TIMESTAMPED_API_URL,
    allowedHosts: list(process.env.MCP_ALLOWED_HOSTS),
    allowedOrigins: list(process.env.MCP_ALLOWED_ORIGINS),
  }).listen(port, host, () => console.error(`timestamped-mcp http ready on ${host}:${port}/mcp`));
}

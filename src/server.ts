import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TimestampedClient } from "./client.js";
import { registerCreditTools } from "./credit-tools.js";
import { registerRecordTools } from "./record-tools.js";
import { type ToolOptions, registerTools } from "./tools.js";

export const VERSION = "0.5.0";

/** Transport-agnostic server: stdio today (index.ts), HTTP later, same tools. */
export function createServer(client: TimestampedClient, opts?: ToolOptions): McpServer {
  const server = new McpServer({ name: "timestamped", version: VERSION });
  registerTools(server, client, opts);
  registerRecordTools(server, client, opts);
  registerCreditTools(server, client, opts);
  return server;
}

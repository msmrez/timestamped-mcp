#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TimestampedClient } from "./client.js";
import { createServer } from "./server.js";

// stdout carries the MCP protocol: log only to stderr, and never the key.
const client = new TimestampedClient({
  baseUrl: process.env.TIMESTAMPED_API_URL ?? "https://timestamped.io/api/v1",
  apiKey: process.env.TIMESTAMPED_API_KEY,
});
const server: McpServer = createServer(client);
await server.connect(new StdioServerTransport());
console.error(`timestamped-mcp ready (${client.baseUrl}, api key ${client.hasKey ? "set" : "NOT set: stamping disabled"})`);

// A tool that never answers. It writes "cancelled" to the file it is given when the client cancels.
import { writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "slow", version: "1.0.0" });

server.tool(
  "slow",
  "Never answers",
  { started: z.string(), cancelled: z.string() },
  ({ started, cancelled }, { signal }) => {
    writeFileSync(started, "yes");

    return new Promise(() => signal.addEventListener("abort", () => writeFileSync(cancelled, "yes")));
  },
);
await server.connect(new StdioServerTransport());

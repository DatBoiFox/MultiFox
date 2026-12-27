// A test MCP server whose tools say what they do: one read-only, one destructive, one by name only.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "files", version: "1.0.0" });
const ok = async () => ({ content: [{ type: "text", text: "ok" }] });

server.registerTool(
  "read_note",
  { description: "Read a note", inputSchema: { path: z.string() }, annotations: { readOnlyHint: true } },
  ok,
);
server.registerTool(
  "tidy",
  { description: "Tidy up the workspace", inputSchema: { path: z.string() }, annotations: { destructiveHint: true } },
  ok,
);
server.registerTool("delete_file", { description: "Delete one file", inputSchema: { path: z.string() } }, ok);

await server.connect(new StdioServerTransport());

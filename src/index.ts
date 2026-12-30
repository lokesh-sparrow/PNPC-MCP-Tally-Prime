import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, tidyUp } from "./server.js";

tidyUp();
const server = createServer();
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("PNPC MCP server running (stdio)");

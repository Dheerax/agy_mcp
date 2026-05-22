import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { PTYBridge } from './pty-bridge.js';
import { TOOLS_LIST, handleCallTool } from './tools.js';

const ptyBridge = new PTYBridge();

const server = new Server(
  {
    name: 'agy-mcp-bridge',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Register list of tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: TOOLS_LIST,
  };
});

// Register tool execution handler
server.setRequestHandler(CallToolRequestSchema, async (request: any) => {
  const { name, arguments: args } = request.params;
  return handleCallTool(ptyBridge, name, args);
});

// Setup clean shutdown on terminal signal
const cleanup = () => {
  console.error("Shutting down agy-mcp-bridge MCP server, cleaning up sessions...");
  ptyBridge.destroy();
  process.exit(0);
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
process.on('exit', () => ptyBridge.destroy());

async function run() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('agy-mcp-bridge MCP server running on stdio');
}

run().catch((error) => {
  console.error('Fatal error running agy-mcp-bridge MCP server:', error);
  process.exit(1);
});

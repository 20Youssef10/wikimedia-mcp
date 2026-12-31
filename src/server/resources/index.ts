import type { McpServer } from '@modelcontextprotocol/server';
import {
  SERVER_NAME, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSION, activeToolNames,
} from '../tools/registry.js';
import { WRITE_TOOL_NAMES, type WriteToolName } from '../../write/constants.js';
import { isReadOnlyProfile } from '../../write/config.js';

/** Minimal Phase 1 resources: a static capability/status document. */
export function registerMinimalResources(server: McpServer): void {
  server.registerResource(
    'server-info',
    'wikimedia://server/info',
    {
      title: 'Wikimedia MCP server information',
      description: 'Static read-only information about this server.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify({
          // L-2: derived from the live catalogue and the exported constants, never hardcoded.
          name: SERVER_NAME,
          version: SERVER_VERSION,
          protocolVersion: SUPPORTED_PROTOCOL_VERSION,
          tools: activeToolNames().length,
          write_tools: activeToolNames().filter((name) => WRITE_TOOL_NAMES.includes(name as WriteToolName)).length,
          readOnly: isReadOnlyProfile(),
        }),
      }],
    }),
  );
}

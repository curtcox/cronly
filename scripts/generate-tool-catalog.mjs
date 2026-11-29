// Writes frontend/mcp/tools.json, cronly's MCP tool catalog (devicebasedauth.org STATUS B17 VX8).
// src/api/mcp.test.js fails on drift.
import { writeFile } from 'node:fs/promises';
import { toolCatalog } from '../src/api/mcp.js';
await writeFile(new URL('../frontend/mcp/tools.json', import.meta.url), JSON.stringify(toolCatalog(), null, 2) + '\n');

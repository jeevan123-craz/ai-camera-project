#!/usr/bin/env node
/**
 * Compass & OpenLine Standalone Stdio MCP Bridge
 * Connects any local MCP client (Claude Desktop, Cursor, Antigravity, Windsurf)
 * over standard stdin/stdout JSON-RPC to your live Compass MCP server (/mcp).
 *
 * Usage:
 *   COMPASS_URL=https://ai-receptionist-o2he.onrender.com \
 *   COMPASS_MCP_TOKEN=medguard-secret-key-2026 \
 *   node mcp-server.js
 */

const readline = require('readline');

const BASE_URL = (process.env.COMPASS_URL || 'https://ai-receptionist-o2he.onrender.com').replace(/\/+$/, '');
const MCP_TOKEN = process.env.COMPASS_MCP_TOKEN || process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';

const rl = readline.createInterface({ input: process.stdin, terminal: false });

function writeResponse(obj) {
    if (obj === null || obj === undefined) return;
    process.stdout.write(JSON.stringify(obj) + '\n');
}

rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch (_) {
        writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
    }

    try {
        const res = await fetch(`${BASE_URL}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Authorization': `Bearer ${MCP_TOKEN}`,
            },
            body: JSON.stringify(parsed),
            signal: AbortSignal.timeout(25000),
        });

        if (res.status === 204) return;
        const text = await res.text();
        if (!text.trim()) return;
        let data;
        try {
            data = JSON.parse(text);
        } catch (_) {
            data = {
                jsonrpc: '2.0',
                id: parsed.id ?? null,
                error: { code: -32603, message: `Upstream returned HTTP ${res.status}: ${text.slice(0, 200)}` },
            };
        }
        writeResponse(data);
    } catch (err) {
        if (parsed.id !== undefined) {
            writeResponse({
                jsonrpc: '2.0',
                id: parsed.id,
                error: { code: -32603, message: `Failed to reach ${BASE_URL}/mcp: ${err.message}` },
            });
        }
    }
});

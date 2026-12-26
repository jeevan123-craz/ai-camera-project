/**
 * Compass & OpenLine MCP Server (Model Context Protocol — JSON-RPC 2.0 Streamable HTTP)
 * Allows external AI agents (Claude Desktop, Cursor, Antigravity, custom agents)
 * to inspect the schema format and modify EVERYTHING across Compass and the live
 * OpenLine cellular phone AI (business identity, catalog/products, staff, hours,
 * voice, auto-answer, latency telemetry, call logs, and outbound SIM dialing).
 */

const { PROFILE_FORMAT_SPEC, VALID_VOICES } = require('./businessProfile');

const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = {
    name: 'compass-openline-mcp',
    version: '1.0.0',
};

const MCP_TOOLS = [
    {
        name: 'get_profile_format',
        description:
            'Returns the exact JSON format specification (compass_business_profile_v1) used to configure the Compass + OpenLine AI assistant for any business (e.g. Hardware Shop, Hospital/Clinic, Salon, Restaurant, Service Center). Call this first to know the exact structure.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'get_business_profile',
        description:
            'Reads the currently active business profile, compiled OpenLine voice prompt, and live settings.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'update_business_profile',
        description:
            'Reconfigures the entire Compass + OpenLine AI assistant for any business (or updates specific fields). Automatically persists to Cloudflare KV and pushes live to the OpenLine phone app so the very next call reflects every change.',
        inputSchema: {
            type: 'object',
            properties: {
                replaceAll: {
                    type: 'boolean',
                    description: 'If true, replaces catalog/staff/policies cleanly for a brand-new business instead of carrying over old items.',
                },
                profile: {
                    type: 'object',
                    description: 'Business profile fields matching compass_business_profile_v1 (brandName, businessName, businessType, agentName, agentRole, tagline, greeting, phone, address, hours, languages, voice, autoAnswer, bookingEnabled, bookingLabel, emergencyOrUrgentRule, catalog, staff, policiesAndFaqs, customInstructions).',
                },
            },
            required: ['profile'],
        },
    },
    {
        name: 'upsert_catalog_item',
        description:
            'Adds or updates a single product, service, treatment, or menu item in the business catalog and syncs immediately to OpenLine.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Product or service name' },
                category: { type: 'string', description: 'Category or department' },
                priceOrFee: { type: 'string', description: 'Price, rate, or fee (e.g. "Rs.450" or "$50")' },
                details: { type: 'string', description: 'Specs, brand, stock availability, or notes' },
            },
            required: ['name'],
        },
    },
    {
        name: 'delete_catalog_item',
        description:
            'Deletes a product or service from the business catalog by name (case-insensitive) and syncs immediately to OpenLine.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Exact name of the catalog item to remove' },
            },
            required: ['name'],
        },
    },
    {
        name: 'update_voice_and_auto_answer',
        description:
            'Quickly updates the live OpenLine Gemini voice, auto-answer toggle, and/or opening greeting without modifying the rest of the business profile.',
        inputSchema: {
            type: 'object',
            properties: {
                voice: { type: 'string', enum: VALID_VOICES, description: 'Gemini Live prebuilt voice name' },
                autoAnswer: { type: 'boolean', description: 'Whether OpenLine automatically answers incoming SIM calls' },
                greeting: { type: 'string', description: 'Exact opening sentence the AI speaks when answering' },
            },
        },
    },
    {
        name: 'sync_to_openline',
        description:
            'Forces an immediate sync of the active business profile to the OpenLine cellular gateway.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'get_openline_status',
        description:
            'Checks live OpenLine gateway status, connected SIM phone battery/carrier/audio state, and currently synced phone agent settings.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'get_call_latency',
        description:
            'Retrieves per-call and aggregated latency metrics (avg, p95, min, max, connect, first greeting, tool latency) for a chosen time interval.',
        inputSchema: {
            type: 'object',
            properties: {
                range: {
                    type: 'string',
                    enum: ['1h', '6h', '24h', '7d', '30d', 'all'],
                    description: 'Time window to inspect (default: 24h)',
                },
            },
        },
    },
    {
        name: 'get_recent_calls',
        description:
            'Lists recent SIM phone calls with caller number, duration, transcript turns, token usage, and latency metrics.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Number of calls to return (default: 10)' },
            },
        },
    },
    {
        name: 'place_sim_call',
        description:
            'Places a real outbound SIM call through the paired Android phone on OpenLine.',
        inputSchema: {
            type: 'object',
            properties: {
                phone: { type: 'string', description: 'Destination phone number (e.g. +919876543210)' },
                contactName: { type: 'string', description: 'Optional caller/customer/patient name' },
                mode: { type: 'string', enum: ['ai', 'manual'], description: 'ai (default) or manual' },
            },
            required: ['phone'],
        },
    },
];

const MCP_RESOURCES = [
    {
        uri: 'compass://schema/business-profile',
        name: 'Business Profile JSON Format (compass_business_profile_v1)',
        description: 'Strict JSON format specification that external AI agents populate to reconfigure Compass and OpenLine.',
        mimeType: 'application/json',
    },
    {
        uri: 'compass://config/current',
        name: 'Active Compass + OpenLine Business Profile',
        description: 'Live JSON profile currently active on web receptionist and synced to OpenLine.',
        mimeType: 'application/json',
    },
];

function jsonRpcResult(id, result) {
    return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(id, code, message, data) {
    return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
    };
}

function toolTextResult(obj, isError = false) {
    return {
        content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }],
        ...(isError ? { isError: true } : {}),
    };
}

function createMcpHandler(deps) {
    async function executeTool(name, args = {}) {
        switch (name) {
            case 'get_profile_format':
                return toolTextResult({
                    formatSpec: PROFILE_FORMAT_SPEC,
                    validVoices: VALID_VOICES,
                    note: 'Populate this JSON format with the user business details and pass it to update_business_profile (with replaceAll: true when switching business types).',
                });

            case 'get_business_profile': {
                const profile = deps.getProfile();
                return toolTextResult({
                    profile,
                    compiledOpenLinePrompt: deps.compilePrompt(profile),
                });
            }

            case 'update_business_profile': {
                const incoming = args?.profile;
                if (!incoming || typeof incoming !== 'object') {
                    return toolTextResult({ error: 'Missing required "profile" object.' }, true);
                }
                const replaceAll = Boolean(args.replaceAll);
                const result = await deps.saveAndSyncProfile(incoming, { replaceAll, source: 'MCP Agent' });
                return toolTextResult({
                    ok: true,
                    syncedToOpenLine: result.openlineSync?.ok ?? false,
                    openlineSyncDetail: result.openlineSync,
                    profile: result.profile,
                });
            }

            case 'upsert_catalog_item': {
                const itemName = String(args?.name || '').trim();
                if (!itemName) return toolTextResult({ error: 'Item name is required.' }, true);
                const current = deps.getProfile();
                const list = Array.isArray(current.catalog) ? [...current.catalog] : [];
                const idx = list.findIndex(x => String(x.name || '').toLowerCase() === itemName.toLowerCase());
                const nextItem = {
                    name: itemName,
                    category: String(args.category || (idx >= 0 ? list[idx].category : 'General')).trim(),
                    priceOrFee: String(args.priceOrFee ?? (idx >= 0 ? list[idx].priceOrFee : '')).trim(),
                    details: String(args.details ?? (idx >= 0 ? list[idx].details : '')).trim(),
                };
                if (idx >= 0) list[idx] = nextItem;
                else list.push(nextItem);
                const result = await deps.saveAndSyncProfile({ ...current, catalog: list }, { replaceAll: false, source: 'MCP Agent' });
                return toolTextResult({
                    ok: true,
                    action: idx >= 0 ? 'updated' : 'added',
                    item: nextItem,
                    totalItems: result.profile.catalog.length,
                    syncedToOpenLine: result.openlineSync?.ok ?? false,
                });
            }

            case 'delete_catalog_item': {
                const itemName = String(args?.name || '').trim().toLowerCase();
                if (!itemName) return toolTextResult({ error: 'Item name is required.' }, true);
                const current = deps.getProfile();
                const before = Array.isArray(current.catalog) ? current.catalog : [];
                const after = before.filter(x => String(x.name || '').toLowerCase() !== itemName);
                if (after.length === before.length) {
                    return toolTextResult({ ok: false, error: `No catalog item matched "${args.name}".` }, true);
                }
                const result = await deps.saveAndSyncProfile({ ...current, catalog: after }, { replaceAll: false, source: 'MCP Agent' });
                return toolTextResult({
                    ok: true,
                    removed: args.name,
                    remainingItems: result.profile.catalog.length,
                    syncedToOpenLine: result.openlineSync?.ok ?? false,
                });
            }

            case 'update_voice_and_auto_answer': {
                const current = deps.getProfile();
                const patch = { ...current };
                if (typeof args.voice === 'string' && args.voice.trim()) patch.voice = args.voice.trim();
                if (typeof args.autoAnswer === 'boolean') patch.autoAnswer = args.autoAnswer;
                if (typeof args.greeting === 'string' && args.greeting.trim()) patch.greeting = args.greeting.trim();
                const result = await deps.saveAndSyncProfile(patch, { replaceAll: false, source: 'MCP Agent' });
                return toolTextResult({
                    ok: true,
                    voice: result.profile.voice,
                    autoAnswer: result.profile.autoAnswer,
                    greeting: result.profile.greeting,
                    syncedToOpenLine: result.openlineSync?.ok ?? false,
                });
            }

            case 'sync_to_openline': {
                const current = deps.getProfile();
                const openlineSync = await deps.syncProfileToOpenLine(current);
                return toolTextResult({ ok: openlineSync.ok, openlineSync, businessName: current.businessName });
            }

            case 'get_openline_status': {
                const status = await deps.getOpenLineStatus();
                return toolTextResult(status);
            }

            case 'get_call_latency': {
                const range = String(args?.range || '24h').toLowerCase();
                const data = await deps.getLatencyReport(range);
                return toolTextResult(data);
            }

            case 'get_recent_calls': {
                const limit = Math.max(1, Math.min(50, Number(args?.limit || 10)));
                const calls = deps.getRecentCalls(limit);
                return toolTextResult({ count: calls.length, calls });
            }

            case 'place_sim_call': {
                const phone = String(args?.phone || '').trim();
                if (!phone) return toolTextResult({ error: 'phone is required.' }, true);
                const res = await deps.placeSimCall({
                    phone,
                    patientName: String(args?.contactName || '').trim(),
                    mode: args?.mode === 'manual' ? 'manual' : 'ai',
                });
                return toolTextResult(res, !res.success);
            }

            default:
                throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
        }
    }

    async function handleRpcMessage(msg) {
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
            return jsonRpcError(msg?.id, -32600, 'Invalid JSON-RPC 2.0 request');
        }
        const { id, method, params } = msg;

        // Notifications (no id) require no response body
        if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
            return null;
        }

        try {
            switch (method) {
                case 'initialize':
                    return jsonRpcResult(id, {
                        protocolVersion: PROTOCOL_VERSION,
                        capabilities: {
                            tools: { listChanged: false },
                            resources: { subscribe: false, listChanged: false },
                        },
                        serverInfo: SERVER_INFO,
                    });

                case 'ping':
                    return jsonRpcResult(id, {});

                case 'tools/list':
                    return jsonRpcResult(id, { tools: MCP_TOOLS });

                case 'tools/call': {
                    const toolName = params?.name;
                    const toolArgs = params?.arguments || {};
                    if (!toolName) return jsonRpcError(id, -32602, 'Missing params.name');
                    const result = await executeTool(toolName, toolArgs);
                    return jsonRpcResult(id, result);
                }

                case 'resources/list':
                    return jsonRpcResult(id, { resources: MCP_RESOURCES });

                case 'resources/read': {
                    const uri = params?.uri;
                    if (uri === 'compass://schema/business-profile') {
                        return jsonRpcResult(id, {
                            contents: [{
                                uri,
                                mimeType: 'application/json',
                                text: JSON.stringify(PROFILE_FORMAT_SPEC, null, 2),
                            }],
                        });
                    }
                    if (uri === 'compass://config/current') {
                        return jsonRpcResult(id, {
                            contents: [{
                                uri,
                                mimeType: 'application/json',
                                text: JSON.stringify(deps.getProfile(), null, 2),
                            }],
                        });
                    }
                    return jsonRpcError(id, -32002, `Unknown resource URI: ${uri}`);
                }

                default:
                    return jsonRpcError(id, -32601, `Method not found: ${method}`);
            }
        } catch (err) {
            return jsonRpcError(id, err.code || -32603, err.message || 'Internal MCP error');
        }
    }

    return {
        PROTOCOL_VERSION,
        SERVER_INFO,
        MCP_TOOLS,
        MCP_RESOURCES,
        handleRpcMessage,
    };
}

module.exports = { createMcpHandler, MCP_TOOLS, MCP_RESOURCES, PROTOCOL_VERSION, SERVER_INFO };

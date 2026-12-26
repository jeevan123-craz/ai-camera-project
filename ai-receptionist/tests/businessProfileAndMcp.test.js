const test = require('node:test');
const assert = require('node:assert/strict');
const bp = require('../businessProfile');
const { createMcpHandler } = require('../mcpHandler');

test('extractJsonFromText parses fenced JSON returned by external AI agents', () => {
    const raw = 'Here is your config:\n```json\n{"brandName":"Sri Murugan","businessName":"Sri Murugan Hardware","businessType":"Hardware Shop","agentName":"Kavi","catalog":[{"name":"Asian Paints 4L","category":"Paints","priceOrFee":"Rs.1250","details":"In stock"}]}\n```';
    const parsed = bp.extractJsonFromText(raw);
    assert.equal(parsed.businessType, 'Hardware Shop');
    assert.equal(parsed.catalog.length, 1);
    assert.equal(parsed.catalog[0].priceOrFee, 'Rs.1250');
});

test('compileOpenLinePrompt produces clean [CUSTOM_PERSONA] without clinic remnants for non-medical businesses', () => {
    const hw = bp.normalizeProfile({
        brandName: 'Sri Murugan',
        businessName: 'Sri Murugan Hardware & Electricals',
        businessType: 'Hardware Shop',
        agentName: 'Kavi',
        agentRole: 'Hardware Store Assistant',
        greeting: 'Vanakkam! Sri Murugan Hardware, Kavi pesuren — enna material venum?',
        hours: 'Mon-Sat 8:30 AM - 9:00 PM',
        address: '45 Anna Salai, Chennai',
        voice: 'Puck',
        autoAnswer: true,
        catalog: [
            { name: 'Finolex 1.5mm Wire', category: 'Electrical', priceOrFee: 'Rs.1450 / coil', details: 'FR grade copper' },
            { name: 'PVC Pipe 1 inch', category: 'Plumbing', priceOrFee: 'Rs.180 / length', details: 'Ashirvad & Finolex' },
        ],
        staff: [{ name: 'Ravi', role: 'Electrical Counter', availability: '9 AM - 8 PM' }],
        policiesAndFaqs: ['Same-day delivery within 5 km for orders above Rs.2000.'],
    }, { ...bp.DEFAULT_PROFILE, catalog: [], staff: [], policiesAndFaqs: [], emergencyOrUrgentRule: '', customInstructions: '' });

    assert.equal(bp.isMedicalProfile(hw), false);
    const compiled = bp.compileOpenLinePrompt(hw);
    assert.ok(compiled.startsWith('[CUSTOM_PERSONA]'));
    assert.match(compiled, /Sri Murugan Hardware & Electricals/);
    assert.match(compiled, /Finolex 1\.5mm Wire/);
    assert.match(compiled, /Rs\.1450 \/ coil/);
    assert.doesNotMatch(compiled, /Dr\.\s*K\.I\.\s*Joseph/);
    assert.doesNotMatch(compiled, /Compass Health Clinic/);
});

test('MCP handler supports initialize, tools/list, resources/read, and live business profile modification', async () => {
    let active = { ...bp.DEFAULT_PROFILE };
    let syncedCount = 0;

    const mcp = createMcpHandler({
        getProfile: () => active,
        compilePrompt: (p) => bp.compileOpenLinePrompt(p),
        saveAndSyncProfile: async (incoming, opts) => {
            const base = opts.replaceAll ? { ...bp.DEFAULT_PROFILE, catalog: [], staff: [], policiesAndFaqs: [] } : active;
            active = bp.normalizeProfile(incoming, base);
            syncedCount++;
            return { profile: active, openlineSync: { ok: true } };
        },
        syncProfileToOpenLine: async () => ({ ok: true }),
        getOpenLineStatus: async () => ({ online: true }),
        getLatencyReport: async (range) => ({ summary: { range, avgLatencyMs: 320 }, trend: [], calls: [] }),
        getRecentCalls: () => [],
        placeSimCall: async () => ({ success: true }),
    });

    const init = await mcp.handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.serverInfo.name, 'compass-openline-mcp');

    const toolsRes = await mcp.handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.ok(toolsRes.result.tools.length >= 11);

    const schemaRes = await mcp.handleRpcMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'compass://schema/business-profile' },
    });
    const schemaJson = JSON.parse(schemaRes.result.contents[0].text);
    assert.equal(schemaJson.schemaVersion, 'compass_business_profile_v1');

    const updateRes = await mcp.handleRpcMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
            name: 'update_business_profile',
            arguments: {
                replaceAll: true,
                profile: {
                    brandName: 'Metro Hardware',
                    businessName: 'Metro Hardware Store',
                    businessType: 'Hardware Shop',
                    agentName: 'Arjun',
                    voice: 'Fenrir',
                    catalog: [{ name: 'Bosch Drill 13mm', category: 'Power Tools', priceOrFee: 'Rs.3999', details: '1 year warranty' }],
                },
            },
        },
    });
    const updatePayload = JSON.parse(updateRes.result.content[0].text);
    assert.equal(updatePayload.ok, true);
    assert.equal(updatePayload.syncedToOpenLine, true);
    assert.equal(active.businessName, 'Metro Hardware Store');
    assert.equal(active.voice, 'Fenrir');
    assert.equal(syncedCount, 1);

    const upsertRes = await mcp.handleRpcMessage({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
            name: 'upsert_catalog_item',
            arguments: { name: 'Hammer 500g', category: 'Hand Tools', priceOrFee: 'Rs.250', details: 'Steel handle' },
        },
    });
    assert.equal(JSON.parse(upsertRes.result.content[0].text).totalItems, 2);

    const delRes = await mcp.handleRpcMessage({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'delete_catalog_item', arguments: { name: 'Hammer 500g' } },
    });
    assert.equal(JSON.parse(delRes.result.content[0].text).remainingItems, 1);
});

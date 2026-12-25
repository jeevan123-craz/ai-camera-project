/**
 * Persistent cloud storage client backed by Cloudflare Workers + KV.
 * Keeps call recordings (WAV + metadata + transcript) and Google OAuth tokens
 * permanently across Render ephemeral-disk restarts and deploys.
 */

function getConfig() {
    const url = (process.env.CLOUD_STORAGE_URL || '').trim().replace(/\/+$/, '');
    const token = (process.env.CLOUD_STORAGE_TOKEN || '').trim();
    if (!url || !token) return null;
    return { url, token };
}

function isEnabled() {
    return Boolean(getConfig());
}

async function request(pathname, { method = 'GET', body, contentType, timeoutMs = 15000 } = {}) {
    const cfg = getConfig();
    if (!cfg) return null;
    const headers = { Authorization: `Bearer ${cfg.token}` };
    if (contentType) headers['Content-Type'] = contentType;
    return fetch(`${cfg.url}${pathname}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
    });
}

async function uploadRecordingMeta(recording) {
    if (!recording?.id || !isEnabled()) return false;
    try {
        const res = await request(`/v1/recordings/${encodeURIComponent(recording.id)}/meta`, {
            method: 'PUT',
            contentType: 'application/json',
            body: JSON.stringify(recording),
            timeoutMs: 12000,
        });
        return Boolean(res && res.ok);
    } catch (err) {
        console.warn(`[CloudStorage] Meta upload failed for ${recording.id}:`, err.message);
        return false;
    }
}

async function uploadRecordingAudio(id, wavBuffer) {
    if (!id || !wavBuffer || wavBuffer.length <= 44 || !isEnabled()) return false;
    try {
        const res = await request(`/v1/recordings/${encodeURIComponent(id)}/audio`, {
            method: 'PUT',
            contentType: 'audio/wav',
            body: wavBuffer,
            timeoutMs: 30000,
        });
        if (!res || !res.ok) {
            const text = res ? await res.text().catch(() => '') : 'no response';
            console.warn(`[CloudStorage] Audio upload failed for ${id}: ${res?.status} ${text}`);
            return false;
        }
        return true;
    } catch (err) {
        console.warn(`[CloudStorage] Audio upload error for ${id}:`, err.message);
        return false;
    }
}

async function listRecordings() {
    if (!isEnabled()) return [];
    try {
        const res = await request('/v1/recordings', { method: 'GET', timeoutMs: 12000 });
        if (!res || !res.ok) return [];
        const data = await res.json();
        return Array.isArray(data.recordings) ? data.recordings : [];
    } catch (err) {
        console.warn('[CloudStorage] List recordings failed:', err.message);
        return [];
    }
}

async function downloadRecordingAudio(id) {
    if (!id || !isEnabled()) return null;
    try {
        const res = await request(`/v1/recordings/${encodeURIComponent(id)}/audio`, {
            method: 'GET',
            timeoutMs: 30000,
        });
        if (!res || !res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        return buf.length > 44 ? buf : null;
    } catch (err) {
        console.warn(`[CloudStorage] Audio download failed for ${id}:`, err.message);
        return null;
    }
}

async function saveGoogleToken(tokens) {
    if (!tokens || !isEnabled()) return false;
    try {
        const res = await request('/v1/kv/google_token', {
            method: 'PUT',
            contentType: 'application/json',
            body: JSON.stringify(tokens),
            timeoutMs: 10000,
        });
        return Boolean(res && res.ok);
    } catch (err) {
        console.warn('[CloudStorage] Google token backup failed:', err.message);
        return false;
    }
}

async function loadGoogleToken() {
    if (!isEnabled()) return null;
    try {
        const res = await request('/v1/kv/google_token', { method: 'GET', timeoutMs: 10000 });
        if (!res || !res.ok) return null;
        const data = await res.json();
        return data?.found && data.tokens ? data.tokens : null;
    } catch (err) {
        console.warn('[CloudStorage] Google token restore failed:', err.message);
        return null;
    }
}

module.exports = {
    isEnabled,
    uploadRecordingMeta,
    uploadRecordingAudio,
    listRecordings,
    downloadRecordingAudio,
    saveGoogleToken,
    loadGoogleToken,
};

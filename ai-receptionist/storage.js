const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'receptionist.db'));
db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS prescriptions (
        patient_key TEXT NOT NULL,
        appointment_date TEXT NOT NULL,
        prescribed_at TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (patient_key, appointment_date)
    );
    CREATE TABLE IF NOT EXISTS call_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS retry_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_error TEXT,
        next_retry_at TEXT
    );
    CREATE TABLE IF NOT EXISTS notification_history (
        event_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        PRIMARY KEY(event_id, kind)
    );
    CREATE TABLE IF NOT EXISTS voice_recordings (
        id TEXT PRIMARY KEY,
        call_id TEXT UNIQUE,
        direction TEXT NOT NULL DEFAULT 'outgoing',
        patient_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        doctor_name TEXT,
        time_label TEXT,
        reason TEXT,
        provider TEXT,
        status TEXT NOT NULL DEFAULT 'Recording',
        duration_sec REAL NOT NULL DEFAULT 0,
        audio_bytes INTEGER NOT NULL DEFAULT 0,
        transcript TEXT,
        timestamp TEXT NOT NULL,
        audio_blob BLOB
    );
    CREATE TABLE IF NOT EXISTS admin_users (
        email TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        password_hash TEXT,
        salt TEXT,
        auth_method TEXT NOT NULL DEFAULT 'email',
        google_id TEXT,
        picture TEXT,
        verified INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_login_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
`);

// Migrate existing databases created before next_retry_at or token_usage existed.
const retryColumns = db.prepare('PRAGMA table_info(retry_jobs)').all();
if (!retryColumns.some(col => col.name === 'next_retry_at')) {
    db.exec('ALTER TABLE retry_jobs ADD COLUMN next_retry_at TEXT');
}
const recColumns = db.prepare('PRAGMA table_info(voice_recordings)').all();
if (!recColumns.some(col => col.name === 'token_usage')) {
    db.exec('ALTER TABLE voice_recordings ADD COLUMN token_usage TEXT');
}

const legacyPrescriptions = process.env.LEGACY_PRESCRIPTIONS_PATH !== undefined
    ? process.env.LEGACY_PRESCRIPTIONS_PATH
    : path.join(__dirname, 'prescriptions.json');
if (legacyPrescriptions && fs.existsSync(legacyPrescriptions)) {
    try {
        const items = JSON.parse(fs.readFileSync(legacyPrescriptions, 'utf8'));
        if (Array.isArray(items)) {
            const insertLegacy = db.prepare(`INSERT OR IGNORE INTO prescriptions(patient_key, appointment_date, prescribed_at, body)
                VALUES (?, ?, ?, ?)`);
            for (const item of items) {
                if (!item?.patientName || !item?.appointmentDate) continue;
                const prescribedAt = item.prescribedAt || new Date().toISOString();
                insertLegacy.run(item.patientName.trim().toLowerCase(), item.appointmentDate, prescribedAt, JSON.stringify({ ...item, prescribedAt }));
            }
        }
    } catch (error) {
        console.error('Could not migrate legacy prescriptions.json:', error.message);
    }
}

function upsertPrescription(item) {
    if (!item?.patientName || !item?.appointmentDate) throw new Error('Prescription needs patientName and appointmentDate.');
    const prescribedAt = item.prescribedAt || new Date().toISOString();
    db.prepare(`INSERT INTO prescriptions(patient_key, appointment_date, prescribed_at, body)
        VALUES (?, ?, ?, ?) ON CONFLICT(patient_key, appointment_date) DO UPDATE SET
        prescribed_at=excluded.prescribed_at, body=excluded.body`)
        .run(item.patientName.trim().toLowerCase(), item.appointmentDate, prescribedAt, JSON.stringify({ ...item, prescribedAt }));
}

function findPrescription(name) {
    const normalized = String(name || '').trim().toLowerCase();
    if (!normalized) return null;
    const escaped = normalized.replace(/[\\%_]/g, '\\$&');
    const row = db.prepare(`SELECT body FROM prescriptions WHERE patient_key LIKE ? ESCAPE '\\' ORDER BY prescribed_at DESC LIMIT 1`)
        .get(`%${escaped}%`);
    return row ? JSON.parse(row.body) : null;
}

function addLog(log) {
    db.prepare('INSERT INTO call_logs(timestamp, body) VALUES (?, ?)').run(log.timestamp, JSON.stringify(log));
    db.prepare('DELETE FROM call_logs WHERE id NOT IN (SELECT id FROM call_logs ORDER BY id DESC LIMIT 5000)').run();
}

function getLogs(limit = 100) {
    return db.prepare('SELECT body FROM call_logs ORDER BY id DESC LIMIT ?').all(limit).map(row => JSON.parse(row.body));
}

function enqueue(type, payload) {
    db.prepare('INSERT INTO retry_jobs(type, body, created_at) VALUES (?, ?, ?)')
        .run(type, JSON.stringify(payload), new Date().toISOString());
}

function pendingJobs(limit = 25, { dueOnly = false } = {}) {
    if (dueOnly) {
        return db.prepare(`SELECT id, type, body, attempts FROM retry_jobs
            WHERE attempts < 12 AND (next_retry_at IS NULL OR next_retry_at <= ?)
            ORDER BY id LIMIT ?`)
            .all(new Date().toISOString(), limit)
            .map(row => ({ ...row, body: JSON.parse(row.body) }));
    }
    return db.prepare('SELECT id, type, body, attempts FROM retry_jobs WHERE attempts < 12 ORDER BY id LIMIT ?')
        .all(limit).map(row => ({ ...row, body: JSON.parse(row.body) }));
}

function completeJob(id) { db.prepare('DELETE FROM retry_jobs WHERE id = ?').run(id); }

function failJob(id, error) {
    const row = db.prepare('SELECT attempts FROM retry_jobs WHERE id = ?').get(id);
    const currentAttempts = row ? row.attempts : 0;
    const backoffMinutes = Math.min(60, 2 ** Math.min(currentAttempts, 6));
    const nextRetryAt = new Date(Date.now() + backoffMinutes * 60_000).toISOString();
    db.prepare('UPDATE retry_jobs SET attempts=attempts+1, last_error=?, next_retry_at=? WHERE id=?')
        .run(String(error).slice(0, 500), nextRetryAt, id);
}

function claimNotification(eventId, kind) {
    return Number(db.prepare('INSERT OR IGNORE INTO notification_history(event_id, kind, sent_at) VALUES (?, ?, ?)')
        .run(eventId, kind, new Date().toISOString()).changes) === 1;
}

function mapRecordingRow(row) {
    if (!row) return null;
    let transcript = [];
    if (row.transcript) {
        try {
            const parsed = JSON.parse(row.transcript);
            if (Array.isArray(parsed)) transcript = parsed;
        } catch (_) {}
    }
    let tokenUsage = null;
    if (row.token_usage) {
        try {
            const parsed = JSON.parse(row.token_usage);
            if (parsed && typeof parsed === 'object') tokenUsage = parsed;
        } catch (_) {}
    }
    const audioBytes = Number(row.audio_bytes || 0);
    return {
        id: row.id,
        callId: row.call_id || null,
        direction: row.direction || 'outgoing',
        patientName: row.patient_name || 'Caller',
        phone: row.phone || 'Unknown',
        doctorName: row.doctor_name || '',
        time: row.time_label || '',
        reason: row.reason || '',
        provider: row.provider || 'Cellular SIM · Gemini Live',
        status: row.status || 'Completed',
        durationSec: Number(row.duration_sec || 0),
        audioBytes,
        audioUrl: audioBytes > 44 ? `/api/recordings/${encodeURIComponent(row.id)}/audio` : null,
        transcript,
        tokenUsage,
        timestamp: row.timestamp,
    };
}

function upsertRecording(rec) {
    const id = rec.id;
    if (!id) throw new Error('Recording requires an id.');
    const transcriptJson = rec.transcript !== undefined
        ? (typeof rec.transcript === 'string' ? rec.transcript : JSON.stringify(rec.transcript))
        : null;
    const tokenUsageJson = rec.tokenUsage !== undefined && rec.tokenUsage !== null
        ? (typeof rec.tokenUsage === 'string' ? rec.tokenUsage : JSON.stringify(rec.tokenUsage))
        : null;
    db.prepare(`
        INSERT INTO voice_recordings (
            id, call_id, direction, patient_name, phone, doctor_name, time_label,
            reason, provider, status, duration_sec, audio_bytes, transcript, token_usage, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            call_id = COALESCE(excluded.call_id, voice_recordings.call_id),
            direction = COALESCE(excluded.direction, voice_recordings.direction),
            patient_name = COALESCE(excluded.patient_name, voice_recordings.patient_name),
            phone = COALESCE(excluded.phone, voice_recordings.phone),
            doctor_name = COALESCE(excluded.doctor_name, voice_recordings.doctor_name),
            time_label = COALESCE(excluded.time_label, voice_recordings.time_label),
            reason = COALESCE(excluded.reason, voice_recordings.reason),
            provider = COALESCE(excluded.provider, voice_recordings.provider),
            status = excluded.status,
            duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE voice_recordings.duration_sec END,
            audio_bytes = CASE WHEN excluded.audio_bytes > 0 THEN excluded.audio_bytes ELSE voice_recordings.audio_bytes END,
            transcript = COALESCE(excluded.transcript, voice_recordings.transcript),
            token_usage = COALESCE(excluded.token_usage, voice_recordings.token_usage)
    `).run(
        id,
        rec.callId || null,
        rec.direction || 'outgoing',
        rec.patientName || 'Caller',
        rec.phone || 'Unknown',
        rec.doctorName || null,
        rec.time || null,
        rec.reason || null,
        rec.provider || 'Cellular SIM · Gemini Live',
        rec.status || 'Recording',
        Number(rec.durationSec || 0),
        Number(rec.audioBytes || 0),
        transcriptJson,
        tokenUsageJson,
        rec.timestamp || new Date().toISOString()
    );
    // Retain the 50 newest recordings so SQLite stays compact on cloud containers
    db.prepare(`
        DELETE FROM voice_recordings
        WHERE id NOT IN (SELECT id FROM voice_recordings ORDER BY timestamp DESC LIMIT 50)
    `).run();
    return getRecordingById(id);
}

function saveRecordingAudio(id, wavBuffer, { durationSec = 0, status = 'Completed', transcript } = {}) {
    const buf = wavBuffer && wavBuffer.length > 44 ? Buffer.from(wavBuffer) : null;
    const bytes = buf ? buf.length : 0;
    const transcriptJson = transcript !== undefined ? JSON.stringify(transcript) : null;
    db.prepare(`
        UPDATE voice_recordings
        SET audio_blob = ?, audio_bytes = ?, duration_sec = ?, status = ?,
            transcript = COALESCE(?, transcript)
        WHERE id = ?
    `).run(buf, bytes, Number(durationSec || 0), status, transcriptJson, id);
    return getRecordingById(id);
}

function updateRecordingTranscript(callIdOrId, transcript, tokenUsage) {
    const transcriptJson = JSON.stringify(Array.isArray(transcript) ? transcript : []);
    const tokenUsageJson = tokenUsage && typeof tokenUsage === 'object' ? JSON.stringify(tokenUsage) : null;
    db.prepare(`
        UPDATE voice_recordings
        SET transcript = ?, token_usage = COALESCE(?, token_usage)
        WHERE call_id = ? OR id = ?
    `).run(transcriptJson, tokenUsageJson, callIdOrId, callIdOrId);
}

function updateRecordingUsage(callIdOrId, tokenUsage) {
    if (!tokenUsage || typeof tokenUsage !== 'object') return;
    db.prepare(`
        UPDATE voice_recordings
        SET token_usage = ?
        WHERE call_id = ? OR id = ?
    `).run(JSON.stringify(tokenUsage), callIdOrId, callIdOrId);
}

function getRecordingById(id) {
    const row = db.prepare(`
        SELECT id, call_id, direction, patient_name, phone, doctor_name, time_label,
               reason, provider, status, duration_sec, audio_bytes, transcript, token_usage, timestamp
        FROM voice_recordings WHERE id = ?
    `).get(id);
    return mapRecordingRow(row);
}

function getRecordingByCallId(callId) {
    if (!callId) return null;
    const row = db.prepare(`
        SELECT id, call_id, direction, patient_name, phone, doctor_name, time_label,
               reason, provider, status, duration_sec, audio_bytes, transcript, token_usage, timestamp
        FROM voice_recordings WHERE call_id = ?
    `).get(callId);
    return mapRecordingRow(row);
}

function getRecordings(limit = 50) {
    const rows = db.prepare(`
        SELECT id, call_id, direction, patient_name, phone, doctor_name, time_label,
               reason, provider, status, duration_sec, audio_bytes, transcript, token_usage, timestamp
        FROM voice_recordings ORDER BY timestamp DESC LIMIT ?
    `).all(limit);
    return rows.map(mapRecordingRow);
}

function getRecordingAudio(id) {
    const row = db.prepare(`
        SELECT id, audio_blob, audio_bytes FROM voice_recordings WHERE id = ?
    `).get(id);
    if (!row || !row.audio_blob) return null;
    return {
        id: row.id,
        audioBlob: Buffer.from(row.audio_blob),
        audioBytes: Number(row.audio_bytes || row.audio_blob.length),
    };
}

function deleteRecording(id) {
    return Number(db.prepare('DELETE FROM voice_recordings WHERE id = ?').run(id).changes) > 0;
}

function upsertAdminUser(u) {
    const email = String(u?.email || '').trim().toLowerCase();
    if (!email) throw new Error('Admin user requires an email.');
    const now = new Date().toISOString();
    db.prepare(`
        INSERT INTO admin_users (email, name, password_hash, salt, auth_method, google_id, picture, verified, created_at, last_login_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(email) DO UPDATE SET
            name = COALESCE(NULLIF(excluded.name, ''), admin_users.name),
            password_hash = COALESCE(excluded.password_hash, admin_users.password_hash),
            salt = COALESCE(excluded.salt, admin_users.salt),
            auth_method = excluded.auth_method,
            google_id = COALESCE(excluded.google_id, admin_users.google_id),
            picture = COALESCE(excluded.picture, admin_users.picture),
            verified = MAX(admin_users.verified, excluded.verified),
            last_login_at = excluded.last_login_at
    `).run(
        email,
        String(u.name || email.split('@')[0]),
        u.passwordHash || null,
        u.salt || null,
        u.authMethod || 'email',
        u.googleId || null,
        u.picture || null,
        u.verified === false ? 0 : 1,
        u.createdAt || now,
        u.lastLoginAt || now
    );
    return findAdminUserByEmail(email);
}

function findAdminUserByEmail(email) {
    const key = String(email || '').trim().toLowerCase();
    if (!key) return null;
    const row = db.prepare('SELECT * FROM admin_users WHERE email = ?').get(key);
    if (!row) return null;
    return {
        email: row.email,
        name: row.name,
        passwordHash: row.password_hash || null,
        salt: row.salt || null,
        authMethod: row.auth_method || 'email',
        googleId: row.google_id || null,
        picture: row.picture || null,
        verified: Boolean(row.verified),
        createdAt: row.created_at,
        lastLoginAt: row.last_login_at,
    };
}

function listAdminUsers() {
    return db.prepare('SELECT * FROM admin_users ORDER BY last_login_at DESC').all().map(row => ({
        email: row.email,
        name: row.name,
        passwordHash: row.password_hash || null,
        salt: row.salt || null,
        authMethod: row.auth_method || 'email',
        googleId: row.google_id || null,
        picture: row.picture || null,
        verified: Boolean(row.verified),
        createdAt: row.created_at,
        lastLoginAt: row.last_login_at,
    }));
}

function getSetting(key) {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(String(key));
    if (!row) return null;
    try {
        return JSON.parse(row.value);
    } catch (_) {
        return row.value;
    }
}

function setSetting(key, value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    db.prepare(`
        INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(key), serialized, new Date().toISOString());
    return value;
}

function close() { db.close(); }

module.exports = {
    upsertPrescription,
    findPrescription,
    addLog,
    getLogs,
    enqueue,
    pendingJobs,
    completeJob,
    failJob,
    claimNotification,
    upsertRecording,
    saveRecordingAudio,
    updateRecordingTranscript,
    updateRecordingUsage,
    getRecordingById,
    getRecordingByCallId,
    getRecordings,
    getRecordingAudio,
    deleteRecording,
    upsertAdminUser,
    findAdminUserByEmail,
    listAdminUsers,
    getSetting,
    setSetting,
    close,
};

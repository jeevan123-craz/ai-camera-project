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
`);

// Migrate existing databases created before next_retry_at existed.
const retryColumns = db.prepare('PRAGMA table_info(retry_jobs)').all();
if (!retryColumns.some(col => col.name === 'next_retry_at')) {
    db.exec('ALTER TABLE retry_jobs ADD COLUMN next_retry_at TEXT');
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

function close() { db.close(); }

module.exports = { upsertPrescription, findPrescription, addLog, getLogs, enqueue, pendingJobs, completeJob, failJob, claimNotification, close };

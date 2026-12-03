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
        last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS notification_history (
        event_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        PRIMARY KEY(event_id, kind)
    );
`);

const legacyPrescriptions = path.join(__dirname, 'prescriptions.json');
if (fs.existsSync(legacyPrescriptions)) {
    try {
        const items = JSON.parse(fs.readFileSync(legacyPrescriptions, 'utf8'));
        if (Array.isArray(items)) for (const item of items) upsertPrescription(item);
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
    const row = db.prepare(`SELECT body FROM prescriptions WHERE patient_key LIKE ? ORDER BY prescribed_at DESC LIMIT 1`)
        .get(`%${String(name).trim().toLowerCase()}%`);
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

function pendingJobs(limit = 25) {
    return db.prepare('SELECT id, type, body, attempts FROM retry_jobs WHERE attempts < 12 ORDER BY id LIMIT ?')
        .all(limit).map(row => ({ ...row, body: JSON.parse(row.body) }));
}

function completeJob(id) { db.prepare('DELETE FROM retry_jobs WHERE id = ?').run(id); }
function failJob(id, error) {
    db.prepare('UPDATE retry_jobs SET attempts=attempts+1, last_error=? WHERE id=?').run(String(error).slice(0, 500), id);
}
function claimNotification(eventId, kind) {
    return Number(db.prepare('INSERT OR IGNORE INTO notification_history(event_id, kind, sent_at) VALUES (?, ?, ?)')
        .run(eventId, kind, new Date().toISOString()).changes) === 1;
}
function close() { db.close(); }

module.exports = { upsertPrescription, findPrescription, addLog, getLogs, enqueue, pendingJobs, completeJob, failJob, claimNotification, close };

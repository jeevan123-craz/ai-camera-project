const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'receptionist-storage-'));
const legacyFile = path.join(dataDir, 'legacy-prescriptions.json');
fs.writeFileSync(legacyFile, JSON.stringify([
    {
        patientName: 'Legacy Patient',
        appointmentDate: '2026-12-01',
        diagnosis: 'From Legacy JSON',
        prescribedAt: '2026-12-01T10:00:00.000Z',
    },
]));

process.env.DATA_DIR = dataDir;
process.env.LEGACY_PRESCRIPTIONS_PATH = legacyFile;
const storage = require('../storage');

after(() => {
    storage.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

test('prescriptions are upserted and can be retrieved by a partial patient name', () => {
    storage.upsertPrescription({ patientName: 'Test Patient', appointmentDate: '2026-12-04', diagnosis: 'Initial' });
    storage.upsertPrescription({ patientName: 'Test Patient', appointmentDate: '2026-12-04', diagnosis: 'Updated' });
    assert.equal(storage.findPrescription('test pat').diagnosis, 'Updated');
});

test('prescription search escapes SQL LIKE wildcards', () => {
    assert.equal(storage.findPrescription('%'), null);
    assert.equal(storage.findPrescription('____'), null);
});

test('legacy prescriptions import without overwriting newer SQLite records', () => {
    assert.equal(storage.findPrescription('Legacy Patient').diagnosis, 'From Legacy JSON');
    storage.upsertPrescription({
        patientName: 'Legacy Patient',
        appointmentDate: '2026-12-01',
        diagnosis: 'Updated in SQLite',
    });

    // Simulate a fresh module load against the same SQLite DB and legacy JSON file.
    delete require.cache[require.resolve('../storage')];
    const reloaded = require('../storage');
    assert.equal(reloaded.findPrescription('Legacy Patient').diagnosis, 'Updated in SQLite');
    reloaded.close();
});

test('call history survives reads and remains newest first', () => {
    storage.addLog({ source: 'test', text: 'older', timestamp: '2026-12-01T00:00:00.000Z' });
    storage.addLog({ source: 'test', text: 'newer', timestamp: '2026-12-02T00:00:00.000Z' });
    assert.deepEqual(storage.getLogs(2).map(log => log.text), ['newer', 'older']);
});

test('failed follow-up actions are kept for retry with backoff and removed after success', () => {
    storage.enqueue('appointment_sheet', { args: ['Test Patient'] });
    const [job] = storage.pendingJobs(25, { dueOnly: true });
    assert.equal(job.type, 'appointment_sheet');
    assert.deepEqual(job.body.args, ['Test Patient']);

    storage.failJob(job.id, 'temporary provider error');
    assert.equal(storage.pendingJobs()[0].attempts, 1);
    assert.equal(storage.pendingJobs(25, { dueOnly: true }).length, 0);

    storage.completeJob(job.id);
    assert.equal(storage.pendingJobs().length, 0);
});

test('reminder keys can only be claimed once', () => {
    assert.equal(storage.claimNotification('event-1', 'reminder_24h'), true);
    assert.equal(storage.claimNotification('event-1', 'reminder_24h'), false);
});

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'receptionist-storage-'));
process.env.DATA_DIR = dataDir;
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

test('call history survives reads and remains newest first', () => {
    storage.addLog({ source: 'test', text: 'older', timestamp: '2026-12-01T00:00:00.000Z' });
    storage.addLog({ source: 'test', text: 'newer', timestamp: '2026-12-02T00:00:00.000Z' });
    assert.deepEqual(storage.getLogs(2).map(log => log.text), ['newer', 'older']);
});

test('failed follow-up actions are kept for retry and removed after success', () => {
    storage.enqueue('appointment_sheet', { args: ['Test Patient'] });
    const [job] = storage.pendingJobs();
    assert.equal(job.type, 'appointment_sheet');
    assert.deepEqual(job.body.args, ['Test Patient']);
    storage.failJob(job.id, 'temporary provider error');
    assert.equal(storage.pendingJobs()[0].attempts, 1);
    storage.completeJob(job.id);
    assert.equal(storage.pendingJobs().length, 0);
});

test('reminder keys can only be claimed once', () => {
    assert.equal(storage.claimNotification('event-1', 'reminder_24h'), true);
    assert.equal(storage.claimNotification('event-1', 'reminder_24h'), false);
});

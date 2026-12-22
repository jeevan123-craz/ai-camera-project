const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    DualTrackPcmRecorder,
    verifyOpenlineSignature,
    CHANNEL_REMOTE,
    CHANNEL_AGENT,
} = require('../callAudio');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'receptionist-recordings-'));
process.env.DATA_DIR = dataDir;
process.env.LEGACY_PRESCRIPTIONS_PATH = '';
delete require.cache[require.resolve('../storage')];
const storage = require('../storage');

after(() => {
    storage.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

function makePcm(samples) {
    const buf = Buffer.alloc(samples.length * 2);
    samples.forEach((v, i) => buf.writeInt16LE(v, i * 2));
    return buf;
}

test('DualTrackPcmRecorder mixes remote and agent channels on one synchronized timeline with saturation', () => {
    const rec = new DualTrackPcmRecorder(16000);
    const t0 = 10000;

    // 4 samples of caller audio + 4 samples of simultaneous agent audio at t=0
    rec.pushFrame(CHANNEL_REMOTE, makePcm([1000, 20000, -25000, 500]), t0);
    rec.pushFrame(CHANNEL_AGENT, makePcm([500, 20000, -20000, -500]), t0);

    const { wavBuffer, pcmBytes, durationSec } = rec.buildWav();
    assert.equal(wavBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavBuffer.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(pcmBytes, 8); // 4 mixed samples (NOT 8 concatenated samples!)
    assert.equal(wavBuffer.length, 44 + 8);
    assert.equal(durationSec, 0);

    // Check saturated mixed PCM values right after 44-byte WAV header
    assert.equal(wavBuffer.readInt16LE(44), 1500);
    assert.equal(wavBuffer.readInt16LE(46), 32767);  // saturated positive clamp
    assert.equal(wavBuffer.readInt16LE(48), -32768); // saturated negative clamp
    assert.equal(wavBuffer.readInt16LE(50), 0);
});

test('DualTrackPcmRecorder preserves silence gaps and trims unplayed agent audio on barge-in clear', () => {
    const rec = new DualTrackPcmRecorder(16000);
    const t0 = 50000;

    // Agent sends 1 second of audio in a burst at t=0 (16000 samples)
    const burst = Buffer.alloc(16000 * 2);
    for (let i = 0; i < 16000; i++) burst.writeInt16LE(1234, i * 2);
    rec.pushFrame(CHANNEL_AGENT, burst, t0);

    // Caller interrupts at t = +250ms (4000 samples elapsed) -> clear trims remaining 750ms
    rec.clearAgent(t0 + 250);
    const { pcmBytes, durationSec } = rec.buildWav();
    assert.equal(pcmBytes, 4000 * 2);
    assert.equal(durationSec, 0.3);
});

test('verifyOpenlineSignature validates HMAC-SHA256 webhook signatures', () => {
    const secret = 'medguard-secret-key-2026';
    const rawBody = JSON.stringify({ event: 'call.active', call: { id: 'call_123' } });
    const ts = '1797951000';
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');

    assert.equal(verifyOpenlineSignature(rawBody, ts, sig, secret), true);
    assert.equal(verifyOpenlineSignature(rawBody, ts, 'sha256=deadbeef', secret), false);
    assert.equal(verifyOpenlineSignature(rawBody + ' ', ts, sig, secret), false);
});

test('SQLite voice_recordings stores metadata, WAV blob, and transcript persistently', () => {
    const rec = new DualTrackPcmRecorder(16000);
    rec.pushFrame(CHANNEL_REMOTE, makePcm(new Array(1600).fill(500)), 1000);
    const { wavBuffer, durationSec } = rec.buildWav();

    const created = storage.upsertRecording({
        id: 'rec-test-1',
        callId: 'call_abc',
        direction: 'incoming',
        patientName: 'Incoming Caller',
        phone: '+918248129934',
        doctorName: 'MedGuard AI Receptionist',
        time: '22 Dec, 8:50 PM',
        reason: 'Incoming SIM Call',
        provider: 'Nothing A059 · Gemini Live',
        status: 'In Call (Recording...)',
        timestamp: '2026-12-22T15:00:00.000Z',
    });
    assert.equal(created.audioUrl, null);

    const saved = storage.saveRecordingAudio('rec-test-1', wavBuffer, {
        durationSec,
        status: 'Completed',
    });
    assert.equal(saved.status, 'Completed');
    assert.equal(saved.audioUrl, '/api/recordings/rec-test-1/audio');
    assert.equal(saved.audioBytes, wavBuffer.length);

    storage.updateRecordingTranscript('call_abc', [
        { speaker: 'agent', text: 'Hello, MedGuard Clinic!' },
        { speaker: 'caller', text: 'I want to book an appointment.' },
    ]);

    const list = storage.getRecordings(10);
    assert.equal(list.length, 1);
    assert.equal(list[0].transcript.length, 2);
    assert.equal(list[0].direction, 'incoming');

    const audio = storage.getRecordingAudio('rec-test-1');
    assert.ok(audio);
    assert.equal(audio.audioBlob.length, wavBuffer.length);
    assert.equal(audio.audioBlob.subarray(0, 4).toString('ascii'), 'RIFF');
});

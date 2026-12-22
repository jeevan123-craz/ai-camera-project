const crypto = require('crypto');

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2; // 16-bit signed LE PCM
const MAX_DURATION_SEC = 15 * 60; // Cap single call recording at 15 minutes
const MAX_SAMPLES = SAMPLE_RATE * MAX_DURATION_SEC;
const GAP_SNAP_SAMPLES = Math.round(SAMPLE_RATE * 0.25); // 250ms jitter window

const CHANNEL_REMOTE = 0x01;
const CHANNEL_AGENT = 0x02;

/**
 * Mixes OpenLine's dual-channel listen-mode PCM stream (0x01 remote caller,
 * 0x02 AI agent injected audio) onto a shared 16 kHz mono timeline so both
 * sides stay naturally synchronized at 1x speed without interleaving stutter.
 */
class DualTrackPcmRecorder {
    constructor(sampleRate = SAMPLE_RATE) {
        this.sampleRate = sampleRate;
        this.startMs = null;
        this.tracks = {
            [CHANNEL_REMOTE]: { initialized: false, cursor: 0, chunks: [], bytes: 0 },
            [CHANNEL_AGENT]: { initialized: false, cursor: 0, chunks: [], bytes: 0 },
        };
    }

    _elapsedSamples(nowMs) {
        if (this.startMs === null) this.startMs = nowMs;
        return Math.max(0, Math.round(((nowMs - this.startMs) * this.sampleRate) / 1000));
    }

    pushFrame(channel, rawPcm, nowMs = Date.now()) {
        const track = this.tracks[channel];
        if (!track || !rawPcm || rawPcm.length < BYTES_PER_SAMPLE) return;

        const evenLen = rawPcm.length & ~1;
        if (evenLen <= 0) return;

        const elapsed = this._elapsedSamples(nowMs);
        if (!track.initialized) {
            track.cursor = elapsed;
            track.initialized = true;
        } else if (elapsed - track.cursor > GAP_SNAP_SAMPLES) {
            // Silence gap > 250ms: advance cursor to real elapsed position
            track.cursor = elapsed;
        }

        if (track.cursor >= MAX_SAMPLES) return;

        const sampleCount = Math.min(evenLen / BYTES_PER_SAMPLE, MAX_SAMPLES - track.cursor);
        if (sampleCount <= 0) return;

        const sliceBytes = sampleCount * BYTES_PER_SAMPLE;
        const pcmCopy = Buffer.from(rawPcm.subarray(0, sliceBytes));
        track.chunks.push({ startSample: track.cursor, sampleCount, pcm: pcmCopy });
        track.cursor += sampleCount;
        track.bytes += sliceBytes;
    }

    /**
     * Handles OpenLine `{ type: "clear" }` barge-in control events by trimming
     * unplayed future agent audio that was buffered ahead of real time.
     */
    clearAgent(nowMs = Date.now()) {
        const track = this.tracks[CHANNEL_AGENT];
        if (!track.initialized || this.startMs === null) return;

        const elapsed = this._elapsedSamples(nowMs);
        const kept = [];
        let bytes = 0;
        for (const chunk of track.chunks) {
            if (chunk.startSample >= elapsed) continue;
            const end = chunk.startSample + chunk.sampleCount;
            if (end <= elapsed) {
                kept.push(chunk);
                bytes += chunk.pcm.length;
            } else {
                const keepSamples = elapsed - chunk.startSample;
                const keepBytes = keepSamples * BYTES_PER_SAMPLE;
                kept.push({
                    startSample: chunk.startSample,
                    sampleCount: keepSamples,
                    pcm: chunk.pcm.subarray(0, keepBytes),
                });
                bytes += keepBytes;
            }
        }
        track.chunks = kept;
        track.bytes = bytes;
        track.cursor = Math.min(track.cursor, elapsed);
    }

    hasAudio() {
        return this.tracks[CHANNEL_REMOTE].bytes > 0 || this.tracks[CHANNEL_AGENT].bytes > 0;
    }

    buildWav() {
        let totalSamples = 0;
        for (const track of Object.values(this.tracks)) {
            for (const chunk of track.chunks) {
                const end = chunk.startSample + chunk.sampleCount;
                if (end > totalSamples) totalSamples = end;
            }
        }

        totalSamples = Math.min(totalSamples, MAX_SAMPLES);
        const remoteBytes = this.tracks[CHANNEL_REMOTE].bytes;
        const agentBytes = this.tracks[CHANNEL_AGENT].bytes;

        if (totalSamples === 0) {
            return {
                wavBuffer: Buffer.alloc(0),
                durationSec: 0,
                pcmBytes: 0,
                remoteBytes,
                agentBytes,
            };
        }

        const mixed = new Int16Array(totalSamples);
        for (const track of Object.values(this.tracks)) {
            for (const chunk of track.chunks) {
                const limit = Math.min(chunk.sampleCount, totalSamples - chunk.startSample);
                for (let i = 0; i < limit; i++) {
                    const idx = chunk.startSample + i;
                    const sample = chunk.pcm.readInt16LE(i * BYTES_PER_SAMPLE);
                    const sum = mixed[idx] + sample;
                    mixed[idx] = sum > 32767 ? 32767 : (sum < -32768 ? -32768 : sum);
                }
            }
        }

        const pcmBuffer = Buffer.allocUnsafe(totalSamples * BYTES_PER_SAMPLE);
        for (let i = 0; i < totalSamples; i++) {
            pcmBuffer.writeInt16LE(mixed[i], i * BYTES_PER_SAMPLE);
        }

        const wavBuffer = buildWavHeaderAndBody(pcmBuffer, this.sampleRate);
        return {
            wavBuffer,
            durationSec: +(totalSamples / this.sampleRate).toFixed(1),
            pcmBytes: pcmBuffer.length,
            remoteBytes,
            agentBytes,
        };
    }
}

function buildWavHeaderAndBody(pcmBuffer, sampleRate = SAMPLE_RATE) {
    const wavHeader = Buffer.alloc(44);
    const dataLen = pcmBuffer.length;
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + dataLen, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20); // PCM
    wavHeader.writeUInt16LE(1, 22); // mono
    wavHeader.writeUInt32LE(sampleRate, 24);
    wavHeader.writeUInt32LE(sampleRate * BYTES_PER_SAMPLE, 28);
    wavHeader.writeUInt16LE(BYTES_PER_SAMPLE, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(dataLen, 40);
    return Buffer.concat([wavHeader, pcmBuffer]);
}

function verifyOpenlineSignature(rawBody, timestamp, signatureHeader, secret) {
    if (!secret) return true;
    if (!timestamp || !signatureHeader || !rawBody) return false;
    const expected = 'sha256=' + crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}.${rawBody}`)
        .digest('hex');
    const a = Buffer.from(String(signatureHeader));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
    DualTrackPcmRecorder,
    buildWavHeaderAndBody,
    verifyOpenlineSignature,
    CHANNEL_REMOTE,
    CHANNEL_AGENT,
    SAMPLE_RATE,
};

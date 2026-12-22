/* ════════════════════════════════════════════════
   MedGuard Admin Dashboard — admin.js
   Now with WebSocket live logs + SIM Telephony Voice Gateway
   ════════════════════════════════════════════════ */

'use strict';

let allLogs = [];
let currentFilter = 'all';
let lastSeenLogKey = null;

// ════════════════════════════════════════════════
// Notification sound (synthesized, no audio files — same approach as public/app.js)
// ════════════════════════════════════════════════
const adminAudioCtx = new (window.AudioContext || window.webkitAudioContext)();

function playAdminNotifySound() {
    try {
        if (adminAudioCtx.state === 'suspended') adminAudioCtx.resume();
        const freqs = [659.25, 987.77];
        const durs  = [0.09, 0.14];
        let time = adminAudioCtx.currentTime;
        freqs.forEach((freq, i) => {
            const osc = adminAudioCtx.createOscillator();
            const gain = adminAudioCtx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, time);
            gain.gain.setValueAtTime(0.14, time);
            gain.gain.exponentialRampToValueAtTime(0.004, time + durs[i]);
            osc.connect(gain);
            gain.connect(adminAudioCtx.destination);
            osc.start(time);
            osc.stop(time + durs[i]);
            time += durs[i] * 0.85;
        });
    } catch (e) { console.error('Notify sound failed:', e); }
}

// ════════════════════════════════════════════════
// Toast notifications (replaces blocking alert() popups)
// ════════════════════════════════════════════════
function showToast(message, type = 'info') {
    let container = document.getElementById('toastContainer');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toastContainer';
        container.style.cssText = 'position:fixed; top:1.5rem; right:1.5rem; z-index:2000; display:flex; flex-direction:column; gap:0.6rem;';
        document.body.appendChild(container);
    }

    const colors = {
        success: { bg: 'rgba(16,185,129,0.15)', border: 'rgba(16,185,129,0.4)', text: '#34d399' },
        error:   { bg: 'rgba(244,63,94,0.15)',   border: 'rgba(244,63,94,0.4)',  text: '#fda4af' },
        info:    { bg: 'rgba(99,102,241,0.15)',  border: 'rgba(99,102,241,0.4)', text: '#a5b4fc' },
    };
    const c = colors[type] || colors.info;

    const toast = document.createElement('div');
    toast.style.cssText = `background:${c.bg}; border:1px solid ${c.border}; color:${c.text}; padding:0.85rem 1.25rem; border-radius:10px; font-size:0.88rem; font-weight:500; box-shadow:0 8px 24px rgba(0,0,0,0.35); backdrop-filter:blur(10px); max-width:340px; animation:toast-in 0.25s ease forwards;`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.transition = 'opacity 0.25s, transform 0.25s';
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(20px)';
        setTimeout(() => toast.remove(), 250);
    }, 3800);
}

// ════════════════════════════════════════════════
// Animated count-up for stat cards
// ════════════════════════════════════════════════
function animateCount(el, target) {
    if (!el) return;
    const from = parseInt(el.textContent, 10) || 0;
    if (from === target) return;
    const duration = 450;
    const start = performance.now();
    function step(now) {
        const progress = Math.min((now - start) / duration, 1);
        const eased = 1 - Math.pow(1 - progress, 3);
        el.textContent = Math.round(from + (target - from) * eased);
        if (progress < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
}

// ════════════════════════════════════════════════
// Our Doctors (static roster — mirrors CLINIC DOCTORS & SPECIALTIES in ai.js;
// photos sourced from kmchhospitals.com/all-doctors/, same as public/app.js)
// ════════════════════════════════════════════════
const DOCTORS = [
    { name: 'Dr. K.I. Joseph', specialty: 'General Physician', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/01/Dr.-K.I.-Joseph.png' },
    { name: 'Dr. Thomas Alexander', specialty: 'Cardiologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2024/04/Dr.-Thomas-Alexander-kmch.png' },
    { name: 'Dr. S. Pavithra', specialty: 'Dermatologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr-Pavitra-Derma.png' },
    { name: 'Dr. K. Baskaran', specialty: 'Orthopedic Surgeon', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr-Baskaran-ortho.png' },
    { name: 'Dr. D. Ashwath', specialty: 'Pediatrician', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr.-D.-Ashwath-.png' },
    { name: 'Dr. S. Aravindh', specialty: 'Gastroenterologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/01/Dr.-S.-Aravindh-Gastro.webp' },
    { name: 'Dr. P. Baskar', specialty: 'Neurologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr-Baskar.png' },
    { name: 'Dr. A.N. Murugan', specialty: 'ENT Specialist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr.A.N.-Murgan.png' },
    { name: 'Dr. Jayanthi Veerappan', specialty: 'Gynecologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr.Jayanthi-Veerappan.png' },
    { name: 'Dr. P.B. Barani Kumar', specialty: 'Urologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr.Baranikumar.png' },
    { name: 'Dr. T.R. Sivagnanam', specialty: 'Diabetologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/01/Dr-Sivagnanam-diabetology.png' },
    { name: 'Dr. J. Venugopal', specialty: 'Pulmonologist', photo: 'https://kmchhospitals.com/wp-content/uploads/2025/07/Dr.Venugopal.png' },
];
const DOCTOR_PHOTO_FALLBACK = 'data:image/svg+xml;utf8,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72"><rect width="72" height="72" rx="36" fill="#6366f1"/><text x="50%" y="58%" font-size="30" text-anchor="middle" fill="white" font-family="sans-serif">🩺</text></svg>`
);

function renderDoctors() {
    const grid = document.getElementById('doctorsGrid');
    const badge = document.getElementById('doctorsCountBadge');
    if (!grid) return;
    if (badge) badge.textContent = DOCTORS.length;

    grid.innerHTML = DOCTORS.map(d => `
        <div class="doctor-card glow-card">
            <img class="doctor-photo" src="${esc(d.photo)}" alt="${esc(d.name)}" onerror="this.onerror=null;this.src='${DOCTOR_PHOTO_FALLBACK}';">
            <div class="doctor-info">
                <div class="doctor-name">${esc(d.name)}</div>
                <div class="doctor-specialty">${esc(d.specialty)}</div>
            </div>
        </div>
    `).join('');
}

// ════════════════════════════════════════════════
// REST: Appointments
// ════════════════════════════════════════════════
async function fetchAppointments() {
    try {
        const tbody = document.getElementById('appointments-body');
        tbody.innerHTML = '<tr><td colspan="4" class="loading-state">Syncing with Google Calendar...</td></tr>';

        const response = await fetch('/api/appointments');
        if (response.status === 401) {
            window.location.href = '/login.html';
            return;
        }
        const appointments = await response.json();
        fetchRecordings();

        // Stats
        animateCount(document.getElementById('total-bookings'), appointments.length);
        const today = new Date().toDateString();
        const todayCount = appointments.filter(a => new Date(a.time).toDateString() === today).length;
        animateCount(document.getElementById('today-bookings'), todayCount);
        animateCount(document.getElementById('upcoming-bookings'), appointments.length - todayCount);

        // Table
        if (appointments.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" class="loading-state">No appointments found.</td></tr>';
            return;
        }

        tbody.innerHTML = '';
        appointments.forEach(apt => {
            const tr = document.createElement('tr');
            const dateObj = new Date(apt.time);
            const dateStr = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            const timeStr = dateObj.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
            tr.innerHTML = `
                <td><strong>${esc(apt.patientName)}</strong></td>
                <td>${dateStr} <br><span style="color:#94a3b8;font-size:0.85rem">${timeStr}</span></td>
                <td>${esc(apt.reason)}</td>
                <td>
                    <span class="status-badge">Confirmed</span>
                    <button class="btn-rx" style="color: #db2777; border-color: rgba(219,39,119,0.3); background: rgba(219,39,119,0.1); margin-right: 0.5rem;" onclick="callPatient('${esc(apt.patientName)}', '${esc(apt.phone || '')}')">📞 Call</button>
                    <button class="btn-rx" onclick="openRxModal('${esc(apt.patientName)}', '${esc(apt.time)}', '${esc(apt.email || '')}')">Write Rx</button>
                </td>
            `;
            tbody.appendChild(tr);
        });
    } catch (err) {
        console.error('Failed to load appointments', err);
        document.getElementById('appointments-body').innerHTML =
            '<tr><td colspan="4" class="loading-state" style="color:#ef4444">Error loading data.</td></tr>';
    }
}

// ════════════════════════════════════════════════
// WebSocket — Live Updates
// ════════════════════════════════════════════════
function initWebSocket() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws    = new WebSocket(`${proto}//${location.host}`);

    const dot   = document.getElementById('wsDot');
    const label = document.getElementById('wsStatusLabel');

    ws.onopen = () => {
        if (dot)   { dot.classList.add('online'); }
        if (label) { label.textContent = 'Online & Auto-Calling'; }
    };
    ws.onclose = () => {
        if (dot)   { dot.classList.remove('online'); }
        if (label) { label.textContent = 'Reconnecting…'; }
        setTimeout(initWebSocket, 5000);
    };
    ws.onerror = () => {
        if (dot)   { dot.classList.remove('online'); }
        if (label) { label.textContent = 'Connection Error'; }
    };

    ws.onmessage = ({ data }) => {
        try {
            const { appointments = [], availableSlots = [], logs = [], recordings = [], whatsappStatus } = JSON.parse(data);

            // Update appointments silently
            updateAppointmentsFromWS(appointments);

            // Update voice recordings
            updateRecordings(recordings);

            // Play a notification sound + toast when a genuinely new log entry arrives
            // (not on every periodic WS push — only when the newest entry actually changed).
            if (logs.length > 0) {
                const newestKey = logs[0].timestamp + logs[0].text;
                if (lastSeenLogKey !== null && newestKey !== lastSeenLogKey) {
                    playAdminNotifySound();
                    const src = `📨 New activity from ${logs[0].source || 'patient'}`;
                    showToast(src, 'info');
                }
                lastSeenLogKey = newestKey;
            }

            // Update logs
            allLogs = logs;
            renderLogs();

            // Update SIM Voice Calls count (use real recordings count, fallback to unique call logs)
            const cc = document.getElementById('calls-count');
            if (cc) animateCount(cc, recordings.length || 0);

            const lc = document.getElementById('logsCountBadge');
            if (lc) lc.textContent = logs.length;

            // Update WhatsApp Status
            if (whatsappStatus) {
                const waCard = document.getElementById('whatsapp-card');
                const waContent = document.getElementById('whatsapp-status-content');
                if (waCard && waContent) {
                    waCard.style.display = 'block';
                    if (whatsappStatus.ready) {
                        waContent.innerHTML = '<span style="color:#10b981;">✅ Connected & Ready</span>';
                    } else if (whatsappStatus.qr) {
                        waContent.innerHTML = `
                            <p style="margin-bottom:0.5rem; color:#fb923c;">Scan QR to connect:</p>
                            <img src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(whatsappStatus.qr)}" style="width: 100%; border-radius: 8px; background: white; padding: 4px;" alt="WhatsApp QR" />
                        `;
                    } else {
                        waContent.innerHTML = '<span>⏳ Starting WhatsApp...</span>';
                    }
                }
            }

        } catch (e) {
            console.error('WebSocket parse error:', e);
        }
    };
}

// ════════════════════════════════════════════════
// Voice Call Recordings Rendering (Real Dual-Channel SIM Audio + Transcript)
// ════════════════════════════════════════════════
function formatRecordingPhone(phone) {
    const raw = String(phone || '').trim();
    if (!raw || raw === 'Unknown') return 'Unknown';
    if (raw.startsWith('+')) return raw;
    if (/^\d{10}$/.test(raw)) return `+91 ${raw}`;
    return raw;
}

function formatRecordingDuration(sec) {
    const total = Math.round(Number(sec || 0));
    if (!total || total <= 0) return '';
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    return mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
}

function updateRecordings(recordings = []) {
    const tbody = document.getElementById('recordings-body');
    const badge = document.getElementById('recordingsCountBadge');
    const cc = document.getElementById('calls-count');
    if (badge) badge.textContent = `${recordings.length} Call${recordings.length === 1 ? '' : 's'}`;
    if (cc) animateCount(cc, recordings.length);
    if (!tbody) return;

    if (!recordings || !recordings.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="loading-state">No real SIM call recordings yet. Incoming or outbound calls handled by your connected phone will automatically record and appear here with audio playback &amp; transcript.</td></tr>`;
        return;
    }

    tbody.innerHTML = recordings.map(r => {
        const isIncoming = r.direction === 'incoming';
        const isLive = /Recording|Ringing|Dialing|In Call/i.test(r.status || '');
        const isError = /Fail|Error|Reject|Missed/i.test(r.status || '');
        const dirBadge = isIncoming ? '📥 Incoming · Gemini Live' : '📤 Outbound · Gemini Live';
        const tagBg = isIncoming ? '#eff6ff' : '#fdf2f8';
        const tagColor = isIncoming ? '#1d4ed8' : '#be185d';
        const tagBorder = isIncoming ? '#bfdbfe' : '#fbcfe8';

        const statusBg = isLive ? '#fef3c7' : (isError ? '#ffe4e6' : '#dcfce7');
        const statusColor = isLive ? '#b45309' : (isError ? '#e11d48' : '#15803d');
        const durLabel = formatRecordingDuration(r.durationSec);
        const statusText = durLabel && !isLive ? `${r.status || 'Completed'} · ${durLabel}` : (r.status || 'Completed');

        const transcriptLines = Array.isArray(r.transcript) ? r.transcript.filter(l => l && l.text) : [];
        const transcriptHtml = transcriptLines.length > 0 ? `
            <details style="margin-top:6px; font-size:0.76rem; color:#475569;">
                <summary style="cursor:pointer; color:#db2777; font-weight:600;">📝 View Transcript (${transcriptLines.length} turn${transcriptLines.length === 1 ? '' : 's'})</summary>
                <div style="margin-top:6px; padding:8px 10px; background:#fff5f9; border:1px solid #fbcfe8; border-radius:8px; max-height:160px; overflow-y:auto; display:flex; flex-direction:column; gap:4px;">
                    ${transcriptLines.map(line => `
                        <div>
                            <strong style="color:${line.speaker === 'caller' ? '#be185d' : '#047857'};">${line.speaker === 'caller' ? 'Caller' : 'MedGuard AI'}:</strong>
                            <span>${esc(line.text)}</span>
                        </div>
                    `).join('')}
                </div>
            </details>
        ` : '';

        let audioCell = '';
        if (isLive) {
            audioCell = `<span style="display:inline-flex; align-items:center; gap:6px; color:#b45309; font-size:0.8rem; font-weight:600;">🔴 Recording live audio…</span>`;
        } else if (r.audioUrl) {
            const dlUrl = `${r.audioUrl}${r.audioUrl.includes('?') ? '&' : '?'}download=1`;
            audioCell = `
                <div style="display:flex; align-items:center; gap:8px;">
                    <audio controls preload="metadata" style="height:32px; width:220px; outline:none; border-radius:16px;">
                        <source src="${esc(r.audioUrl)}" type="audio/wav">
                        Your browser does not support audio playback.
                    </audio>
                    <a href="${esc(dlUrl)}" download style="color:#ec4899; text-decoration:none; font-size:1.1rem;" title="Download WAV recording">⬇️</a>
                </div>
                <span class="print-only-inline" style="color:#166534; font-weight:600;">Archived WAV${durLabel ? ' (' + durLabel + ')' : ''}</span>
            `;
        } else {
            audioCell = `<span style="color:#94a3b8; font-size:0.8rem;">No audio captured</span>`;
        }

        return `
        <tr>
            <td style="font-weight:600; color:#1e293b;">
                <span style="font-size:1.05rem; margin-right:4px;">${isIncoming ? '📞' : '👤'}</span>${esc(r.patientName || 'Caller')}
                ${r.reason ? `<div style="font-size:0.72rem; color:#64748b; font-weight:400; margin-top:2px;">${esc(r.reason)}</div>` : ''}
            </td>
            <td style="color:#ec4899; font-weight:600; font-family:monospace;">
                ${esc(formatRecordingPhone(r.phone))}
            </td>
            <td>
                <span class="recording-tag" style="background:${tagBg}; color:${tagColor}; border:1px solid ${tagBorder}; padding:3px 8px; border-radius:99px; font-size:0.74rem; font-weight:600; white-space:nowrap;">
                    ${dirBadge}
                </span>
            </td>
            <td style="font-size:0.8rem; color:#64748b; white-space:nowrap;">
                ${esc(r.time || new Date(r.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))}
            </td>
            <td>
                <span class="status-badge" style="background:${statusBg}; color:${statusColor}; border-radius:99px; padding:3px 8px; font-size:0.74rem; font-weight:600; white-space:nowrap;">
                    ${esc(statusText)}
                </span>
            </td>
            <td>
                ${audioCell}
                ${transcriptHtml}
            </td>
        </tr>`;
    }).join('');
}

async function fetchRecordings() {
    try {
        const res = await fetch('/api/recordings');
        if (res.ok) {
            const data = await res.json();
            updateRecordings(data);
        }
    } catch (e) {
        console.warn('Failed to fetch recordings:', e);
    }
}

// ════════════════════════════════════════════════
// Twilio Calling
// ════════════════════════════════════════════════
async function callPatient(patientName, defaultPhone = '') {
    if (!patientName) {
        patientName = prompt('Enter patient name:');
        if (!patientName) return;
    }
    const activeDeviceLabel = document.getElementById('cellularDetails')?.textContent?.trim() || 'Connected Cellular SIM';
    const phone = prompt(`Enter phone number to call ${patientName} via ${activeDeviceLabel}:`, defaultPhone || '9442922888');
    if (!phone) return;

    try {
        showToast(`Initiating call to ${patientName}...`, 'info');
        const res = await fetch('/api/call-patient', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ patientName, phone })
        });
        
        if (res.status === 401) {
            window.location.href = '/login.html';
            return;
        }

        const data = await res.json();
        if (data.success) {
            showToast(`Call initiated to ${patientName}!`, 'success');
        } else {
            showToast(data.error || 'Failed to initiate call.', 'error');
        }
    } catch (err) {
        console.error('Call failed:', err);
        showToast('Failed to connect to server.', 'error');
    }
}

function updateAppointmentsFromWS(appointments) {
    const total = appointments.length;
    const today = new Date().toDateString();
    const todayCount = appointments.filter(a => new Date(a.time).toDateString() === today).length;

    animateCount(document.getElementById('total-bookings'), total);
    animateCount(document.getElementById('today-bookings'), todayCount);
    animateCount(document.getElementById('upcoming-bookings'), total - todayCount);
}

// ════════════════════════════════════════════════
// Log Filter
// ════════════════════════════════════════════════
function setLogFilter(filter, btn) {
    currentFilter = filter;
    document.querySelectorAll('.log-filter-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    renderLogs();
}

// ════════════════════════════════════════════════
// Render Logs
// ════════════════════════════════════════════════
function formatLocalDateKey(date) {
    if (Number.isNaN(date.getTime())) return '';
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function renderLogs() {
    const box = document.getElementById('logsBox');
    if (!box) return;

    let filtered = allLogs;

    if (currentFilter === 'calls') {
        filtered = allLogs.filter(l => l.source === 'OpenLine' || l.source === 'Phone' || l.source === 'Twilio');
    } else if (currentFilter === 'user') {
        filtered = allLogs.filter(l => l.role === 'user');
    } else if (currentFilter === 'ai') {
        filtered = allLogs.filter(l => l.role === 'ai');
    } else if (currentFilter === 'whatsapp') {
        filtered = allLogs.filter(l => l.source === 'WhatsApp');
    }

    const search = (document.getElementById('logSearch')?.value || '').trim().toLowerCase();
    const from = document.getElementById('logFrom')?.value;
    const to = document.getElementById('logTo')?.value;
    filtered = filtered.filter(log => {
        const day = formatLocalDateKey(new Date(log.timestamp));
        const haystack = [log.text, log.sessionId, log.source, log.role, log.extra?.patientName, log.extra?.phone].join(' ').toLowerCase();
        if (search && !haystack.includes(search)) return false;
        if ((from || to) && !day) return false;
        if (from && day < from) return false;
        if (to && day > to) return false;
        return true;
    });

    if (!filtered.length) {
        box.innerHTML = `<div style="text-align:center;color:#4b5563;font-size:0.85rem;padding:2rem;">${currentFilter === 'calls' ? '🎙️ No phone calls yet.' : 'No activity yet.'}</div>`;
        return;
    }

    box.innerHTML = filtered.map(log => buildLogEntry(log)).join('');
}

['logSearch', 'logFrom', 'logTo'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', renderLogs);
    document.getElementById(id)?.addEventListener('change', renderLogs);
});

function buildLogEntry(log) {
    const time = new Date(log.timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const isCodeRed = log.extra?.type === 'code_red';
    const isCall = log.source === 'OpenLine' || log.source === 'Phone';

    // Source badge
    let srcClass = 'system-src';
    let srcLabel = log.source || 'System';
    if (isCodeRed)                        { srcClass = 'code-red-src'; srcLabel = '🚨 EMERGENCY'; }
    else if (isCall)                      { srcClass = 'system-src';  srcLabel = '🎙️ ' + log.source; }
    else if (log.role === 'user')         { srcClass = 'user-src';    srcLabel = '👤 ' + (log.source || 'Patient'); }
    else if (log.role === 'ai')           { srcClass = 'ai-src';      srcLabel = '🤖 AI'; }
    else if (log.source === 'WhatsApp')   { srcClass = 'user-src';    srcLabel = '💬 WhatsApp'; }

    // Role icon
    const icon = log.role === 'emergency' ? '🚨' : isCall ? '🎙️' : log.role === 'user' ? '👤' : log.role === 'ai' ? '🤖' : '⚙️';

    // IP info
    const ipInfo = log.extra?.ip
        ? `<div style="font-size:0.65rem;color:#4b5563;margin-top:0.25rem;">IP: ${esc(log.extra.ip)}</div>`
        : '';

    const entryClass = isCodeRed ? 'log-entry code-red'
        : log.role === 'user'    ? 'log-entry user'
        : log.role === 'ai'      ? 'log-entry ai'
        : 'log-entry system';

    return `<div class="${entryClass}">
        <div class="log-meta">
            <span class="log-source ${srcClass}">${srcLabel}</span>
            <span class="log-time">${time}</span>
        </div>
        <div class="log-text">${icon} ${esc(log.text)}</div>
        ${ipInfo}
    </div>`;
}

// ════════════════════════════════════════════════
// Helpers
// ════════════════════════════════════════════════
function esc(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ════════════════════════════════════════════════
// Prescription Modal Logic
// ════════════════════════════════════════════════
function openRxModal(patientName, appointmentDate, email) {
    document.getElementById('rxPatientName').value = patientName;
    document.getElementById('rxPatientDisplay').value = patientName;
    document.getElementById('rxAppointmentDate').value = appointmentDate;
    document.getElementById('rxPatientEmail').value = email || '';
    document.getElementById('rxDiagnosis').value = '';
    document.getElementById('rxMedicines').value = '';
    document.getElementById('rxNotes').value = '';
    document.getElementById('rxModal').classList.add('active');
}

function closeRxModal() {
    document.getElementById('rxModal').classList.remove('active');
}

async function submitPrescription(e) {
    e.preventDefault();
    const btn = document.getElementById('rxSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Publishing...';

    const patientName = document.getElementById('rxPatientName').value;
    const appointmentDate = document.getElementById('rxAppointmentDate').value;
    const patientEmail = document.getElementById('rxPatientEmail').value.trim();
    const diagnosis = document.getElementById('rxDiagnosis').value;
    const notes = document.getElementById('rxNotes').value;
    
    // Parse medicines from textarea
    const medLines = document.getElementById('rxMedicines').value.split('\n').filter(l => l.trim());
    const medicines = medLines.map(line => {
        const parts = line.split('|').map(p => p.trim());
        return {
            name: parts[0] || 'Unknown',
            dosage: parts[1] || 'As directed',
            duration: parts[2] || '—',
            instructions: parts[3] || '—'
        };
    });

    const payload = {
        patientName,
        appointmentDate,
        patientEmail: patientEmail || undefined,
        doctorName: 'Dr. Admin', // Dynamic based on login later if needed
        diagnosis,
        medicines,
        doctorNotes: notes
    };

    try {
        const res = await fetch('/api/doctor/prescription', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (res.status === 401) {
            showToast('Session expired. Please log in again.', 'error');
            window.location.href = '/login.html';
            return;
        }
        if (res.ok) {
            const data = await res.json();
            playAdminNotifySound();
            if (patientEmail && data.emailed) {
                showToast('✅ Prescription published and emailed to patient!', 'success');
            } else if (patientEmail && !data.emailed) {
                showToast('⚠️ Prescription published, but the email could not be sent.', 'error');
            } else {
                showToast('✅ Prescription published successfully!', 'success');
            }
            closeRxModal();
        } else {
            const err = await res.json();
            showToast('Error: ' + (err.error || 'Failed to publish'), 'error');
        }
    } catch (err) {
        showToast('Network error while publishing prescription.', 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Publish Prescription';
    }
}

// ════════════════════════════════════════════════
// Google Auth Status & Re-authentication
// ════════════════════════════════════════════════
let gauthPollTimer = null;

async function checkGoogleAuth() {
    const dot = document.getElementById('gauthDot');
    const label = document.getElementById('gauthLabel');
    const detail = document.getElementById('gauthDetail');
    if (!dot || !label) return null;

    try {
        const res = await fetch('/api/auth/status');
        if (!res.ok) throw new Error('status ' + res.status);
        const s = await res.json();

        if (s.healthy) {
            const soon = s.daysLeft !== null && s.daysLeft <= 1.5;
            dot.style.background = soon ? '#f59e0b' : '#10b981';
            dot.style.boxShadow = soon ? '0 0 8px rgba(245,158,11,0.5)' : '0 0 8px rgba(16,185,129,0.5)';
            label.textContent = soon ? 'Expiring soon' : 'Connected';
            detail.textContent = s.daysLeft !== null ? `Token expires in ~${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}` : '';
        } else {
            dot.style.background = '#f43f5e';
            dot.style.boxShadow = '0 0 8px rgba(244,63,94,0.5)';
            label.textContent = 'Expired — re-auth needed';
            detail.textContent = 'Calendar, Sheets & email are down until you re-authenticate.';
        }
        return s;
    } catch (err) {
        dot.style.background = '#64748b';
        dot.style.boxShadow = 'none';
        label.textContent = 'Status unavailable';
        detail.textContent = '';
        return null;
    }
}

async function startGoogleReauth() {
    // Snapshot the current token's timestamp first — "success" means a NEW token
    // was written (authorizedAt changed), not just that the old one still works.
    let before = null;
    try {
        const res = await fetch('/api/auth/status');
        if (res.ok) before = (await res.json()).authorizedAt;
    } catch (_) {}

    // Open the consent flow in a new tab, then poll until the token changes
    // (the server hot-swaps credentials — no restart needed).
    window.open('/api/auth/start', '_blank');
    showToast('Complete the Google login in the new tab…', 'info');

    if (gauthPollTimer) clearInterval(gauthPollTimer);
    const startedAt = Date.now();
    gauthPollTimer = setInterval(async () => {
        const s = await checkGoogleAuth();
        if (s && s.healthy && s.authorizedAt !== before) {
            clearInterval(gauthPollTimer);
            gauthPollTimer = null;
            showToast('✅ Google re-authenticated — services are live again!', 'success');
            fetchAppointments(); // calendar works again, refresh the dashboard
        } else if (Date.now() - startedAt > 3 * 60 * 1000) {
            clearInterval(gauthPollTimer); // give up after 3 minutes
            gauthPollTimer = null;
        }
    }, 4000);
}

// ════════════════════════════════════════════════
// Analytics Charts
// ════════════════════════════════════════════════
const charts = {}; // id -> Chart instance, so refreshes update in place

const CHART_COLORS = ['#ec4899', '#f43f5e', '#fb7185', '#f472b6', '#db2777', '#be185d', '#fda4af', '#f43f5e'];

function upsertChart(id, config) {
    const canvas = document.getElementById(id);
    if (!canvas || typeof Chart === 'undefined') return;
    if (charts[id]) {
        charts[id].data = config.data;
        charts[id].update('none');
    } else {
        charts[id] = new Chart(canvas, config);
    }
}

const AXIS_STYLE = {
    ticks: { color: '#64748b', font: { size: 11 } },
    grid: { color: 'rgba(244, 114, 182, 0.15)' },
};

async function fetchAnalytics() {
    try {
        const res = await fetch('/api/analytics');
        if (!res.ok) return;
        const a = await res.json();

        const badge = document.getElementById('analyticsTotalBadge');
        if (badge) badge.textContent = `${a.totalBookings} total`;

        upsertChart('chartTrend', {
            type: 'line',
            data: {
                labels: a.trend.map(t => t.day),
                datasets: [{
                    data: a.trend.map(t => t.count),
                    borderColor: '#ec4899',
                    backgroundColor: 'rgba(236,72,153,0.12)',
                    fill: true, tension: 0.35,
                    pointRadius: 4, pointBackgroundColor: '#db2777',
                }],
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: { x: AXIS_STYLE, y: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, precision: 0 } } },
            },
        });

        upsertChart('chartDoctors', {
            type: 'bar',
            data: {
                labels: a.topDoctors.map(d => d.doctor.replace(/^Dr\.\s*/, '')),
                datasets: [{ data: a.topDoctors.map(d => d.count), backgroundColor: CHART_COLORS, borderRadius: 6 }],
            },
            options: {
                indexAxis: 'y',
                responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: { x: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, precision: 0 } }, y: AXIS_STYLE },
            },
        });

        upsertChart('chartMode', {
            type: 'doughnut',
            data: {
                labels: ['WhatsApp', 'Browser'],
                datasets: [{
                    data: [a.byMode.WhatsApp, a.byMode.Browser],
                    backgroundColor: ['#34d399', '#818cf8'],
                    borderColor: 'rgba(15,17,26,0.9)', borderWidth: 3,
                }],
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                cutout: '62%',
                plugins: { legend: { position: 'bottom', labels: { color: '#94a3b8', font: { size: 11 }, boxWidth: 12 } } },
            },
        });

        upsertChart('chartHours', {
            type: 'bar',
            data: {
                labels: a.peakHours.map(h => h.hour),
                datasets: [{ data: a.peakHours.map(h => h.count), backgroundColor: 'rgba(251,191,36,0.75)', borderRadius: 5 }],
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: { x: AXIS_STYLE, y: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, precision: 0 } } },
            },
        });

        upsertChart('chartReasons', {
            type: 'bar',
            data: {
                labels: a.topReasons.map(r => r.reason.length > 22 ? r.reason.slice(0, 22) + '…' : r.reason),
                datasets: [{ data: a.topReasons.map(r => r.count), backgroundColor: CHART_COLORS.slice().reverse(), borderRadius: 6 }],
            },
            options: {
                indexAxis: 'y',
                responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: { x: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, precision: 0 } }, y: AXIS_STYLE },
            },
        });
    } catch (err) {
        console.error('Analytics fetch failed:', err);
    }
}

// ════════════════════════════════════════════════
// Admin Tab Switching (Dashboard vs SIM Gateway)
// ════════════════════════════════════════════════
function switchAdminTab(tab) {
    const dashView = document.getElementById('view-dashboard');
    const openlineView = document.getElementById('view-openline');
    const navDash = document.getElementById('tab-nav-dashboard');
    const navOpenline = document.getElementById('tab-nav-openline');

    if (tab === 'openline') {
        if (dashView) dashView.style.display = 'none';
        if (openlineView) openlineView.style.display = 'flex';
        if (navDash) navDash.classList.remove('active');
        if (navOpenline) navOpenline.classList.add('active');
        // Refresh iframe and status on switch
        updateCellularStatus();
    } else {
        if (openlineView) openlineView.style.display = 'none';
        if (dashView) dashView.style.display = 'block';
        if (navOpenline) navOpenline.classList.remove('active');
        if (navDash) navDash.classList.add('active');
    }
}

let currentOpenlineUrl = 'http://localhost:8989';

function applyOpenlineGatewayUrl(url) {
    if (!url) return;
    let normalized = url.replace(/\/+$/, '');
    if (location.hostname === 'localhost' && normalized.startsWith('http://127.0.0.1:')) {
        normalized = normalized.replace('http://127.0.0.1:', 'http://localhost:');
    }
    if (normalized === currentOpenlineUrl) return;
    currentOpenlineUrl = normalized;
    const frame = document.getElementById('openlineIframe');
    const extLink = document.getElementById('openlineExternalLink');
    const label = document.getElementById('openlineUrlLabel');
    if (frame && frame.src.replace(/\/+$/, '') !== normalized) frame.src = normalized;
    if (extLink) extLink.href = normalized;
    if (label) label.textContent = `(${normalized})`;
}

function reloadOpenlineIframe() {
    const frame = document.getElementById('openlineIframe');
    if (frame) {
        frame.src = currentOpenlineUrl;
        showToast('Refreshing JK AutoLink Console...', 'info');
    }
}

// ════════════════════════════════════════════════
// Boot
// ════════════════════════════════════════════════
async function updateCellularStatus() {
    try {
        const res = await fetch('/api/openline/status');
        if (!res.ok) return;
        const data = await res.json();
        if (data.gatewayUrl) applyOpenlineGatewayUrl(data.gatewayUrl);
        const label = document.getElementById('cellularStatusLabel');
        const details = document.getElementById('cellularDetails');
        const dot = document.getElementById('cellularDot');

        // Gateway view elements
        const gwDevice = document.getElementById('gw-device-name');
        const gwCarrier = document.getElementById('gw-carrier-name');
        const gwBattery = document.getElementById('gw-battery-pct');
        const gwAudio = document.getElementById('gw-audio-status');

        if (data.online && data.device) {
            const h = data.device.health || {};
            const devName = data.device.name || 'Nothing Phone (2a)';
            const carrier = h.carrier || 'JIO 4G';
            const battery = h.battery !== undefined ? h.battery + '%' : '100%';
            const audioState = h.audio === 'running' ? '16 kHz PCM · Live AI' : (h.audio || 'Active');

            if (label) label.textContent = 'SIM Online (Active)';
            if (details) details.textContent = `${devName} · ${carrier} · ${battery}`;
            if (dot) {
                dot.style.background = '#10b981';
                dot.style.boxShadow = '0 0 10px #10b981';
            }

            if (gwDevice) gwDevice.textContent = devName;
            if (gwCarrier) gwCarrier.textContent = carrier;
            if (gwBattery) gwBattery.textContent = battery + (h.charging ? ' ⚡' : '');
            if (gwAudio) gwAudio.textContent = audioState;
        } else {
            if (label) label.textContent = 'SIM Gateway Standby';
            if (details) details.textContent = 'Connecting to JK AutoLink...';
            if (dot) {
                dot.style.background = '#f59e0b';
                dot.style.boxShadow = '0 0 10px #f59e0b';
            }
            if (gwDevice) gwDevice.textContent = 'Hardware Standby';
            if (gwAudio) gwAudio.textContent = 'Standby';
        }
    } catch (e) {
        // ignore
    }
}

fetchAppointments();
setInterval(fetchAppointments, 30000);
fetchRecordings();
setInterval(fetchRecordings, 15000);
updateCellularStatus();
setInterval(updateCellularStatus, 15000);
initWebSocket();
renderDoctors();
checkGoogleAuth();
setInterval(checkGoogleAuth, 5 * 60 * 1000); // re-check every 5 min
fetchAnalytics();
setInterval(fetchAnalytics, 2 * 60 * 1000); // refresh charts every 2 min

// ════════════════════════════════════════════════
// Professional Print / PDF Report Preparation
// ════════════════════════════════════════════════
function preparePrintReport() {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const reportId = `MGR-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const generatedStr = now.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
    }) + ' IST';

    const setText = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    };

    setText('printReportId', reportId);
    setText('printGeneratedAt', generatedStr);

    // Summarize active activity filters for audit context
    const filterNames = { all: 'All Activity', calls: 'SIM Calls', user: 'Patients', ai: 'AI Responses', whatsapp: 'WhatsApp' };
    const fromVal = document.getElementById('logFrom')?.value;
    const toVal = document.getElementById('logTo')?.value;
    const searchVal = (document.getElementById('logSearch')?.value || '').trim();
    const scopeParts = [filterNames[currentFilter] || 'All Activity'];
    if (fromVal || toVal) scopeParts.push(`${fromVal || 'Start'} → ${toVal || 'Now'}`);
    if (searchVal) scopeParts.push(`"${searchVal}"`);
    setText('printFilterSummary', scopeParts.join(' · '));

    // Snapshot live sidebar telemetry into the executive header bar
    setText('printServerStatus', document.getElementById('wsStatusLabel')?.textContent?.trim() || 'Online');
    const simLabel = document.getElementById('cellularStatusLabel')?.textContent?.trim() || 'Standby';
    const simDetails = document.getElementById('cellularDetails')?.textContent?.trim() || '';
    setText('printSimStatus', simDetails ? `${simLabel} (${simDetails})` : simLabel);
    setText('printGoogleStatus', document.getElementById('gauthLabel')?.textContent?.trim() || 'Unknown');
    const waText = document.getElementById('whatsapp-status-content')?.textContent?.trim() || '';
    setText('printWaStatus', waText.includes('Connected') ? 'Connected & Ready' : waText.includes('Scan QR') ? 'Awaiting QR Scan' : (waText || 'Standby'));

    // Replace Chart.js canvases with crisp high-DPI images so charts never clip or blank in print/PDF
    Object.entries(charts).forEach(([id, chart]) => {
        const canvas = document.getElementById(id);
        if (!canvas || !chart || typeof chart.toBase64Image !== 'function') return;
        const parent = canvas.parentElement;
        if (!parent) return;
        parent.querySelectorAll('.print-chart-img').forEach(img => img.remove());
        try {
            const img = document.createElement('img');
            img.className = 'print-chart-img print-only';
            img.alt = canvas.id;
            img.src = chart.toBase64Image('image/png', 1);
            canvas.dataset.prevDisplay = canvas.style.display;
            canvas.style.display = 'none';
            parent.appendChild(img);
        } catch (err) {
            console.warn('Print chart snapshot skipped for', id, err);
        }
    });
}

function restoreAfterPrint() {
    document.querySelectorAll('.print-chart-img').forEach(img => img.remove());
    Object.keys(charts).forEach(id => {
        const canvas = document.getElementById(id);
        if (canvas && 'prevDisplay' in canvas.dataset) {
            canvas.style.display = canvas.dataset.prevDisplay;
            delete canvas.dataset.prevDisplay;
        }
    });
}

function printAdminReport() {
    preparePrintReport();
    window.print();
}

window.addEventListener('beforeprint', preparePrintReport);
window.addEventListener('afterprint', restoreAfterPrint);

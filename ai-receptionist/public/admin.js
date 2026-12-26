/* ════════════════════════════════════════════════
   MedGuard Admin Dashboard — admin.js
   Zero-lag diffed rendering, preserved audio playback,
   tabbed sections, and live WebSocket updates
   ════════════════════════════════════════════════ */

'use strict';

let allLogs = [];
let allAppointments = [];
let allRecordings = [];
let currentFilter = 'all';
let activeSection = 'recordings';
let lastSeenLogKey = null;

// Fingerprints to skip redundant DOM rebuilds
let lastAppointmentsSig = '';
let lastRecordingsSig = '';
let lastLogsSig = '';
let analyticsData = null;

// ════════════════════════════════════════════════
// Notification sound (lazy AudioContext — avoids autoplay overhead)
// ════════════════════════════════════════════════
let adminAudioCtx = null;
function playAdminNotifySound() {
    try {
        if (!adminAudioCtx) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            adminAudioCtx = new Ctx();
        }
        if (adminAudioCtx.state === 'suspended') adminAudioCtx.resume();
        const freqs = [659.25, 987.77];
        const durs = [0.08, 0.12];
        let time = adminAudioCtx.currentTime;
        freqs.forEach((freq, i) => {
            const osc = adminAudioCtx.createOscillator();
            const gain = adminAudioCtx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, time);
            gain.gain.setValueAtTime(0.12, time);
            gain.gain.exponentialRampToValueAtTime(0.004, time + durs[i]);
            osc.connect(gain);
            gain.connect(adminAudioCtx.destination);
            osc.start(time);
            osc.stop(time + durs[i]);
            time += durs[i] * 0.85;
        });
    } catch (_) {}
}

// ════════════════════════════════════════════════
// Toast notifications
// ════════════════════════════════════════════════
function showToast(message, type = 'info') {
    let container = document.getElementById('toastContainer');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toastContainer';
        document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.transition = 'opacity 0.2s ease';
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 220);
    }, 3400);
}

// ════════════════════════════════════════════════
// Helpers & Debounce
// ════════════════════════════════════════════════
function esc(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function debounce(fn, ms) {
    let t = null;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), ms);
    };
}

function setCount(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
}

function markSynced() {
    const el = document.getElementById('lastSyncLabel');
    if (!el) return;
    el.textContent = 'Synced ' + new Date().toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

// ════════════════════════════════════════════════
// Fast Workspace Tab Switching
// ════════════════════════════════════════════════
function openPrimaryView(view) {
    const dash = document.getElementById('view-dashboard');
    const settings = document.getElementById('view-settings');
    const navDash = document.getElementById('tab-nav-dashboard');
    const navSettings = document.getElementById('tab-nav-settings');
    const isSettings = view === 'settings';
    if (dash) dash.style.display = isSettings ? 'none' : 'block';
    if (settings) settings.style.display = isSettings ? 'block' : 'none';
    if (navDash) navDash.classList.toggle('active', !isSettings);
    if (navSettings) navSettings.classList.toggle('active', isSettings);
    if (isSettings) {
        loadBusinessSettings(false);
    }
}

function switchSection(section) {
    openPrimaryView('dashboard');
    activeSection = section;
    document.querySelectorAll('.workspace-tab').forEach(btn => {
        const isTarget = btn.dataset.section === section;
        btn.classList.toggle('active', isTarget);
        btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    document.querySelectorAll('.panel-section').forEach(panel => {
        panel.classList.toggle('active', panel.dataset.section === section);
    });
    if (section === 'analytics') {
        if (analyticsData) renderAnalyticsCharts(analyticsData);
        else fetchAnalytics();
        fetchGeminiUsage(true);
    } else if (section === 'latency') {
        fetchLatency(true);
    } else if (section === 'ai-controls') {
        loadAgentSettings(false);
    } else if (section === 'dialer') {
        pollActiveCall();
    }
}

async function logoutAdmin() {
    try { await fetch('/api/logout', { method: 'POST' }); } catch (_) {}
    window.location.href = '/login.html';
}

function openDialerTab(patientName = '', phone = '') {
    switchSection('dialer');
    if (patientName) {
        const n = document.getElementById('dialPatientName');
        if (n) n.value = patientName;
    }
    if (phone) {
        const p = document.getElementById('dialPhoneInput');
        if (p) p.value = phone;
    }
    document.getElementById('dialPhoneInput')?.focus();
}

// ════════════════════════════════════════════════
// Appointments
// ════════════════════════════════════════════════
function updateAppointmentStats(appointments) {
    const total = appointments.length;
    const todayStr = new Date().toDateString();
    let todayCount = 0;
    for (let i = 0; i < total; i++) {
        if (new Date(appointments[i].time).toDateString() === todayStr) todayCount++;
    }
    setCount('total-bookings', total);
    setCount('today-bookings', todayCount);
    setCount('upcoming-bookings', Math.max(0, total - todayCount));
    setCount('appointmentsCountBadge', total);
}

function renderAppointments(force = false) {
    const tbody = document.getElementById('appointments-body');
    if (!tbody) return;

    const q = (document.getElementById('aptSearch')?.value || '').trim().toLowerCase();
    const list = q
        ? allAppointments.filter(a =>
            [a.patientName, a.reason, a.phone, a.email, a.time].join(' ').toLowerCase().includes(q)
        )
        : allAppointments;

    const sig = q + '|' + list.map(a => `${a.id || ''}:${a.patientName}:${a.time}:${a.reason}`).join(';');
    if (!force && sig === lastAppointmentsSig) return;
    lastAppointmentsSig = sig;

    if (!list.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="empty-state">${q ? 'No matching appointments.' : 'No scheduled appointments found.'}</td></tr>`;
        return;
    }

    tbody.innerHTML = list.map(apt => {
        const dateObj = new Date(apt.time);
        const validDate = !Number.isNaN(dateObj.getTime());
        const dateStr = validDate
            ? dateObj.toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' })
            : esc(apt.time);
        const timeStr = validDate
            ? dateObj.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
            : '';

        return `<tr>
            <td>
                <div class="cell-primary">${esc(apt.patientName)}</div>
                ${apt.phone ? `<div class="cell-sub">${esc(apt.phone)}</div>` : ''}
            </td>
            <td style="white-space:nowrap;">
                <div class="cell-primary">${dateStr}</div>
                ${timeStr ? `<div class="cell-sub">${timeStr}</div>` : ''}
            </td>
            <td>${esc(apt.reason || 'General Consultation')}</td>
            <td>
                <div class="action-group">
                    <span class="badge badge-success">Confirmed</span>
                    <button class="btn-rx" type="button" onclick="callPatient('${esc(apt.patientName)}', '${esc(apt.phone || '')}')">Call</button>
                </div>
            </td>
        </tr>`;
    }).join('');
}

async function fetchAppointments(isManual = false) {
    if (!isManual && document.hidden) return;
    try {
        const res = await fetch('/api/appointments');
        if (res.status === 401) {
            window.location.href = '/login.html';
            return;
        }
        if (!res.ok) return;
        const data = await res.json();
        allAppointments = Array.isArray(data) ? data : [];
        updateAppointmentStats(allAppointments);
        renderAppointments();
        markSynced();
    } catch (err) {
        console.warn('Failed to load appointments:', err);
        if (!allAppointments.length) {
            const tbody = document.getElementById('appointments-body');
            if (tbody) tbody.innerHTML = '<tr><td colspan="4" class="empty-state">Unable to load appointments.</td></tr>';
        }
    }
}

// ════════════════════════════════════════════════
// Voice Call Recordings (preserves audio playback & open transcripts!)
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

function isAnyRecordingPlaying() {
    const audios = document.querySelectorAll('#recordings-body audio');
    for (const a of audios) {
        if (!a.paused && !a.ended) return true;
    }
    return false;
}

function updateRecordings(recordings = [], force = false) {
    allRecordings = Array.isArray(recordings) ? recordings : [];
    setCount('recordingsCountBadge', allRecordings.length);
    setCount('calls-count', allRecordings.length);
    renderRecordings(force);
    renderRecentDialNumbers();
}

function renderRecordings(force = false) {
    const tbody = document.getElementById('recordings-body');
    if (!tbody) return;

    // Never kill an actively playing audio element during background refresh
    if (!force && isAnyRecordingPlaying()) return;

    const q = (document.getElementById('recSearch')?.value || '').trim().toLowerCase();
    const list = q
        ? allRecordings.filter(r => {
            const trText = Array.isArray(r.transcript) ? r.transcript.map(t => t.text || '').join(' ') : '';
            return [r.patientName, r.phone, r.reason, r.status, r.direction, trText].join(' ').toLowerCase().includes(q);
        })
        : allRecordings;

    const sig = q + '|' + list.map(r => `${r.id}:${r.status}:${r.durationSec}:${r.audioBytes || 0}:${(r.transcript || []).length}:${r.tokenUsage?.totalTokens || 0}`).join(';');
    if (!force && sig === lastRecordingsSig) return;
    lastRecordingsSig = sig;

    // Remember which transcripts the user had expanded
    const openIds = new Set();
    tbody.querySelectorAll('details[data-rec-id][open]').forEach(d => openIds.add(d.dataset.recId));

    if (!list.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="empty-state">${q ? 'No matching recordings.' : 'No real SIM call recordings yet. Incoming or outbound calls handled by your connected phone will automatically appear here.'}</td></tr>`;
        return;
    }

    tbody.innerHTML = list.map(r => {
        const isIncoming = r.direction === 'incoming';
        const isLive = /Recording|Ringing|Dialing|In Call/i.test(r.status || '');
        const isError = /Fail|Error|Reject|Missed/i.test(r.status || '');
        const dirClass = isIncoming ? 'badge-incoming' : 'badge-outbound';
        const dirLabel = isIncoming ? 'Incoming · Gemini Live' : 'Outbound · Gemini Live';

        const statusClass = isLive ? 'badge-live' : (isError ? 'badge-error' : 'badge-success');
        const durLabel = formatRecordingDuration(r.durationSec);
        const statusText = durLabel && !isLive ? `${r.status || 'Completed'} · ${durLabel}` : (r.status || 'Completed');

        const transcriptLines = Array.isArray(r.transcript) ? r.transcript.filter(l => l && l.text) : [];
        const isOpen = openIds.has(String(r.id)) ? ' open' : '';
        const transcriptHtml = transcriptLines.length > 0 ? `
            <details class="transcript-box" data-rec-id="${esc(r.id)}"${isOpen}>
                <summary>View transcript (${transcriptLines.length} turn${transcriptLines.length === 1 ? '' : 's'})</summary>
                <div class="transcript-list">
                    ${transcriptLines.map(line => {
                        const isCaller = (line.speaker || line.role) === 'caller';
                        return `<div class="transcript-turn">
                            <span class="${isCaller ? 'speaker-caller' : 'speaker-ai'}">${isCaller ? 'Caller' : 'Axis AI'}:</span>
                            <span>${esc(line.text)}</span>
                        </div>`;
                    }).join('')}
                </div>
            </details>
        ` : '';

        let audioCell = '';
        if (isLive) {
            audioCell = `<span class="badge badge-live">Recording live audio…</span>`;
        } else if (r.audioUrl) {
            const dlUrl = `${r.audioUrl}${r.audioUrl.includes('?') ? '&' : '?'}download=1`;
            audioCell = `
                <div class="audio-row">
                    <audio class="audio-player" controls preload="none">
                        <source src="${esc(r.audioUrl)}" type="audio/wav">
                    </audio>
                    <a class="download-link" href="${esc(dlUrl)}" download title="Download WAV">WAV</a>
                </div>
                <span class="print-only-inline">Archived WAV${durLabel ? ' (' + durLabel + ')' : ''}</span>
            `;
        } else {
            audioCell = `<span class="cell-sub">No audio captured</span>`;
        }

        const timeLabel = r.time || (r.timestamp ? new Date(r.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—');
        const tokHtml = r.tokenUsage && r.tokenUsage.totalTokens > 0
            ? `<span class="token-pill" title="Input: ${Number(r.tokenUsage.promptTokens || 0).toLocaleString()} · Output: ${Number(r.tokenUsage.responseTokens || 0).toLocaleString()} · Turns: ${r.tokenUsage.turns || 0}">${formatCompactTokens(r.tokenUsage.totalTokens)} tok</span>`
            : '';
        const avgLat = r.tokenUsage?.latency?.avgLatencyMs || 0;
        const latClass = avgLat > 0 ? (avgLat <= 600 ? 'lat-fast' : (avgLat <= 1200 ? 'lat-warn' : 'lat-slow')) : '';
        const latHtml = avgLat > 0
            ? `<span class="lat-pill ${latClass}" title="Avg voice turn response latency (${r.tokenUsage.latency.turnsMeasured || 0} turns)">${avgLat}ms</span>`
            : '';
        const metricRow = (tokHtml || latHtml) ? `<div>${tokHtml}${latHtml}</div>` : '';

        return `<tr>
            <td>
                <div class="cell-primary">${esc(r.patientName || 'Caller')}</div>
                ${r.reason ? `<div class="cell-sub">${esc(r.reason)}</div>` : ''}
            </td>
            <td class="phone-mono">${esc(formatRecordingPhone(r.phone))}</td>
            <td><span class="badge ${dirClass}">${dirLabel}</span></td>
            <td class="cell-sub" style="white-space:nowrap;">${esc(timeLabel)}</td>
            <td><span class="badge ${statusClass}">${esc(statusText)}</span>${metricRow}</td>
            <td>${audioCell}${transcriptHtml}</td>
        </tr>`;
    }).join('');
}

async function fetchRecordings(isManual = false) {
    if (!isManual && document.hidden) return;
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
// WebSocket — Live Updates
// ════════════════════════════════════════════════
function initWebSocket() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}`);

    const dot = document.getElementById('wsDot');
    const label = document.getElementById('wsStatusLabel');

    ws.onopen = () => {
        if (dot) dot.className = 'dot online';
        if (label) label.textContent = 'Online';
    };
    ws.onclose = () => {
        if (dot) dot.className = 'dot warn';
        if (label) label.textContent = 'Reconnecting';
        setTimeout(initWebSocket, 5000);
    };
    ws.onerror = () => {
        if (dot) dot.className = 'dot error';
        if (label) label.textContent = 'Offline';
    };

    ws.onmessage = ({ data }) => {
        try {
            const { appointments = [], logs = [], recordings = [], whatsappStatus } = JSON.parse(data);

            if (appointments.length) {
                allAppointments = appointments;
                updateAppointmentStats(appointments);
                renderAppointments();
            }

            if (Array.isArray(recordings)) {
                updateRecordings(recordings);
            }

            if (logs.length > 0) {
                const newestKey = `${logs[0].timestamp}|${logs[0].text}`;
                if (lastSeenLogKey !== null && newestKey !== lastSeenLogKey) {
                    playAdminNotifySound();
                    showToast(`New activity: ${logs[0].source || 'Clinic'}`, 'info');
                }
                lastSeenLogKey = newestKey;
            }

            allLogs = logs;
            setCount('logsCountBadge', logs.length);
            renderLogs();

            if (whatsappStatus) {
                const waCard = document.getElementById('whatsapp-card');
                const waContent = document.getElementById('whatsapp-status-content');
                if (waCard && waContent) {
                    waCard.style.display = 'block';
                    if (whatsappStatus.ready) {
                        waContent.innerHTML = '<span style="color:#34d399; font-weight:600;">Connected &amp; ready</span>';
                    } else if (whatsappStatus.qr) {
                        waContent.innerHTML = `<p style="margin-bottom:6px; color:#fbbf24;">Scan QR to connect:</p><img src="https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(whatsappStatus.qr)}" style="width:100%; border-radius:6px; background:#fff; padding:4px;" alt="WhatsApp QR">`;
                    } else {
                        waContent.textContent = 'Starting WhatsApp…';
                    }
                }
            }
            markSynced();
        } catch (e) {
            console.error('WebSocket parse error:', e);
        }
    };
}

// ════════════════════════════════════════════════
// Activity Logs (diffed + capped to 150 rows for 60fps scroll)
// ════════════════════════════════════════════════
function setLogFilter(filter, btn) {
    currentFilter = filter;
    document.querySelectorAll('.log-filter-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    renderLogs(true);
}

function formatLocalDateKey(date) {
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function renderLogs(force = false) {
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
    const from = document.getElementById('logFrom')?.value || '';
    const to = document.getElementById('logTo')?.value || '';

    if (search || from || to) {
        filtered = filtered.filter(log => {
            const day = formatLocalDateKey(new Date(log.timestamp));
            if (search) {
                const hay = [log.text, log.sessionId, log.source, log.role, log.extra?.patientName, log.extra?.phone].join(' ').toLowerCase();
                if (!hay.includes(search)) return false;
            }
            if ((from || to) && !day) return false;
            if (from && day < from) return false;
            if (to && day > to) return false;
            return true;
        });
    }

    const visible = filtered.slice(0, 150);
    const sig = `${currentFilter}|${search}|${from}|${to}|${visible.length}|${visible[0]?.timestamp || ''}|${visible[0]?.text || ''}`;
    if (!force && sig === lastLogsSig) return;
    lastLogsSig = sig;

    if (!visible.length) {
        box.innerHTML = `<div class="activity-empty">${currentFilter === 'calls' ? 'No calls yet.' : 'No matching activity.'}</div>`;
        return;
    }

    box.innerHTML = visible.map(buildLogEntry).join('');
}

function buildLogEntry(log) {
    const time = new Date(log.timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const isCodeRed = log.extra?.type === 'code_red';
    const isCall = log.source === 'OpenLine' || log.source === 'Phone';

    let srcClass = 'system-src';
    let srcLabel = log.source || 'System';
    if (isCodeRed) { srcClass = 'code-red-src'; srcLabel = 'Emergency'; }
    else if (isCall) { srcClass = 'system-src'; srcLabel = log.source; }
    else if (log.role === 'user') { srcClass = 'user-src'; srcLabel = log.source || 'Patient'; }
    else if (log.role === 'ai') { srcClass = 'ai-src'; srcLabel = 'AI'; }
    else if (log.source === 'WhatsApp') { srcClass = 'user-src'; srcLabel = 'WhatsApp'; }

    const entryClass = isCodeRed ? 'log-entry code-red'
        : log.role === 'user' ? 'log-entry user'
        : log.role === 'ai' ? 'log-entry ai'
        : 'log-entry system';

    const ipInfo = log.extra?.ip ? `<div class="log-sub">IP: ${esc(log.extra.ip)}</div>` : '';

    return `<div class="${entryClass}">
        <div class="log-meta">
            <span class="log-source ${srcClass}">${esc(srcLabel)}</span>
            <span class="log-time">${time}</span>
        </div>
        <div class="log-text">${esc(log.text)}</div>
        ${ipInfo}
    </div>`;
}

// ════════════════════════════════════════════════
// Outbound SIM Calling -> Opens Dialer Pre-filled
// ════════════════════════════════════════════════
function callPatient(patientName, defaultPhone = '') {
    openDialerTab(patientName || '', defaultPhone || '');
}

// ════════════════════════════════════════════════
// Phone Dialer & Live Manual Speak (Web Audio 16kHz PCM Bridge)
// ════════════════════════════════════════════════
let dialManualMode = false;
let activeLiveCall = null;
let liveCallTimerInterval = null;
let manualAudioWs = null;
let manualAudioCtx = null;
let manualMicStream = null;
let manualMicProcessor = null;
let manualMicMuted = false;
let nextPlayTime = 0;

function dialKey(k) {
    const inp = document.getElementById('dialPhoneInput');
    if (!inp) return;
    inp.value = (inp.value || '') + k;
    inp.focus();
}

function dialBackspace() {
    const inp = document.getElementById('dialPhoneInput');
    if (!inp) return;
    inp.value = (inp.value || '').slice(0, -1);
    inp.focus();
}

function clearDialer() {
    const inp = document.getElementById('dialPhoneInput');
    const nameInp = document.getElementById('dialPatientName');
    if (inp) inp.value = '';
    if (nameInp) nameInp.value = '';
    inp?.focus();
}

function renderRecentDialNumbers() {
    const el = document.getElementById('recentNumbersList');
    if (!el) return;
    const seen = new Set();
    const items = [];
    for (const r of allRecordings) {
        const p = String(r.phone || '').trim();
        if (!p || p === 'Unknown' || seen.has(p)) continue;
        seen.add(p);
        items.push({ phone: p, name: r.patientName && r.patientName !== 'Incoming Caller' ? r.patientName : '' });
        if (items.length >= 6) break;
    }
    if (!items.length) {
        el.innerHTML = '<span class="cell-sub">Recent call numbers will appear here.</span>';
        return;
    }
    el.innerHTML = items.map(it =>
        `<button type="button" class="recent-chip" onclick="openDialerTab('${esc(it.name)}', '${esc(it.phone)}')">${esc(it.name ? `${it.name} (${it.phone})` : it.phone)}</button>`
    ).join('');
}

function updateDialModeUi(isManual) {
    dialManualMode = Boolean(isManual);
    const toggle = document.getElementById('manualSpeakToggle');
    const heading = document.getElementById('dialModeHeading');
    const hint = document.getElementById('dialModeHint');
    const aiLbl = document.getElementById('modeLabelAi');
    const manLbl = document.getElementById('modeLabelManual');
    const btnLbl = document.getElementById('dialCallBtnLabel');

    if (toggle) toggle.checked = dialManualMode;
    if (aiLbl) aiLbl.classList.toggle('active-mode', !dialManualMode);
    if (manLbl) manLbl.classList.toggle('active-mode', dialManualMode);
    if (heading) heading.textContent = dialManualMode ? 'Manual Speak Mode (Your Mic)' : 'AI Agent Mode (Gemini Live)';
    if (hint) {
        hint.textContent = dialManualMode
            ? 'Your PC microphone and speakers connect directly to the live SIM call.'
            : 'Gemini Live handles the call automatically. Flip switch ON to take over manually.';
    }
    if (btnLbl) btnLbl.textContent = dialManualMode ? 'Dial & Speak Manually' : 'Dial with AI Agent';
}

async function onManualSpeakToggle(checked) {
    updateDialModeUi(checked);
    // If a call is currently live, switch modes on the fly!
    if (activeLiveCall && activeLiveCall.id) {
        try {
            const mode = checked ? 'manual' : 'ai';
            const res = await fetch(`/api/openline/calls/${encodeURIComponent(activeLiveCall.id)}/mode`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Mode switch failed');
            if (checked) {
                await startManualAudioBridge(activeLiveCall.id);
                showToast('Switched to Manual Speak — your mic is LIVE!', 'success');
            } else {
                stopManualAudioBridge();
                showToast('Handed call back to Gemini Live AI.', 'info');
            }
        } catch (err) {
            showToast(err.message || 'Could not switch call mode.', 'error');
            updateDialModeUi(!checked);
        }
    }
}

async function startDialerCall() {
    const phone = (document.getElementById('dialPhoneInput')?.value || '').trim();
    const patientName = (document.getElementById('dialPatientName')?.value || '').trim();
    if (!phone) {
        showToast('Enter a phone number to dial.', 'error');
        return;
    }
    const btn = document.getElementById('dialCallBtn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/openline/dial', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone, patientName, mode: dialManualMode ? 'manual' : 'ai' }),
        });
        if (res.status === 401) { window.location.href = '/login.html'; return; }
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Dial failed');
        showToast(`Dialing ${phone} (${dialManualMode ? 'Manual Mic' : 'AI Agent'})…`, 'success');
        if (data.call) {
            renderActiveCall(data.call, { status: dialManualMode ? 'off' : 'waiting' });
        }
        if (dialManualMode && data.callId) {
            await startManualAudioBridge(data.callId);
        }
        pollActiveCall();
    } catch (err) {
        showToast(err.message || 'Failed to place call.', 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function sendLiveCallAction(action) {
    if (!activeLiveCall?.id) return;
    try {
        const res = await fetch(`/api/openline/calls/${encodeURIComponent(activeLiveCall.id)}/${action}`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Could not ${action}`);
        if (action === 'hangup') {
            stopManualAudioBridge();
            showToast('Call ended.', 'info');
            renderActiveCall(null, null);
        } else if (action === 'answer') {
            showToast('Call answered.', 'success');
            if (dialManualMode) await startManualAudioBridge(activeLiveCall.id);
        }
        setTimeout(pollActiveCall, 800);
    } catch (err) {
        showToast(err.message || `Failed to ${action}.`, 'error');
    }
}

function formatCallElapsed(startIso) {
    const startMs = new Date(startIso || Date.now()).getTime();
    const secs = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
    const m = String(Math.floor(secs / 60)).padStart(2, '0');
    const s = String(secs % 60).padStart(2, '0');
    return `${m}:${s}`;
}

function renderActiveCall(call, agent) {
    activeLiveCall = call;
    const idleEl = document.getElementById('liveCallIdle');
    const activeEl = document.getElementById('liveCallActive');
    const badge = document.getElementById('liveCallStateBadge');
    const tabPill = document.getElementById('dialerTabPill');
    const numEl = document.getElementById('liveCallNumber');
    const dirEl = document.getElementById('liveCallDirection');
    const timerEl = document.getElementById('liveCallTimer');
    const ansBtn = document.getElementById('liveAnswerBtn');

    if (liveCallTimerInterval) {
        clearInterval(liveCallTimerInterval);
        liveCallTimerInterval = null;
    }

    if (!call) {
        if (idleEl) idleEl.style.display = 'block';
        if (activeEl) activeEl.style.display = 'none';
        if (badge) { badge.textContent = 'No Active Call'; badge.className = 'badge badge-incoming'; }
        if (tabPill) tabPill.textContent = 'Idle';
        stopManualAudioBridge();
        return;
    }

    if (idleEl) idleEl.style.display = 'none';
    if (activeEl) activeEl.style.display = 'block';
    if (numEl) numEl.textContent = call.remoteNumber || 'Unknown';
    const aiRunning = agent && (agent.status === 'live' || agent.status === 'connecting' || agent.requested);
    if (dirEl) {
        dirEl.textContent = `${call.direction === 'incoming' ? 'Incoming' : 'Outgoing'} · ${manualAudioWs ? 'Manual Mic Live' : (aiRunning ? 'Gemini Live AI' : 'Connected')}`;
    }
    if (badge) {
        badge.textContent = String(call.state || 'active').toUpperCase();
        badge.className = call.state === 'active' ? 'badge badge-success' : 'badge badge-live';
    }
    if (ansBtn) ansBtn.style.display = (call.state === 'ringing' && call.direction === 'incoming') ? 'inline-flex' : 'none';

    const refTime = call.answeredAt || call.createdAt;
    const tick = () => {
        const t = formatCallElapsed(refTime);
        if (timerEl) timerEl.textContent = t;
        if (tabPill) tabPill.textContent = `LIVE ${t}`;
    };
    tick();
    liveCallTimerInterval = setInterval(tick, 1000);
}

async function pollActiveCall() {
    if (document.hidden && !activeLiveCall) return;
    try {
        const res = await fetch('/api/openline/calls/active');
        if (!res.ok) return;
        const data = await res.json();
        renderActiveCall(data.call || null, data.agent || null);
    } catch (_) {}
}

// Downsample Float32 browser mic audio to 16 kHz Int16 PCM
function downsampleTo16kPcm(float32Buf, inputSampleRate) {
    const targetRate = 16000;
    const ratio = inputSampleRate / targetRate;
    const outLen = Math.max(1, Math.floor(float32Buf.length / ratio));
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
        const idx = Math.min(float32Buf.length - 1, Math.floor(i * ratio));
        const s = Math.max(-1, Math.min(1, float32Buf[idx]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return pcm;
}

function setMeterWidth(id, rms) {
    const el = document.getElementById(id);
    if (el) el.style.width = `${Math.min(100, Math.round(rms * 350))}%`;
}

function toggleManualMicMute() {
    manualMicMuted = !manualMicMuted;
    const btn = document.getElementById('liveMuteBtn');
    if (btn) btn.textContent = manualMicMuted ? 'Unmute Mic' : 'Mute Mic';
    showToast(manualMicMuted ? 'Microphone muted.' : 'Microphone live.', 'info');
}

async function startManualAudioBridge(callId) {
    stopManualAudioBridge();
    try {
        manualMicStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        manualAudioCtx = new AudioCtx();
        if (manualAudioCtx.state === 'suspended') await manualAudioCtx.resume();
        nextPlayTime = manualAudioCtx.currentTime;

        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        manualAudioWs = new WebSocket(`${proto}//${location.host}/ws/live-audio?callId=${encodeURIComponent(callId)}`);
        manualAudioWs.binaryType = 'arraybuffer';

        const metersEl = document.getElementById('liveAudioMeters');
        const muteBtn = document.getElementById('liveMuteBtn');
        if (metersEl) metersEl.style.display = 'flex';
        if (muteBtn) { muteBtn.style.display = 'inline-flex'; muteBtn.textContent = 'Mute Mic'; }
        manualMicMuted = false;

        // Mic capture -> 16 kHz s16le PCM -> WebSocket
        const src = manualAudioCtx.createMediaStreamSource(manualMicStream);
        manualMicProcessor = manualAudioCtx.createScriptProcessor(2048, 1, 1);
        const silentGain = manualAudioCtx.createGain();
        silentGain.gain.value = 0;
        src.connect(manualMicProcessor);
        manualMicProcessor.connect(silentGain);
        silentGain.connect(manualAudioCtx.destination);

        manualMicProcessor.onaudioprocess = (e) => {
            if (!manualAudioWs || manualAudioWs.readyState !== WebSocket.OPEN) return;
            const input = e.inputBuffer.getChannelData(0);
            if (manualMicMuted) {
                setMeterWidth('micMeterFill', 0);
                return;
            }
            let sum = 0;
            for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
            setMeterWidth('micMeterFill', Math.sqrt(sum / input.length));

            const pcm16 = downsampleTo16kPcm(input, manualAudioCtx.sampleRate);
            // Send in 640-byte (20 ms) frames
            const bytes = new Uint8Array(pcm16.buffer);
            for (let off = 0; off < bytes.length; off += 640) {
                const slice = bytes.subarray(off, Math.min(off + 640, bytes.length));
                if (slice.length > 0) manualAudioWs.send(slice);
            }
        };

        // Remote caller 16 kHz s16le PCM -> browser speaker
        manualAudioWs.onmessage = (evt) => {
            if (typeof evt.data === 'string') {
                try {
                    const msg = JSON.parse(evt.data);
                    if (msg.type === 'stop') stopManualAudioBridge();
                } catch (_) {}
                return;
            }
            if (!manualAudioCtx) return;
            const int16 = new Int16Array(evt.data);
            if (!int16.length) return;
            const f32 = new Float32Array(int16.length);
            let sum = 0;
            for (let i = 0; i < int16.length; i++) {
                const v = int16[i] / 32768;
                f32[i] = v;
                sum += v * v;
            }
            setMeterWidth('remoteMeterFill', Math.sqrt(sum / int16.length));

            const audioBuf = manualAudioCtx.createBuffer(1, f32.length, 16000);
            audioBuf.getChannelData(0).set(f32);
            const node = manualAudioCtx.createBufferSource();
            node.buffer = audioBuf;
            node.connect(manualAudioCtx.destination);
            const now = manualAudioCtx.currentTime;
            if (nextPlayTime < now) nextPlayTime = now + 0.04;
            node.start(nextPlayTime);
            nextPlayTime += audioBuf.duration;
        };

        manualAudioWs.onclose = () => stopManualAudioBridge();
    } catch (err) {
        stopManualAudioBridge();
        showToast('Microphone access denied or audio bridge failed: ' + err.message, 'error');
    }
}

function stopManualAudioBridge() {
    if (manualMicProcessor) {
        try { manualMicProcessor.disconnect(); } catch (_) {}
        manualMicProcessor = null;
    }
    if (manualMicStream) {
        manualMicStream.getTracks().forEach(t => t.stop());
        manualMicStream = null;
    }
    if (manualAudioWs) {
        const ws = manualAudioWs;
        manualAudioWs = null;
        try { ws.close(); } catch (_) {}
    }
    if (manualAudioCtx) {
        const ctx = manualAudioCtx;
        manualAudioCtx = null;
        try { ctx.close(); } catch (_) {}
    }
    setMeterWidth('micMeterFill', 0);
    setMeterWidth('remoteMeterFill', 0);
    const metersEl = document.getElementById('liveAudioMeters');
    const muteBtn = document.getElementById('liveMuteBtn');
    if (metersEl) metersEl.style.display = 'none';
    if (muteBtn) muteBtn.style.display = 'none';
}

// ════════════════════════════════════════════════
// Google Auth Status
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
            dot.className = soon ? 'dot warn' : 'dot online';
            label.textContent = soon ? 'Expiring soon' : 'Connected';
            detail.textContent = s.daysLeft !== null ? `Expires in ~${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}` : 'Calendar, Sheets & Gmail active';
        } else {
            dot.className = 'dot error';
            label.textContent = 'Re-auth needed';
            detail.textContent = 'Calendar, Sheets & Gmail paused until re-authorized.';
        }
        return s;
    } catch (_) {
        dot.className = 'dot';
        label.textContent = 'Unavailable';
        detail.textContent = '';
        return null;
    }
}

async function startGoogleReauth() {
    let before = null;
    try {
        const res = await fetch('/api/auth/status');
        if (res.ok) before = (await res.json()).authorizedAt;
    } catch (_) {}

    window.open('/api/auth/start', '_blank');
    showToast('Complete Google login in the new tab…', 'info');

    if (gauthPollTimer) clearInterval(gauthPollTimer);
    const startedAt = Date.now();
    gauthPollTimer = setInterval(async () => {
        const s = await checkGoogleAuth();
        if (s && s.healthy && s.authorizedAt !== before) {
            clearInterval(gauthPollTimer);
            gauthPollTimer = null;
            showToast('Google services connected.', 'success');
            fetchAppointments(true);
        } else if (Date.now() - startedAt > 3 * 60 * 1000) {
            clearInterval(gauthPollTimer);
            gauthPollTimer = null;
        }
    }, 4000);
}

// ════════════════════════════════════════════════
// Analytics Charts (lazy-rendered only when tab is open)
// ════════════════════════════════════════════════
const charts = {};
const CHART_COLORS = ['#0284c7', '#0d9488', '#4f46e5', '#f59e0b', '#0ea5e9', '#14b8a6', '#6366f1', '#64748b'];
const AXIS_STYLE = {
    ticks: { color: '#64748b', font: { size: 11 } },
    grid: { color: '#f1f5f9' },
};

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

function renderAnalyticsCharts(a) {
    if (!a || typeof Chart === 'undefined') return;

    upsertChart('chartTrend', {
        type: 'line',
        data: {
            labels: a.trend.map(t => t.day),
            datasets: [{
                data: a.trend.map(t => t.count),
                borderColor: '#0284c7',
                backgroundColor: 'rgba(2, 132, 199, 0.1)',
                fill: true,
                tension: 0.3,
                pointRadius: 3,
                pointBackgroundColor: '#0369a1',
            }],
        },
        options: {
            animation: false,
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: { x: AXIS_STYLE, y: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, precision: 0 } } },
        },
    });

    upsertChart('chartDoctors', {
        type: 'bar',
        data: {
            labels: a.topDoctors.map(d => d.doctor.replace(/^Dr\.\s*/, '')),
            datasets: [{ data: a.topDoctors.map(d => d.count), backgroundColor: CHART_COLORS, borderRadius: 5 }],
        },
        options: {
            animation: false,
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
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
                backgroundColor: ['#0d9488', '#0284c7'],
                borderColor: '#ffffff',
                borderWidth: 2,
            }],
        },
        options: {
            animation: false,
            responsive: true,
            maintainAspectRatio: false,
            cutout: '64%',
            plugins: { legend: { position: 'bottom', labels: { color: '#475569', font: { size: 11 }, boxWidth: 12 } } },
        },
    });

    upsertChart('chartHours', {
        type: 'bar',
        data: {
            labels: a.peakHours.map(h => h.hour),
            datasets: [{ data: a.peakHours.map(h => h.count), backgroundColor: '#0ea5e9', borderRadius: 4 }],
        },
        options: {
            animation: false,
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: { x: AXIS_STYLE, y: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, precision: 0 } } },
        },
    });

    upsertChart('chartReasons', {
        type: 'bar',
        data: {
            labels: a.topReasons.map(r => r.reason.length > 22 ? r.reason.slice(0, 22) + '…' : r.reason),
            datasets: [{ data: a.topReasons.map(r => r.count), backgroundColor: CHART_COLORS.slice().reverse(), borderRadius: 5 }],
        },
        options: {
            animation: false,
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: { x: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, precision: 0 } }, y: AXIS_STYLE },
        },
    });
}

// ════════════════════════════════════════════════
// Gemini Live Token Usage Analytics
// ════════════════════════════════════════════════
function formatCompactTokens(n) {
    const val = Number(n || 0);
    if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
    if (val >= 1_000) return `${(val / 1_000).toFixed(1)}k`;
    return String(val);
}

function formatUsd(cost) {
    const c = Number(cost || 0);
    if (c === 0) return '$0.0000';
    if (c < 0.01) return `$${c.toFixed(4)}`;
    return `$${c.toFixed(3)}`;
}

async function fetchGeminiUsage(isManual = false) {
    if (!isManual && document.hidden) return;
    try {
        const res = await fetch('/api/gemini-usage');
        if (!res.ok) return;
        const data = await res.json();
        const t = data.totals || {};

        const modelBadge = document.getElementById('usageModelBadge');
        if (modelBadge) modelBadge.textContent = data.model || 'Gemini Live';

        const setEl = (id, text) => {
            const el = document.getElementById(id);
            if (el) el.textContent = text;
        };
        setEl('usageTotalTokens', Number(t.totalTokens || 0).toLocaleString());
        setEl('usageCallsSub', `${t.calls || 0} tracked call${t.calls === 1 ? '' : 's'} · ${t.turns || 0} turn${t.turns === 1 ? '' : 's'}`);
        setEl('usagePromptTokens', Number(t.promptTokens || 0).toLocaleString());
        setEl('usageInputSplit', `Audio: ${formatCompactTokens(t.audioInputTokens)} · Text: ${formatCompactTokens(t.textInputTokens)}`);
        setEl('usageResponseTokens', Number(t.responseTokens || 0).toLocaleString());
        setEl('usageOutputSplit', `Audio: ${formatCompactTokens(t.audioOutputTokens)} · Text: ${formatCompactTokens(t.textOutputTokens)}`);
        setEl('usageEstCost', formatUsd(t.estimatedCostUsd));

        const tbody = document.getElementById('usage-calls-body');
        if (!tbody) return;
        const calls = Array.isArray(data.calls) ? data.calls : [];
        if (!calls.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-state">Token usage will appear here automatically after your next Gemini Live phone call.</td></tr>';
            return;
        }
        tbody.innerHTML = calls.map(c => `<tr>
            <td>
                <div class="cell-primary">${esc(c.patientName || 'Caller')}</div>
                <div class="cell-sub">${esc(formatRecordingPhone(c.phone))}</div>
            </td>
            <td class="cell-sub" style="white-space:nowrap;">${esc(c.time || '—')}</td>
            <td>${Number(c.turns || 0)}</td>
            <td class="phone-mono">${Number(c.promptTokens || 0).toLocaleString()}</td>
            <td class="phone-mono">${Number(c.responseTokens || 0).toLocaleString()}</td>
            <td class="phone-mono"><strong>${Number(c.totalTokens || 0).toLocaleString()}</strong></td>
            <td class="phone-mono">${formatUsd(c.estimatedCostUsd)}</td>
        </tr>`).join('');
    } catch (err) {
        console.warn('Gemini usage fetch failed:', err);
    }
}

async function fetchAnalytics(isManual = false) {
    if (!isManual && document.hidden) return;
    try {
        const res = await fetch('/api/analytics');
        if (!res.ok) return;
        analyticsData = await res.json();
        setCount('analyticsTotalBadge', analyticsData.totalBookings ?? 0);
        if (activeSection === 'analytics') renderAnalyticsCharts(analyticsData);
    } catch (err) {
        console.warn('Analytics fetch failed:', err);
    }
}

// ════════════════════════════════════════════════
// AI Voice & Prompt Controls (Live OpenLine Agent)
// ════════════════════════════════════════════════
let currentAgentVoice = 'Aoede';
let agentSettingsLoaded = false;

const PROMPT_PRESETS = {
    standard:
        'You are Axis, the warm, friendly, genuinely human receptionist at Compass Health Clinic (123 Health Ave, Medical District, NY 10001; free validated parking behind the building; on-site pharmacy). Hours: Mon–Fri 9 AM–6 PM, Saturday 10 AM–2 PM, Closed Sundays. Insurance: BlueCross, Medicare, Aetna, Cigna, UnitedHealthcare (Self-pay: $150 General, $250 Specialist). Doctors: Dr. K.I. Joseph (General), Dr. Thomas Alexander (Cardiology), Dr. S. Pavithra (Dermatology), Dr. K. Baskaran (Orthopedics), Dr. D. Ashwath (Pediatrics), Dr. S. Aravindh (Gastroenterology), Dr. P. Baskar (Neurology), Dr. A.N. Murugan (ENT), Dr. Jayanthi Veerappan (Gynecology), Dr. P.B. Barani Kumar (Urology), Dr. T.R. Sivagnanam (Diabetology), Dr. J. Venugopal (Pulmonology). Talk casually with real warmth and empathy (never formal or robotic!), use natural colloquial spoken Tamil (பேச்சுத் தமிழ் like சொல்லுங்க, கவலைப்படாதீங்க, புக் பண்ணிட்டேன்) whenever callers speak Tamil, call them by their first name, ask one easy question at a time, and always ask if they need anything else before ending a call.',
    tamil:
        'You are Axis, the super friendly neighborhood receptionist at Compass Health Clinic (Mon–Fri 9 AM–6 PM, Sat 10 AM–2 PM). Speak in warm, natural everyday spoken Tamil (பேச்சுத் தமிழ் — NEVER textbook/formal Tamil!). Greet casually like "ஹலோ! காம்பஸ் கிளினிக்-ல இருந்து ஆக்ஸிஸ் பேசுறேன், சொல்லுங்க என்ன ஹெல்ப் பண்ணட்டும்?". Show real care and emotion ("அச்சச்சோ, உடம்பு சரியில்லையா? கவலைப்படாதீங்க!"), mix everyday English words naturally (doctor, appointment, morning, evening, email), and switch smoothly to casual English if they speak English. Always ask "வேற ஏதாவது ஹெல்ப் வேணுமாங்க?" before ever hanging up.',
    afterhours:
        'You are Axis, the warm, caring after-hours receptionist at Compass Health Clinic. Gently let callers know the clinic is closed right now (hours: Mon–Fri 9 AM–6 PM, Sat 10 AM–2 PM, Closed Sundays) in natural friendly English or colloquial spoken Tamil. For emergencies, urge calling emergency services right away. Otherwise warmly grab their name, what happened, and callback number with take_message, then ask if they need anything else before saying goodbye.',
};

function updatePromptCharCount() {
    const ta = document.getElementById('aiAboutPrompt');
    const counter = document.getElementById('aiPromptCharCount');
    if (ta && counter) counter.textContent = `${ta.value.length} / 24000`;
}

function selectAiVoice(voice) {
    currentAgentVoice = voice || 'Kore';
    const label = document.getElementById('aiSelectedVoiceLabel');
    if (label) label.textContent = currentAgentVoice;
    document.querySelectorAll('#voicePickerGrid .voice-card').forEach(btn => {
        btn.classList.toggle('selected', btn.dataset.voice === currentAgentVoice);
    });
}

function applyPromptPreset(key) {
    const text = PROMPT_PRESETS[key];
    const ta = document.getElementById('aiAboutPrompt');
    if (!text || !ta) return;
    ta.value = text;
    updatePromptCharCount();
    showToast('Preset loaded — click Save Live Settings to apply.', 'info');
}

function updateAutoAnswerUi(enabled) {
    const toggle = document.getElementById('aiAutoAnswerToggle');
    const pill = document.getElementById('aiAutoAnswerPill');
    const desc = document.getElementById('aiAutoAnswerDesc');
    if (toggle) toggle.checked = Boolean(enabled);
    if (pill) pill.textContent = enabled ? 'ON' : 'OFF';
    if (desc) {
        desc.textContent = enabled
            ? 'Active — incoming SIM calls on your phone are automatically answered by Axis AI.'
            : 'Paused — incoming calls will ring normally until you answer manually.';
    }
}

function renderAiMessages(messages = []) {
    const list = document.getElementById('aiMessagesList');
    const count = document.getElementById('aiMessagesCount');
    if (count) count.textContent = String(messages.length);
    if (!list) return;
    if (!messages.length) {
        list.innerHTML = '<div class="activity-empty">No callback messages recorded yet.</div>';
        return;
    }
    list.innerHTML = messages.map(m => {
        const urg = m.urgency || 'normal';
        const urgClass = urg === 'high' ? 'badge-error' : (urg === 'low' ? 'badge-incoming' : 'badge-live');
        const when = m.takenAt ? new Date(m.takenAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
        return `<div class="ai-msg-item">
            <div class="ai-msg-head">
                <span class="cell-primary">${esc(m.callerName || m.remoteNumber || 'Caller')}</span>
                <span class="badge ${urgClass}">${esc(urg)}</span>
            </div>
            <div class="ai-msg-reason">${esc(m.reason || 'Requested callback')}</div>
            <div class="cell-sub" style="margin-top:4px;">${esc(m.callbackNumber || m.remoteNumber || '')}${when ? ' · ' + esc(when) : ''}</div>
        </div>`;
    }).join('');
}

async function loadAgentSettings(force = false) {
    if (!force && agentSettingsLoaded) return;
    try {
        const res = await fetch('/api/openline/agent');
        if (res.status === 401) {
            window.location.href = '/login.html';
            return;
        }
        const data = await res.json();
        if (!res.ok) {
            if (force) showToast(data.error || 'Could not load AI settings.', 'error');
            return;
        }
        agentSettingsLoaded = true;
        const s = data.settings || {};
        const modelBadge = document.getElementById('aiModelBadge');
        if (modelBadge) modelBadge.textContent = `${data.model || 'Gemini Live'} · ${data.configured ? 'Ready' : 'Key Missing'}`;

        updateAutoAnswerUi(Boolean(s.autoAnswer));
        selectAiVoice(s.voice || 'Kore');

        const ownerEl = document.getElementById('aiOwnerName');
        const aboutEl = document.getElementById('aiAboutPrompt');
        if (ownerEl) ownerEl.value = s.ownerName || 'Compass Health Clinic';
        if (aboutEl) {
            aboutEl.value = s.about || '';
            updatePromptCharCount();
        }
        renderAiMessages(data.messages || []);
    } catch (err) {
        if (force) showToast('Failed to reach OpenLine gateway.', 'error');
    }
}

async function quickToggleAutoAnswer(enabled) {
    updateAutoAnswerUi(enabled);
    try {
        const res = await fetch('/api/openline/agent', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoAnswer: Boolean(enabled) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Update failed');
        updateAutoAnswerUi(Boolean(data.settings?.autoAnswer));
        showToast(`Auto-Answer turned ${enabled ? 'ON' : 'OFF'}.`, 'success');
    } catch (err) {
        updateAutoAnswerUi(!enabled);
        showToast(err.message || 'Could not toggle Auto-Answer.', 'error');
    }
}

async function saveAgentSettings() {
    const btn = document.getElementById('aiSaveBtn');
    const ownerName = (document.getElementById('aiOwnerName')?.value || '').trim();
    const about = document.getElementById('aiAboutPrompt')?.value || '';
    const autoAnswer = Boolean(document.getElementById('aiAutoAnswerToggle')?.checked);

    if (!ownerName) {
        showToast('Clinic / Owner name is required.', 'error');
        return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
        const res = await fetch('/api/openline/agent', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                autoAnswer,
                ownerName,
                about,
                voice: currentAgentVoice,
            }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save settings');
        updateAutoAnswerUi(Boolean(data.settings?.autoAnswer));
        selectAiVoice(data.settings?.voice || currentAgentVoice);
        const hint = document.getElementById('aiSaveHint');
        if (hint) hint.textContent = 'Saved live at ' + new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        showToast('AI Voice & Prompt settings saved live!', 'success');
    } catch (err) {
        showToast(err.message || 'Could not save AI settings.', 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Save Live Settings'; }
    }
}

// ════════════════════════════════════════════════
// SIM Gateway Direct Navigation
// ════════════════════════════════════════════════
let currentOpenlineUrl = 'https://openline-cellular-gateway.onrender.com';

function applyOpenlineGatewayUrl(url) {
    if (!url) return;
    let normalized = url.replace(/\/+$/, '');
    if (location.hostname === 'localhost' && normalized.startsWith('http://127.0.0.1:')) {
        normalized = normalized.replace('http://127.0.0.1:', 'http://localhost:');
    }
    currentOpenlineUrl = normalized;
    const navLink = document.getElementById('tab-nav-openline');
    if (navLink) navLink.href = normalized;
}

function openSimGateway() {
    window.location.href = currentOpenlineUrl;
}

async function updateCellularStatus(isManual = false) {
    if (!isManual && document.hidden) return;
    try {
        const res = await fetch('/api/openline/status');
        if (!res.ok) return;
        const data = await res.json();
        if (data.gatewayUrl) applyOpenlineGatewayUrl(data.gatewayUrl);
        const label = document.getElementById('cellularStatusLabel');
        const details = document.getElementById('cellularDetails');
        const dot = document.getElementById('cellularDot');
        const dialBadge = document.getElementById('dialerSimStatusBadge');

        if (data.online && data.device) {
            const h = data.device.health || {};
            const devName = data.device.name || 'Cellular Phone';
            const carrier = h.carrier || 'Cellular';
            const battery = h.battery !== undefined ? `${h.battery}%` : '';
            const audio = h.audio === 'running' ? 'Audio Live' : '';
            if (label) label.textContent = 'SIM Online';
            if (details) details.textContent = [devName, carrier, battery, audio].filter(Boolean).join(' · ');
            if (dot) dot.className = 'dot online';
            if (dialBadge) { dialBadge.textContent = `SIM Ready · ${carrier}`; dialBadge.className = 'badge badge-success'; }
        } else {
            if (label) label.textContent = 'Gateway Standby';
            if (details) details.textContent = 'Click to open OpenLine Gateway';
            if (dot) dot.className = 'dot warn';
            if (dialBadge) { dialBadge.textContent = 'SIM Offline — Open OpenLine on phone'; dialBadge.className = 'badge badge-live'; }
        }
    } catch (_) {}
}

function manualRefresh() {
    const btn = document.getElementById('refreshBtn');
    if (btn) btn.disabled = true;
    Promise.allSettled([
        fetchAppointments(true),
        fetchRecordings(true),
        updateCellularStatus(true),
        loadAgentSettings(true),
        fetchAnalytics(true),
        fetchGeminiUsage(true),
        fetchLatency(true),
        checkGoogleAuth(),
    ]).finally(() => {
        if (btn) btn.disabled = false;
        showToast('Dashboard refreshed.', 'success');
    });
}

// ════════════════════════════════════════════════
// Print / PDF Preparation
// ════════════════════════════════════════════════
function preparePrintReport() {
    if (analyticsData) renderAnalyticsCharts(analyticsData);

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
    setText('printFilterSummary', currentFilter === 'all' ? 'All Activity' : currentFilter.toUpperCase());
    setText('printServerStatus', document.getElementById('wsStatusLabel')?.textContent?.trim() || 'Online');
    const simLabel = document.getElementById('cellularStatusLabel')?.textContent?.trim() || 'Standby';
    const simDetails = document.getElementById('cellularDetails')?.textContent?.trim() || '';
    setText('printSimStatus', simDetails ? `${simLabel} (${simDetails})` : simLabel);
    setText('printGoogleStatus', document.getElementById('gauthLabel')?.textContent?.trim() || 'Unknown');
    const waText = document.getElementById('whatsapp-status-content')?.textContent?.trim() || '';
    setText('printWaStatus', waText || 'Standby');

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
        } catch (_) {}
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

// ════════════════════════════════════════════════
// Wire Input Listeners & Boot
// ════════════════════════════════════════════════
const debouncedRenderLogs = debounce(() => renderLogs(true), 150);
['logSearch', 'logFrom', 'logTo'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', debouncedRenderLogs);
    el.addEventListener('change', debouncedRenderLogs);
});

document.getElementById('aptSearch')?.addEventListener('input', debounce(() => renderAppointments(true), 150));
document.getElementById('recSearch')?.addEventListener('input', debounce(() => renderRecordings(true), 150));
document.getElementById('aiAboutPrompt')?.addEventListener('input', updatePromptCharCount);

// Resume fresh sync when returning to the tab
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        fetchRecordings(true);
        updateCellularStatus(true);
    }
});

// ════════════════════════════════════════════════
// Signed-In Admin User & Google Sheet Link
// ════════════════════════════════════════════════
async function fetchAdminMe() {
    try {
        const res = await fetch('/api/me');
        if (!res.ok) return;
        const data = await res.json();
        const u = data.user;
        const card = document.getElementById('adminUserCard');
        if (!u || !card) return;
        card.style.display = 'block';
        const nameEl = document.getElementById('adminUserName');
        const emailEl = document.getElementById('adminUserEmail');
        const avatarEl = document.getElementById('adminUserAvatar');
        const sheetLink = document.getElementById('adminUsersSheetLink');
        if (nameEl) nameEl.textContent = u.name || 'Administrator';
        if (emailEl) emailEl.textContent = u.email || u.method || 'Signed in';
        if (avatarEl) {
            if (u.picture) {
                avatarEl.innerHTML = `<img src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer">`;
            } else {
                avatarEl.textContent = String(u.name || u.email || 'A').charAt(0).toUpperCase();
            }
        }
        if (sheetLink && data.sheetUrl) {
            sheetLink.href = data.sheetUrl;
            sheetLink.style.display = 'inline-block';
        }
    } catch (_) {}
}

// ════════════════════════════════════════════════
// Per-Call & Multi-Interval Call Latency Monitor
// ════════════════════════════════════════════════
let currentLatencyRange = '24h';

function formatMs(val) {
    const n = Number(val || 0);
    if (!n || n <= 0) return '—';
    return n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`;
}

function getLatencyRating(ms) {
    const n = Number(ms || 0);
    if (!n) return { label: '—', cls: 'badge-incoming' };
    if (n <= 600) return { label: 'Fast', cls: 'badge-success' };
    if (n <= 1200) return { label: 'Moderate', cls: 'badge-live' };
    return { label: 'Slow', cls: 'badge-error' };
}

function setLatencyRange(range, btn) {
    currentLatencyRange = range;
    document.querySelectorAll('.interval-pills .interval-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.range === range);
    });
    if (btn) btn.classList.add('active');
    const heading = document.getElementById('latencyChartHeading');
    const labels = { '1h': 'Last 1 Hour', '6h': 'Last 6 Hours', '24h': 'Last 24 Hours', '7d': 'Last 7 Days', '30d': 'Last 30 Days', 'all': 'All Time' };
    if (heading) heading.textContent = `Voice Response Latency Trend (${labels[range] || range.toUpperCase()})`;
    fetchLatency(true);
}

async function fetchLatency(isManual = false) {
    if (!isManual && document.hidden) return;
    try {
        const res = await fetch(`/api/latency?range=${encodeURIComponent(currentLatencyRange)}`);
        if (!res.ok) return;
        const data = await res.json();
        const s = data.summary || {};
        const trend = Array.isArray(data.trend) ? data.trend : [];
        const calls = Array.isArray(data.calls) ? data.calls : [];

        const setEl = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
        setEl('latencyTabPill', s.avgLatencyMs > 0 ? `${s.avgLatencyMs}ms` : '—');
        setEl('latAvgMs', formatMs(s.avgLatencyMs));
        setEl('latTurnsSub', `${s.calls || 0} call${s.calls === 1 ? '' : 's'} · ${s.turnsMeasured || 0} turn${s.turnsMeasured === 1 ? '' : 's'} measured`);
        setEl('latP95Ms', formatMs(s.p95LatencyMs));
        const p95r = getLatencyRating(s.p95LatencyMs);
        setEl('latP95Rating', s.p95LatencyMs > 0 ? `Rating: ${p95r.label} (95th percentile)` : '95th percentile voice response');
        setEl('latMinMaxMs', s.minLatencyMs > 0 ? `${formatMs(s.minLatencyMs)} / ${formatMs(s.maxLatencyMs)}` : '—');
        setEl('latConnectGreetingMs', (s.avgConnectMs > 0 || s.avgGreetingMs > 0) ? `${formatMs(s.avgConnectMs)} / ${formatMs(s.avgGreetingMs)}` : '—');
        setEl('latToolSub', `Avg tool call: ${formatMs(s.avgToolMs)}`);

        if (activeSection === 'latency' && typeof Chart !== 'undefined') {
            upsertChart('chartLatency', {
                type: 'line',
                data: {
                    labels: trend.length ? trend.map(t => t.label) : ['No calls in interval'],
                    datasets: [
                        {
                            label: 'Avg Turn (ms)',
                            data: trend.length ? trend.map(t => t.avgMs) : [0],
                            borderColor: '#0d9488',
                            backgroundColor: 'rgba(13, 148, 136, 0.12)',
                            fill: true,
                            tension: 0.3,
                            pointRadius: 3.5,
                            pointBackgroundColor: '#0d9488',
                        },
                        {
                            label: 'Peak / Max (ms)',
                            data: trend.length ? trend.map(t => t.maxMs) : [0],
                            borderColor: '#d97706',
                            backgroundColor: 'transparent',
                            borderDash: [5, 4],
                            fill: false,
                            tension: 0.3,
                            pointRadius: 3,
                            pointBackgroundColor: '#d97706',
                        },
                    ],
                },
                options: {
                    animation: false,
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { position: 'top', align: 'end', labels: { color: '#475569', font: { size: 11 }, boxWidth: 12 } },
                    },
                    scales: {
                        x: AXIS_STYLE,
                        y: { ...AXIS_STYLE, beginAtZero: true, ticks: { ...AXIS_STYLE.ticks, callback: v => `${v}ms` } },
                    },
                },
            });
        }

        const tbody = document.getElementById('latency-calls-body');
        if (!tbody) return;
        if (!calls.length) {
            tbody.innerHTML = `<tr><td colspan="10" class="empty-state">No calls with latency measurements in the selected interval (${esc(currentLatencyRange.toUpperCase())}). Try selecting "All" or make a test SIM call.</td></tr>`;
            return;
        }
        tbody.innerHTML = calls.map(c => {
            const rating = getLatencyRating(c.avgLatencyMs);
            return `<tr>
                <td>
                    <div class="cell-primary">${esc(c.patientName || 'Caller')}</div>
                    <div class="cell-sub">${esc(formatRecordingPhone(c.phone))}</div>
                </td>
                <td class="cell-sub" style="white-space:nowrap;">${esc(c.time || '—')}</td>
                <td>${Number(c.turnsMeasured || 0)}${c.derived ? ' <span class="cell-sub" title="Derived from transcript timestamps">(est)</span>' : ''}</td>
                <td class="phone-mono">${formatMs(c.connectLatencyMs)}</td>
                <td class="phone-mono">${formatMs(c.firstGreetingMs)}</td>
                <td class="phone-mono"><strong>${formatMs(c.avgLatencyMs)}</strong></td>
                <td class="phone-mono">${formatMs(c.p95LatencyMs)}</td>
                <td class="phone-mono">${formatMs(c.maxLatencyMs)}</td>
                <td class="phone-mono">${formatMs(c.avgToolLatencyMs)}</td>
                <td><span class="badge ${rating.cls}">${rating.label}</span></td>
            </tr>`;
        }).join('');
    } catch (err) {
        console.warn('Latency fetch failed:', err);
    }
}

// ════════════════════════════════════════════════
// Universal Business Settings, JSON Format Loader & MCP Server
// ════════════════════════════════════════════════
let currentBusinessProfile = null;
let currentFormatSpec = null;
let currentMcpInfo = null;
let activeMcpConfigTab = 'http';
let businessSettingsLoaded = false;

function applyActiveBrandingToAdmin(p) {
    if (!p) return;
    const brand = p.brandName || p.businessName || 'Compass';
    const agent = p.agentName || 'Axis';
    const sbName = document.getElementById('sidebarBrandName');
    const sbSub = document.getElementById('sidebarBrandSub');
    const hdTitle = document.getElementById('headerBrandTitle');
    const hdTag = document.getElementById('headerBrandTagline');
    if (sbName) sbName.textContent = brand;
    if (sbSub) sbSub.textContent = `${agent} · ${p.businessType || 'Voice OS'}`;
    if (hdTitle) hdTitle.innerHTML = `${esc(brand)} <em>Command</em>`;
    if (hdTag && p.tagline) hdTag.textContent = p.tagline;
    document.title = `${brand} — Admin Portal`;
}

function addSettingsCatalogRow(item = {}) {
    const container = document.getElementById('cfgCatalogList');
    if (!container) return;
    const row = document.createElement('div');
    row.className = 'dyn-row';
    row.innerHTML = `
        <input type="text" class="form-control cat-name" placeholder="Product / Service name" value="${esc(item.name || '')}">
        <input type="text" class="form-control cat-cat" placeholder="Category" value="${esc(item.category || '')}">
        <input type="text" class="form-control cat-price" placeholder="Price / Fee" value="${esc(item.priceOrFee || '')}">
        <input type="text" class="form-control cat-details" placeholder="Details / Brands / Stock" value="${esc(item.details || '')}">
        <button type="button" class="dyn-remove-btn" onclick="this.parentElement.remove()" title="Remove">&times;</button>
    `;
    container.appendChild(row);
}

function addSettingsStaffRow(member = {}) {
    const container = document.getElementById('cfgStaffList');
    if (!container) return;
    const row = document.createElement('div');
    row.className = 'dyn-row dyn-row-staff';
    row.innerHTML = `
        <input type="text" class="form-control staff-name" placeholder="Name / Counter" value="${esc(member.name || '')}">
        <input type="text" class="form-control staff-role" placeholder="Role / Specialty" value="${esc(member.role || '')}">
        <input type="text" class="form-control staff-avail" placeholder="Availability / Handles" value="${esc(member.availability || '')}">
        <button type="button" class="dyn-remove-btn" onclick="this.parentElement.remove()" title="Remove">&times;</button>
    `;
    container.appendChild(row);
}

function populateSettingsForm(profile, compiledPrompt) {
    if (!profile) return;
    currentBusinessProfile = profile;
    applyActiveBrandingToAdmin(profile);

    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
    setVal('cfgBrandName', profile.brandName);
    setVal('cfgBusinessName', profile.businessName);
    setVal('cfgBusinessType', profile.businessType);
    setVal('cfgAgentName', profile.agentName);
    setVal('cfgAgentRole', profile.agentRole);
    setVal('cfgPhone', profile.phone);
    setVal('cfgHours', profile.hours);
    setVal('cfgLanguages', profile.languages);
    setVal('cfgVoice', profile.voice || 'Aoede');
    setVal('cfgBookingLabel', profile.bookingLabel);
    setVal('cfgTagline', profile.tagline);
    setVal('cfgGreeting', profile.greeting);
    setVal('cfgAddress', profile.address);
    setVal('cfgEmergencyRule', profile.emergencyOrUrgentRule);
    setVal('cfgCustomInstructions', profile.customInstructions);
    setVal('cfgPolicies', Array.isArray(profile.policiesAndFaqs) ? profile.policiesAndFaqs.join('\n') : '');

    const autoEl = document.getElementById('cfgAutoAnswer');
    const bookEl = document.getElementById('cfgBookingEnabled');
    if (autoEl) autoEl.checked = Boolean(profile.autoAnswer);
    if (bookEl) bookEl.checked = Boolean(profile.bookingEnabled);

    const catList = document.getElementById('cfgCatalogList');
    if (catList) {
        catList.innerHTML = '';
        (profile.catalog || []).forEach(addSettingsCatalogRow);
    }
    const staffList = document.getElementById('cfgStaffList');
    if (staffList) {
        staffList.innerHTML = '';
        (profile.staff || []).forEach(addSettingsStaffRow);
    }

    const prev = document.getElementById('compiledPromptPreview');
    if (prev && compiledPrompt) prev.textContent = compiledPrompt;

    const badge = document.getElementById('settingsSyncBadge');
    if (badge) badge.textContent = `Active: ${profile.businessName} (${profile.businessType})`;
}

function renderMcpPanel(mcp) {
    if (!mcp) return;
    currentMcpInfo = mcp;
    const ep = document.getElementById('mcpEndpointDisplay');
    const tok = document.getElementById('mcpTokenDisplay');
    const badge = document.getElementById('mcpStatusBadge');
    const sum = document.getElementById('mcpToolsSummary');
    const list = document.getElementById('mcpToolsList');
    if (ep) ep.textContent = mcp.endpoint;
    if (tok) {
        tok.dataset.realToken = mcp.token || '';
        tok.textContent = tok.dataset.masked === 'false' ? (mcp.token || '') : '••••••••••••••••••••••';
    }
    if (badge) badge.textContent = `MCP Live · ${mcp.toolCount || 0} Tools`;
    if (sum) sum.textContent = `View all ${mcp.toolCount || 0} MCP Tools & ${(mcp.resources || []).length} Resources`;
    if (list && Array.isArray(mcp.tools)) {
        list.innerHTML = mcp.tools.map(t => `
            <div class="mcp-tool-chip">
                <code>${esc(t.name)}</code>
                <p>${esc(t.description)}</p>
            </div>
        `).join('');
    }
    renderMcpConfigSnippet();
}

function renderMcpConfigSnippet() {
    const pre = document.getElementById('mcpConfigSnippetPre');
    if (!pre || !currentMcpInfo) return;
    const endpoint = currentMcpInfo.endpoint;
    const token = currentMcpInfo.token || 'YOUR_MCP_TOKEN';
    const baseUrl = endpoint.replace(/\/mcp$/, '');

    const configObj = activeMcpConfigTab === 'http'
        ? {
            mcpServers: {
                'compass-openline': {
                    serverUrl: endpoint,
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                },
            },
        }
        : {
            mcpServers: {
                'compass-openline': {
                    command: 'node',
                    args: ['<path-to-repo>/ai-receptionist/mcp-server.js'],
                    env: {
                        COMPASS_URL: baseUrl,
                        COMPASS_MCP_TOKEN: token,
                    },
                },
            },
        };
    pre.textContent = JSON.stringify(configObj, null, 2);
}

function switchMcpConfigTab(tab, btn) {
    activeMcpConfigTab = tab;
    document.querySelectorAll('.mcp-config-tabs .interval-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mcpTab === tab);
    });
    if (btn) btn.classList.add('active');
    renderMcpConfigSnippet();
}

function toggleMcpTokenMask() {
    const tok = document.getElementById('mcpTokenDisplay');
    const btn = document.getElementById('toggleMcpTokenBtn');
    if (!tok) return;
    const isMasked = tok.dataset.masked !== 'false';
    tok.dataset.masked = isMasked ? 'false' : 'true';
    tok.textContent = isMasked ? (tok.dataset.realToken || '') : '••••••••••••••••••••••';
    if (btn) btn.textContent = isMasked ? 'Hide' : 'Show';
}

async function copyMcpToken() {
    const val = document.getElementById('mcpTokenDisplay')?.dataset.realToken || '';
    if (!val) return;
    await navigator.clipboard.writeText(val);
    showToast('MCP Bearer token copied!', 'success');
}

async function copyTextEl(id, toastMsg) {
    const text = document.getElementById(id)?.textContent || '';
    if (!text) return;
    await navigator.clipboard.writeText(text);
    showToast(toastMsg || 'Copied!', 'success');
}

async function copyMcpConfigSnippet() {
    const text = document.getElementById('mcpConfigSnippetPre')?.textContent || '';
    if (!text) return;
    await navigator.clipboard.writeText(text);
    showToast('MCP client config copied!', 'success');
}

async function copyFormatSpec() {
    if (!currentFormatSpec) return;
    await navigator.clipboard.writeText(JSON.stringify(currentFormatSpec, null, 2));
    showToast('JSON format schema copied! Paste it into Claude or any external AI.', 'success');
}

function downloadFormatSpec() {
    if (!currentFormatSpec) return;
    const blob = new Blob([JSON.stringify(currentFormatSpec, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'compass-business-profile-format.json';
    a.click();
    URL.revokeObjectURL(a.href);
}

function exportCurrentProfileJson() {
    if (!currentBusinessProfile) return;
    const blob = new Blob([JSON.stringify(currentBusinessProfile, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(currentBusinessProfile.brandName || 'compass').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-profile.json`;
    a.click();
    URL.revokeObjectURL(a.href);
}

async function loadBusinessSettings(force = false) {
    if (!force && businessSettingsLoaded) return;
    try {
        const res = await fetch('/api/settings/profile');
        if (res.status === 401) { window.location.href = '/login.html'; return; }
        if (!res.ok) return;
        const data = await res.json();
        businessSettingsLoaded = true;
        currentFormatSpec = data.formatSpec || null;
        const pre = document.getElementById('formatSpecPre');
        if (pre && currentFormatSpec) pre.textContent = JSON.stringify(currentFormatSpec, null, 2);
        populateSettingsForm(data.profile, data.compiledPrompt);
        renderMcpPanel(data.mcp);
    } catch (err) {
        if (force) showToast('Failed to load Settings profile.', 'error');
    }
}

function readVisualSettingsPayload() {
    const getVal = id => (document.getElementById(id)?.value || '').trim();
    const catalog = [];
    document.querySelectorAll('#cfgCatalogList .dyn-row').forEach(row => {
        const name = row.querySelector('.cat-name')?.value.trim();
        if (!name) return;
        catalog.push({
            name,
            category: row.querySelector('.cat-cat')?.value.trim() || 'General',
            priceOrFee: row.querySelector('.cat-price')?.value.trim() || '',
            details: row.querySelector('.cat-details')?.value.trim() || '',
        });
    });
    const staff = [];
    document.querySelectorAll('#cfgStaffList .dyn-row').forEach(row => {
        const name = row.querySelector('.staff-name')?.value.trim();
        if (!name) return;
        staff.push({
            name,
            role: row.querySelector('.staff-role')?.value.trim() || '',
            availability: row.querySelector('.staff-avail')?.value.trim() || '',
        });
    });
    const policiesAndFaqs = getVal('cfgPolicies').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return {
        brandName: getVal('cfgBrandName'),
        businessName: getVal('cfgBusinessName'),
        businessType: getVal('cfgBusinessType'),
        agentName: getVal('cfgAgentName'),
        agentRole: getVal('cfgAgentRole'),
        phone: getVal('cfgPhone'),
        hours: getVal('cfgHours'),
        languages: getVal('cfgLanguages'),
        voice: getVal('cfgVoice') || 'Aoede',
        bookingLabel: getVal('cfgBookingLabel'),
        tagline: getVal('cfgTagline'),
        greeting: getVal('cfgGreeting'),
        address: getVal('cfgAddress'),
        autoAnswer: Boolean(document.getElementById('cfgAutoAnswer')?.checked),
        bookingEnabled: Boolean(document.getElementById('cfgBookingEnabled')?.checked),
        emergencyOrUrgentRule: getVal('cfgEmergencyRule'),
        customInstructions: getVal('cfgCustomInstructions'),
        catalog,
        staff,
        policiesAndFaqs,
    };
}

async function saveVisualBusinessSettings() {
    const btn1 = document.getElementById('saveSettingsBtn');
    const btn2 = document.getElementById('topSaveSettingsBtn');
    [btn1, btn2].forEach(b => { if (b) b.disabled = true; });
    try {
        const payload = readVisualSettingsPayload();
        const res = await fetch('/api/settings/profile', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profile: payload, replaceAll: true }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Save failed');
        populateSettingsForm(data.profile, data.compiledPrompt);
        loadAgentSettings(true);
        const synced = data.openlineSync?.ok;
        showToast(
            synced
                ? `Saved "${data.profile.businessName}" & synced live to OpenLine!`
                : `Saved "${data.profile.businessName}" (OpenLine sync warning: ${data.openlineSync?.error || 'retry shortly'})`,
            synced ? 'success' : 'info'
        );
    } catch (err) {
        showToast(err.message || 'Could not save settings.', 'error');
    } finally {
        [btn1, btn2].forEach(b => { if (b) b.disabled = false; });
    }
}

async function importBusinessProfileJson() {
    const rawText = document.getElementById('settingsImportJson')?.value || '';
    if (!rawText.trim()) {
        showToast('Paste the JSON returned by your external AI agent first.', 'error');
        return;
    }
    const btn = document.getElementById('importJsonBtn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/settings/profile/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rawText, replaceAll: true }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Import failed');
        populateSettingsForm(data.profile, data.compiledPrompt);
        loadAgentSettings(true);
        const synced = data.openlineSync?.ok;
        showToast(
            synced
                ? `Loaded "${data.profile.businessName}" (${data.profile.businessType}) & synced live to OpenLine!`
                : `Loaded "${data.profile.businessName}" locally (OpenLine sync: ${data.openlineSync?.error || 'pending'})`,
            synced ? 'success' : 'info'
        );
    } catch (err) {
        showToast(err.message || 'Invalid JSON format.', 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
}

function handleProfileFileUpload(event) {
    const file = event.target?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
        const ta = document.getElementById('settingsImportJson');
        if (ta) ta.value = String(reader.result || '');
        showToast(`Loaded ${file.name} — click Apply JSON to sync.`, 'info');
    };
    reader.readAsText(file);
    event.target.value = '';
}

async function resetBusinessProfile() {
    if (!confirm('Reset back to the default Compass Health Clinic profile and sync to OpenLine?')) return;
    try {
        const res = await fetch('/api/settings/profile/reset', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Reset failed');
        populateSettingsForm(data.profile, data.compiledPrompt);
        loadAgentSettings(true);
        showToast('Reset to default Compass Health Clinic profile & synced to OpenLine.', 'success');
    } catch (err) {
        showToast(err.message || 'Reset failed.', 'error');
    }
}

async function forceSyncOpenLine() {
    try {
        const res = await fetch('/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sync_to_openline', arguments: {} } }),
        });
        const data = await res.json();
        const text = data?.result?.content?.[0]?.text || '{}';
        const parsed = JSON.parse(text);
        showToast(parsed.ok ? 'Synced active business profile live to OpenLine!' : `Sync error: ${parsed.openlineSync?.error || 'failed'}`, parsed.ok ? 'success' : 'error');
    } catch (err) {
        showToast('Sync failed: ' + err.message, 'error');
    }
}

async function testMcpServer() {
    try {
        const res = await fetch('/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        const data = await res.json();
        const count = data?.result?.tools?.length || 0;
        if (res.ok && count > 0) {
            showToast(`MCP Server online! ${count} live tools responding at /mcp.`, 'success');
        } else {
            throw new Error(data?.error?.message || 'Unexpected MCP response');
        }
    } catch (err) {
        showToast('MCP test failed: ' + err.message, 'error');
    }
}

// Initial boot
updateDialModeUi(false);
fetchAdminMe();
loadBusinessSettings(false);
fetchRecordings(true);
fetchAppointments(true);
updateCellularStatus(true);
loadAgentSettings(false);
pollActiveCall();
checkGoogleAuth();
fetchAnalytics(true);
fetchGeminiUsage(true);
fetchLatency(true);
initWebSocket();

setInterval(() => fetchAppointments(false), 60_000);
setInterval(() => fetchRecordings(false), 20_000);
setInterval(() => updateCellularStatus(false), 20_000);
setInterval(() => pollActiveCall(), 4_000);
setInterval(() => fetchGeminiUsage(false), 30_000);
setInterval(() => fetchLatency(false), 30_000);
setInterval(() => checkGoogleAuth(), 5 * 60 * 1000);
setInterval(() => fetchAnalytics(false), 3 * 60 * 1000);

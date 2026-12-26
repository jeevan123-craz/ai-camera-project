// ── Fix: Override GOOGLE_API_KEY before any SDK loads ──────────────────────
require('dotenv').config();
if (process.env.GEMINI_API_KEY) {
    process.env.GOOGLE_API_KEY = process.env.GEMINI_API_KEY;
}

// ── Crash Protection: never let a puppeteer error kill the process ──────────
process.on('uncaughtException', (err) => {
    console.error('⚠️  Uncaught Exception (server kept alive):', err.message);
});
process.on('unhandledRejection', (reason) => {
    console.error('⚠️  Unhandled Rejection (server kept alive):', reason?.message || reason);
});

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { google } = require('googleapis');
const { EdgeTTS } = require('node-edge-tts');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const ai = require('./ai');
const calendar = require('./calendar');
const sheets = require('./sheets');
const gmail = require('./gmail');
const cronJobs = require('./cronJobs');
const twilio = require('twilio');
const storage = require('./storage');
const cloudStorage = require('./cloudStorage');
const businessProfile = require('./businessProfile');
const { createMcpHandler, MCP_TOOLS, MCP_RESOURCES } = require('./mcpHandler');
const { DualTrackPcmRecorder, verifyOpenlineSignature } = require('./callAudio');

// Setup Twilio Client
let twilioClient = null;
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
    twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    console.log('📞 Twilio Client Initialized');
}

// WhatsApp Web integration (disabled automatically on Render or when DISABLE_WHATSAPP=true)
const whatsappDisabled = process.env.DISABLE_WHATSAPP === 'true' || process.env.RENDER === 'true';
const whatsapp = whatsappDisabled
    ? {
        isReady: false,
        qrCode: null,
        on: () => {},
        sendDirectMessage: async () => false,
        start: () => { console.log('📱 WhatsApp integration disabled.'); }
    }
    : require('./whatsapp');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });
const audioWss = new WebSocket.Server({ noServer: true });

function parseCookieHeader(cookieHeader) {
    const out = {};
    if (!cookieHeader) return out;
    for (const part of String(cookieHeader).split(';')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    }
    return out;
}

app.use(express.urlencoded({ extended: false }));
app.use(express.json({
    verify: (req, _res, buf) => {
        if (req.originalUrl && req.originalUrl.startsWith('/api/openline/webhook')) {
            req.rawBody = buf.toString('utf8');
        }
    }
}));
app.use(cookieParser());
app.set('trust proxy', 1);

// ── Rate Limiting for Chat ──
const chatLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 10, // Limit each IP to 10 requests per minute
    message: { error: 'Too many requests from this IP, please try again after a minute' },
    standardHeaders: true,
    legacyHeaders: false,
});

// ── Cookie Auth for Admin (30-day signed sessions, Google Sign-In & Email+Password OTP) ──
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'compass123';
const AUTH_TOKEN = crypto.createHmac('sha256', ADMIN_PASSWORD).update('compass-admin-session-v3').digest('hex');
const pendingLoginStates = new Map(); // state -> createdAt ms (10 min expiry)
const pendingEmailSignups = new Map(); // email -> { name, email, password, code, expiresAt }

function signAdminSession(user) {
    const payload = Buffer.from(JSON.stringify({
        email: user.email || 'admin',
        name: user.name || 'Admin',
        picture: user.picture || '',
        method: user.method || 'password',
        iat: Date.now(),
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', AUTH_TOKEN).update(payload).digest('base64url');
    return `${payload}.${sig}`;
}

function verifyAdminSession(cookieVal) {
    if (!cookieVal) return null;
    if (cookieVal === AUTH_TOKEN) {
        return { email: 'admin', name: 'Administrator', picture: '', method: 'password' };
    }
    const parts = String(cookieVal).split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = crypto.createHmac('sha256', AUTH_TOKEN).update(payload).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
        return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch (_) {
        return null;
    }
}

function setAdminSessionCookie(req, res, user) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('admin_token', signAdminSession(user), {
        httpOnly: true,
        sameSite: 'lax',
        secure: isHttps,
        maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    });
}

function hashPasswordScrypt(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return { salt, hash };
}

function verifyPasswordScrypt(password, salt, expectedHash) {
    if (!salt || !expectedHash) return false;
    const actual = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function getClientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
    return req.ip || req.socket?.remoteAddress || '';
}

const adminAuth = (req, res, next) => {
    const session = verifyAdminSession(req.cookies?.admin_token);
    if (session) {
        req.adminUser = session;
        next();
    } else {
        if (req.path.startsWith('/api/')) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        res.redirect('/login.html');
    }
};

// Protect admin routes before serving static files
app.get('/admin', adminAuth, (_req, res) => res.redirect('/admin.html'));
app.get('/admin/', adminAuth, (_req, res) => res.redirect('/admin.html'));
app.get('/admin.html', adminAuth, (_req, _res, next) => {
    next();
});

app.get('/api/me', adminAuth, (req, res) => {
    res.json({
        user: req.adminUser,
        sheetUrl: sheets.getSpreadsheetUrl(),
    });
});

// Email / Username + Password Sign-In
app.post('/api/login', (req, res) => {
    const { username, email, password } = req.body || {};
    const identifier = String(email || username || '').trim().toLowerCase();
    if (!password) return res.status(400).json({ error: 'Password is required.' });

    // 1. Registered email + password account
    if (identifier && identifier.includes('@')) {
        const account = storage.findAdminUserByEmail(identifier);
        if (account && account.passwordHash && verifyPasswordScrypt(password, account.salt, account.passwordHash)) {
            storage.upsertAdminUser({ ...account, lastLoginAt: new Date().toISOString() });
            cloudStorage.saveAdminUsers(storage.listAdminUsers()).catch(() => {});
            setAdminSessionCookie(req, res, {
                email: account.email,
                name: account.name,
                picture: account.picture || '',
                method: 'Email + Password',
            });
            sheets.logAdminUser({
                method: 'Email Sign-In',
                name: account.name,
                email: account.email,
                verified: account.verified,
                googleId: 'email-user',
                picture: account.picture || '',
                ip: getClientIp(req),
            }).catch(() => {});
            return res.json({ success: true, user: { name: account.name, email: account.email } });
        }
    }

    // 2. Built-in admin password fallback
    const userOk = !identifier || identifier === 'admin';
    const acceptedPasswords = process.env.ADMIN_PASSWORD
        ? [process.env.ADMIN_PASSWORD]
        : ['compass123', 'medguard123'];
    if (userOk && acceptedPasswords.includes(password)) {
        const adminUser = { email: 'admin@compass', name: 'Administrator', picture: '', method: 'Admin Password' };
        setAdminSessionCookie(req, res, adminUser);
        sheets.logAdminUser({
            method: 'Admin Password',
            name: 'Administrator',
            email: 'admin',
            verified: true,
            googleId: 'admin',
            ip: getClientIp(req),
        }).catch(() => {});
        return res.json({ success: true, user: adminUser });
    }
    res.status(401).json({ error: 'Invalid email/username or password' });
});

// Step 1 of Email + Password Setup: send real 6-digit verification code via Gmail
app.post('/api/auth/register-start', async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!name || name.length < 2) return res.status(400).json({ error: 'Please enter your full name.' });
    if (!gmail.isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

    const code = String(crypto.randomInt(100000, 999999));
    pendingEmailSignups.set(email, {
        name,
        email,
        password,
        code,
        expiresAt: Date.now() + 10 * 60 * 1000,
    });
    // Prune expired pending signups
    for (const [k, v] of pendingEmailSignups) {
        if (v.expiresAt < Date.now()) pendingEmailSignups.delete(k);
    }

    const sent = await gmail.sendVerificationOtpEmail(email, { name, code });
    if (!sent) {
        return res.status(502).json({
            error: 'Could not send verification email right now. Use Continue with Google, or re-authenticate Google Services in Admin first.',
        });
    }
    return res.json({ ok: true, message: `Verification code sent to ${email}` });
});

// Step 2 of Email + Password Setup: verify OTP, save user to SQLite + Cloudflare KV + Google Sheet
app.post('/api/auth/register-verify', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const pending = pendingEmailSignups.get(email);
    if (!pending) return res.status(400).json({ error: 'No pending verification found. Please request a new code.' });
    if (pending.expiresAt < Date.now()) {
        pendingEmailSignups.delete(email);
        return res.status(400).json({ error: 'Verification code expired. Please request a new one.' });
    }
    if (pending.code !== code) {
        return res.status(400).json({ error: 'Incorrect verification code. Please check your email and try again.' });
    }
    pendingEmailSignups.delete(email);

    const { salt, hash } = hashPasswordScrypt(pending.password);
    const savedUser = storage.upsertAdminUser({
        email: pending.email,
        name: pending.name,
        passwordHash: hash,
        salt,
        authMethod: 'Email + OTP Verified',
        verified: true,
    });
    cloudStorage.saveAdminUsers(storage.listAdminUsers()).catch(() => {});

    // Persist verified user details into the "Admin Users" tab of the same Google Sheet
    sheets.logAdminUser({
        method: 'Email Sign-Up (OTP Verified)',
        name: savedUser.name,
        email: savedUser.email,
        verified: true,
        googleId: 'email-verified',
        ip: getClientIp(req),
    }).catch(() => {});

    setAdminSessionCookie(req, res, {
        email: savedUser.email,
        name: savedUser.name,
        picture: '',
        method: 'Email + OTP Verified',
    });
    addLog('Admin', 'system', `New verified account created & logged to Google Sheets: ${savedUser.name} (${savedUser.email})`, 'auth');
    return res.json({ success: true, user: { name: savedUser.name, email: savedUser.email } });
});

// Real Google Sign-In for Admin Login Page (reuses already-registered /oauth2callback!)
app.get('/api/auth/google-login', (_req, res) => {
    try {
        const state = 'login:' + crypto.randomBytes(16).toString('hex');
        pendingLoginStates.set(state, Date.now() + 10 * 60 * 1000);
        for (const [k, exp] of pendingLoginStates) {
            if (exp < Date.now()) pendingLoginStates.delete(k);
        }
        const oauth = googleAuth.createFreshOAuthClient();
        const url = oauth.generateAuthUrl({
            access_type: 'online',
            scope: ['openid', 'email', 'profile'],
            prompt: 'select_account',
            state,
        });
        res.redirect(url);
    } catch (err) {
        console.error('Google Sign-In init failed:', err.message || err);
        res.redirect('/login.html?error=' + encodeURIComponent('Google Sign-In is not configured on this server.'));
    }
});

app.post('/api/logout', (_req, res) => {
    res.clearCookie('admin_token');
    res.json({ success: true });
});

// ── Google OAuth Re-authentication (from the admin page, no restart needed) ──
const googleAuth = require('./googleAuth');
let pendingAuthState = null; // CSRF guard for the OAuth round-trip

// Health check: does the current token still work? (Testing-mode refresh tokens
// die every ~7 days — this is what the admin card polls.)
app.get('/api/auth/status', adminAuth, async (req, res) => {
    const status = { healthy: false, authorizedAt: null, daysLeft: null, error: null };
    try {
        const stat = fs.statSync(googleAuth.TOKEN_PATH);
        status.authorizedAt = stat.mtime.toISOString();
        // Testing-mode refresh tokens last 7 days from issue; mtime ≈ issue time.
        const ageDays = (Date.now() - stat.mtime.getTime()) / 86400000;
        status.daysLeft = Math.max(0, +(7 - ageDays).toFixed(1));
    } catch (_) {
        status.error = 'token.json missing';
        return res.json(status);
    }
    try {
        // Live probe — returns cached access token if valid, else refreshes.
        // A dead refresh token surfaces here as invalid_grant.
        await googleAuth.getAuthClient().getAccessToken();
        status.healthy = true;
    } catch (err) {
        status.error = err.message || String(err);
    }
    res.json(status);
});

// Kicks off the consent flow: admin clicks the button → this redirects to Google.
app.get('/api/auth/start', adminAuth, (req, res) => {
    pendingAuthState = crypto.randomBytes(16).toString('hex');
    const url = googleAuth.getAuthClient().generateAuthUrl({
        access_type: 'offline',
        scope: googleAuth.SCOPES,
        prompt: 'consent', // force a brand-new refresh token every time
        state: pendingAuthState,
    });
    res.redirect(url);
});

// Google redirects back here after consent (same path auth.js used, so the
// redirect URI registered in credentials.json keeps working unchanged).
app.get('/oauth2callback', async (req, res) => {
    const { code, state, error } = req.query;
    const page = (title, body, ok) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title>
        <style>body{font-family:system-ui,sans-serif;background:#0a0910;color:#e7e4ee;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
        .card{max-width:420px;text-align:center;padding:2.5rem;border:1px solid ${ok ? 'rgba(16,185,129,0.4)' : 'rgba(244,63,94,0.4)'};border-radius:16px;background:rgba(255,255,255,0.03)}
        h1{font-size:1.3rem;margin:0 0 0.75rem}p{color:#9a95ab;font-size:0.9rem;line-height:1.6;margin:0}</style></head>
        <body><div class="card"><h1>${title}</h1><p>${body}</p></div></body></html>`;

    if (error) {
        if (typeof state === 'string' && state.startsWith('login:')) {
            return res.redirect('/login.html?error=' + encodeURIComponent(`Google Sign-In failed: ${error}`));
        }
        return res.send(page('❌ Authentication failed', `Google returned: ${error}. Close this tab and try again from the admin page.`, false));
    }

    // Branch A: Admin "Continue with Google" Sign-In -> fetch profile, log to "Admin Users" Sheet tab, sign in!
    if (typeof state === 'string' && state.startsWith('login:')) {
        const exp = pendingLoginStates.get(state);
        pendingLoginStates.delete(state);
        if (!code || !exp || exp < Date.now()) {
            return res.redirect('/login.html?error=' + encodeURIComponent('Google sign-in session expired. Please try again.'));
        }
        try {
            const oauth = googleAuth.createFreshOAuthClient();
            const { tokens } = await oauth.getToken(code);
            oauth.setCredentials(tokens);
            const oauth2 = google.oauth2({ version: 'v2', auth: oauth });
            const profileRes = await oauth2.userinfo.get();
            const profile = profileRes.data || {};
            const email = String(profile.email || '').trim().toLowerCase();
            const name = String(profile.name || email.split('@')[0] || 'Google User').trim();
            if (!email) {
                return res.redirect('/login.html?error=' + encodeURIComponent('Google did not return an email address.'));
            }

            // Optional allowlist via ADMIN_ALLOWED_EMAILS env var
            const allowRaw = (process.env.ADMIN_ALLOWED_EMAILS || '').trim();
            if (allowRaw) {
                const allowed = allowRaw.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
                if (!allowed.includes(email)) {
                    return res.redirect('/login.html?error=' + encodeURIComponent(`Access restricted for ${email}.`));
                }
            }

            const savedUser = storage.upsertAdminUser({
                email,
                name,
                authMethod: 'Google Sign-In',
                googleId: profile.id || '',
                picture: profile.picture || '',
                verified: profile.verified_email !== false,
            });
            cloudStorage.saveAdminUsers(storage.listAdminUsers()).catch(() => {});

            // Save verified user details to the "Admin Users" tab inside the SAME Google Spreadsheet!
            sheets.logAdminUser({
                method: 'Google Sign-In',
                name: savedUser.name,
                email: savedUser.email,
                verified: savedUser.verified,
                googleId: savedUser.googleId || '',
                picture: savedUser.picture || '',
                ip: getClientIp(req),
            }).catch(() => {});

            setAdminSessionCookie(req, res, {
                email: savedUser.email,
                name: savedUser.name,
                picture: savedUser.picture || '',
                method: 'Google Sign-In',
            });
            addLog('Admin', 'system', `Signed in via Google: ${savedUser.name} (${savedUser.email}) — logged to Google Sheets`, 'auth');
            return res.redirect('/admin.html');
        } catch (err) {
            console.error('Google Sign-In callback failed:', err.message || err);
            return res.redirect('/login.html?error=' + encodeURIComponent('Google Sign-In failed: ' + (err.message || 'Unknown error')));
        }
    }

    // Branch B: Clinic Google Workspace (Calendar/Sheets/Gmail) OAuth Re-authentication
    if (!code || !state || state !== pendingAuthState) {
        return res.status(403).send(page('❌ Invalid request', 'This authentication link is stale or invalid. Close this tab and click Re-authenticate on the admin page again.', false));
    }
    pendingAuthState = null; // single-use

    try {
        const { tokens } = await googleAuth.getAuthClient().getToken(code);
        googleAuth.saveToken(tokens);
        res.send(page('✅ Google re-authenticated!', 'Calendar, Sheets, and Gmail are live again — no restart needed. You can close this tab and return to the admin dashboard.', true));
    } catch (err) {
        console.error('OAuth code exchange failed:', err.message || err);
        res.status(500).send(page('❌ Token exchange failed', `${err.message || 'Unknown error'}. Close this tab and try again from the admin page.`, false));
    }
});

// ── Analytics: aggregate the Google Sheets booking log for the admin charts ──
app.get('/api/analytics', adminAuth, async (req, res) => {
    try {
        const rows = await sheets.getAllAppointmentRows();

        // Booking trend — last 14 days by log timestamp (IST calendar days)
        const dayKey = d => d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' });
        const trendDays = [];
        for (let i = 13; i >= 0; i--) {
            trendDays.push(dayKey(new Date(Date.now() - i * 86400000)));
        }
        const trendCounts = Object.fromEntries(trendDays.map(k => [k, 0]));

        const byDoctor = {};
        const byMode = { WhatsApp: 0, Browser: 0 };
        const byHour = {}; // appointment hour of day (IST)
        const byReason = {};

        for (const r of rows) {
            const logged = new Date(r.timestamp);
            if (!isNaN(logged.getTime())) {
                const k = dayKey(logged);
                if (k in trendCounts) trendCounts[k]++;
            }

            const doc = (r.doctor && r.doctor !== 'Any') ? r.doctor : 'Unassigned';
            byDoctor[doc] = (byDoctor[doc] || 0) + 1;

            if ((r.mode || '').startsWith('WhatsApp')) byMode.WhatsApp++;
            else byMode.Browser++;

            const appt = new Date(r.apptTime);
            if (!isNaN(appt.getTime())) {
                const hour = parseInt(appt.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }), 10);
                byHour[hour] = (byHour[hour] || 0) + 1;
            }

            const reason = (r.reason || '').trim();
            if (reason) {
                // Collapse triage summaries to their first clause so variants group together
                const short = reason.split(/[,.;–—-]/)[0].trim().toLowerCase();
                if (short) byReason[short] = (byReason[short] || 0) + 1;
            }
        }

        const topDoctors = Object.entries(byDoctor)
            .sort((a, b) => b[1] - a[1]).slice(0, 8)
            .map(([doctor, count]) => ({ doctor, count }));

        const topReasons = Object.entries(byReason)
            .sort((a, b) => b[1] - a[1]).slice(0, 5)
            .map(([reason, count]) => ({ reason, count }));

        // Clinic hours 9→18 IST for the peak-hours chart
        const peakHours = [];
        for (let h = 9; h <= 18; h++) {
            peakHours.push({ hour: `${h > 12 ? h - 12 : h}${h >= 12 ? 'PM' : 'AM'}`, count: byHour[h] || 0 });
        }

        res.json({
            totalBookings: rows.length,
            trend: trendDays.map(day => ({ day, count: trendCounts[day] })),
            topDoctors,
            byMode,
            peakHours,
            topReasons,
        });
    } catch (err) {
        console.error('Analytics error:', err.message || err);
        res.status(500).json({ error: 'Failed to compute analytics' });
    }
});

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// ── Live Logs Array & Voice Recordings (Real SQLite-backed SIM Calls) ──
const callLogs = storage.getLogs(100);
const sessionPhones = {};
const RECORDINGS_DIR = path.join(__dirname, 'public', 'recordings');
if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

let voiceRecordings = storage.getRecordings(50);
const activeRecorders = new Map(); // callId -> { id, finish, updateStatus }
const loggedTranscriptCalls = new Set();

function refreshRecordingsCache() {
    voiceRecordings = storage.getRecordings(50);
    return voiceRecordings;
}

function normalizePhoneTail(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
}

function lookupPatientNameByPhone(phone) {
    const tail = normalizePhoneTail(phone);
    if (!tail) return null;
    for (const apt of cachedAppointments) {
        if (apt.phone && normalizePhoneTail(apt.phone) === tail && apt.patientName) {
            return apt.patientName;
        }
    }
    for (const row of cachedSheetRows) {
        if (row.phone && normalizePhoneTail(row.phone) === tail && row.patient) {
            return row.patient;
        }
    }
    return null;
}

function formatCallTimeIst(date = new Date()) {
    try {
        return date.toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            day: '2-digit',
            month: 'short',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
        });
    } catch (_) {
        return date.toISOString();
    }
}

async function fetchAndAttachTranscript(callId, recordingId, attempt = 1) {
    if (!callId) return;
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    try {
        const resp = await fetch(`${openlineUrl}/v1/calls/${encodeURIComponent(callId)}/transcript`, {
            headers: { 'Authorization': `Bearer ${openlineKey}` },
            signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) return;
        const data = await resp.json();
        const lines = Array.isArray(data.transcript) ? data.transcript : [];
        const rawUsage = data.usage && typeof data.usage === 'object' ? data.usage : null;
        const hasMetrics = Boolean(rawUsage && (rawUsage.totalTokens > 0 || rawUsage.latency?.turnsMeasured > 0 || rawUsage.latency?.firstGreetingMs > 0));
        const usage = hasMetrics ? { ...rawUsage, latency: data.latency || rawUsage.latency || undefined } : null;
        if (lines.length === 0 && !usage) {
            if (attempt < 2) {
                setTimeout(() => void fetchAndAttachTranscript(callId, recordingId, attempt + 1), 3000).unref();
            }
            return;
        }

        storage.updateRecordingTranscript(callId, lines, usage);
        if (!loggedTranscriptCalls.has(callId)) {
            loggedTranscriptCalls.add(callId);
            if (loggedTranscriptCalls.size > 200) loggedTranscriptCalls.clear();
            for (const line of lines.slice(0, 20)) {
                if (!line?.text) continue;
                const role = (line.speaker || line.role) === 'caller' ? 'user' : 'ai';
                addLog('OpenLine', role, line.text, callId);
            }
        }
        const updated = storage.getRecordingById(recordingId) || storage.getRecordingByCallId(callId);
        if (updated && cloudStorage.isEnabled()) {
            cloudStorage.uploadRecordingMeta(updated).catch(() => {});
        }
        refreshRecordingsCache();
        broadcastDashboardUpdate();
    } catch (err) {
        console.warn(`[CallRecorder] Transcript fetch skipped for ${callId}:`, err.message);
    }
}

function recordCallAudio(callId, patientName, dialPhone, doctorName = 'Compass Team', reason = 'SIM Voice Call', options = {}) {
    const direction = options.direction === 'incoming' ? 'incoming' : 'outgoing';
    const initialStatus = options.initialStatus || 'In Call (Recording...)';
    const deviceLabel = options.deviceLabel || null;
    const provider = options.provider || (deviceLabel
        ? `${deviceLabel} · Gemini Live`
        : (direction === 'incoming' ? 'Incoming SIM · Gemini Live' : 'Outbound SIM · Gemini Live'));

    // Deduplicate if already actively recording this callId
    const existingActive = activeRecorders.get(callId);
    if (existingActive) {
        existingActive.updateStatus(initialStatus, patientName);
        return storage.getRecordingById(existingActive.id);
    }

    const existingRow = storage.getRecordingByCallId(callId);
    const recordingId = existingRow ? existingRow.id : ('rec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
    const wavFilePath = path.join(RECORDINGS_DIR, `${recordingId}.wav`);

    const saved = storage.upsertRecording({
        id: recordingId,
        callId,
        direction,
        patientName: patientName || (direction === 'incoming' ? 'Incoming Caller' : 'Patient'),
        phone: dialPhone || 'Unknown',
        doctorName,
        time: existingRow?.time || formatCallTimeIst(new Date()),
        reason,
        provider,
        status: initialStatus,
        timestamp: existingRow?.timestamp || new Date().toISOString(),
    });
    refreshRecordingsCache();
    broadcastDashboardUpdate();

    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    const wsBase = openlineUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const wsUrl = `${wsBase}/v1/calls/${encodeURIComponent(callId)}/media?mode=listen`;

    const recorder = new DualTrackPcmRecorder();
    let ws = null;
    let isFinished = false;
    let safetyTimer = null;

    const finishRecording = (statusOverride = null) => {
        if (isFinished) return;
        isFinished = true;
        if (safetyTimer) clearTimeout(safetyTimer);
        activeRecorders.delete(callId);
        try { ws?.close(); } catch (_) {}

        const { wavBuffer, durationSec, pcmBytes } = recorder.buildWav();
        const finalStatus = statusOverride
            ? (pcmBytes === 0 && statusOverride === 'Completed' ? 'Missed / No Audio' : statusOverride)
            : (pcmBytes > 0 ? 'Completed' : 'Missed / No Audio');

        if (wavBuffer.length > 44) {
            try { fs.writeFileSync(wavFilePath, wavBuffer); } catch (_) {}
        }

        const savedRec = storage.saveRecordingAudio(recordingId, wavBuffer, { durationSec, status: finalStatus });
        refreshRecordingsCache();
        console.log(`[CallRecorder] Saved call ${callId} (${pcmBytes} PCM bytes, ${durationSec}s, status=${finalStatus})`);
        broadcastDashboardUpdate();

        // Persist permanently to Cloudflare KV so Render deploys/restarts never wipe call audio
        if (cloudStorage.isEnabled() && savedRec) {
            (async () => {
                if (wavBuffer.length > 44) {
                    const audioOk = await cloudStorage.uploadRecordingAudio(recordingId, wavBuffer);
                    if (audioOk) console.log(`[CloudStorage] Backed up WAV for ${recordingId} (${wavBuffer.length} bytes)`);
                }
                const metaOk = await cloudStorage.uploadRecordingMeta(savedRec);
                if (metaOk) console.log(`[CloudStorage] Backed up metadata for ${recordingId}`);
            })().catch(() => {});
        }

        // Fetch Gemini Live conversation transcript once OpenLine finishes persisting it
        setTimeout(() => void fetchAndAttachTranscript(callId, recordingId, 1), 1500).unref();
    };

    const updateStatus = (newStatus, updatedPatientName) => {
        if (isFinished) return;
        const current = storage.getRecordingById(recordingId);
        if (!current) return;
        storage.upsertRecording({
            ...current,
            patientName: (updatedPatientName && current.patientName === 'Incoming Caller') ? updatedPatientName : current.patientName,
            status: newStatus,
        });
        refreshRecordingsCache();
        broadcastDashboardUpdate();
    };

    activeRecorders.set(callId, { id: recordingId, finish: finishRecording, updateStatus });

    // Safety cap (16 min) in case the remote gateway restarts without closing cleanly
    safetyTimer = setTimeout(() => finishRecording(), 16 * 60 * 1000);
    safetyTimer.unref();

    try {
        ws = new WebSocket(wsUrl, { headers: { 'x-api-key': openlineKey } });

        ws.on('open', () => {
            console.log(`[CallRecorder] Attached dual-channel listen monitor to ${direction} call ${callId}`);
        });

        ws.on('message', (data, isBinary) => {
            if (isBinary && Buffer.isBuffer(data) && data.length > 1) {
                // Byte 0 is channel (0x01 = remote caller, 0x02 = AI agent); bytes 1..N = 16 kHz PCM
                recorder.pushFrame(data[0], data.subarray(1));
            } else if (!isBinary) {
                try {
                    const ctrl = JSON.parse(data.toString());
                    if (ctrl.type === 'start') {
                        updateStatus('In Call (Recording...)');
                    } else if (ctrl.type === 'clear') {
                        recorder.clearAgent();
                    } else if (ctrl.type === 'stop') {
                        finishRecording();
                    }
                } catch (_) {}
            }
        });

        ws.on('close', () => finishRecording());
        ws.on('error', (err) => {
            console.warn(`[CallRecorder] Monitor socket error on ${callId}:`, err.message);
            finishRecording();
        });
    } catch (err) {
        console.error('[CallRecorder] Failed to attach recorder:', err.message);
        finishRecording('Recording Error');
    }

    return saved;
}

async function placeConfirmationCall(patientName, patientPhone, doctorName, timeIso, reason) {
    if (!patientPhone) return { success: false, error: 'No phone' };
    const cleanDigits = String(patientPhone).replace(/\D/g, '');
    const dialPhone = cleanDigits.length === 10 ? cleanDigits : (cleanDigits.length > 10 ? cleanDigits.slice(-10) : cleanDigits);

    let readableTime = timeIso;
    try {
        const d = new Date(timeIso);
        readableTime = d.toLocaleString('en-US', {
            timeZone: 'Asia/Kolkata',
            weekday: 'long',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
        });
    } catch (e) {
        readableTime = timeIso;
    }

    const openlineUrl = process.env.OPENLINE_URL || 'http://127.0.0.1:8989';
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';

    try {
        // Set dynamic conversational instructions for Axis:
        await fetch(`${openlineUrl}/v1/agent`, {
            method: 'PUT',
            headers: {
                'Authorization': `Bearer ${openlineKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                ownerName: 'Compass Health Clinic',
                about: `You are Axis, the warm, natural, friendly virtual AI receptionist for Compass Health Clinic calling patient ${patientName} on their phone.
Appointment Details:
- Patient Name: ${patientName}
- Doctor: ${doctorName}
- Date & Time: ${readableTime}
- Reason: ${reason}
- Clinic Address: 123 Health Ave, Medical District, NY 10001 (Mon-Fri 9:00 AM - 6:00 PM, Sat 10:00 AM - 2:00 PM)

Call Instructions:
1. When the call connects, immediately greet ${patientName} warmly and casually: "Hey ${patientName}! This is Axis calling from Compass Clinic. Just calling to confirm your appointment with ${doctorName} on ${readableTime} — how's it going?"
2. Actively listen to whatever ${patientName} says and respond naturally in real time!
3. If they confirm the appointment, thank them warmly and advise arriving 10 minutes early.
4. If they want to change or reschedule the appointment, ask for their preferred time and use the reschedule_appointment tool.
5. If they ask about clinic location, parking, or directions, explain our address (123 Health Ave, Medical District) and offer to email directions using the send_clinic_location tool.
6. If they need to cancel, politely cancel using the cancel_appointment tool.
7. Speak concisely and naturally (1 to 2 sentences per response). Never read long robotic paragraphs. Listen carefully!`
            })
        }).catch(() => {});

        // Place physical cellular call via Nothing Phone 2a Jio 4G SIM
        const callRes = await fetch(`${openlineUrl}/v1/calls`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${openlineKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ to: dialPhone, agent: true })
        });

        if (callRes.ok) {
            const data = await callRes.json();
            const callId = data.call?.id;
            if (callId) {
                // Attach live monitor to record the interactive conversation
                recordCallAudio(callId, patientName, dialPhone, doctorName, reason);
                addLog('OpenLine', 'system', `Initiated live interactive cellular call (listening & talking) to ${patientName} at ${dialPhone}`, callId);
                return { success: true, callId, phone: dialPhone };
            }
        } else {
            const errText = await callRes.text();
            console.error('[ConfirmationCall] OpenLine call failed:', callRes.status, errText);
            return { success: false, error: errText };
        }
    } catch (err) {
        console.error('[ConfirmationCall] Failed to call:', err.message);
        return { success: false, error: err.message };
    }
    return { success: false, error: 'Call failed' };
}

// ── High Performance In-Memory Cache for Calendar & Appointments ──
let cachedAppointments = [];
let cachedAvailableSlots = [];
let cachedSheetRows = [];
let lastCalendarFetchTime = 0;
const CACHE_TTL_MS = 60 * 1000; // 60 seconds

async function refreshCalendarCache(force = false) {
    const now = Date.now();
    if (!force && now - lastCalendarFetchTime < CACHE_TTL_MS && cachedAppointments.length > 0) {
        return;
    }
    try {
        const [appts, slots, sheetsData] = await Promise.all([
            calendar.getAllAppointments().catch(() => cachedAppointments),
            calendar.getAvailableSlots().catch(() => cachedAvailableSlots),
            sheets.getAllAppointmentRows().catch(() => cachedSheetRows)
        ]);
        if (appts) cachedAppointments = appts;
        if (slots) cachedAvailableSlots = slots;
        if (sheetsData) cachedSheetRows = sheetsData;
        lastCalendarFetchTime = now;
    } catch (e) {
        console.warn('[Cache] Background refresh error:', e.message);
    }
}

// Initialize cache on startup and refresh every 60s in background
refreshCalendarCache(true);
setInterval(() => { refreshCalendarCache(false); }, CACHE_TTL_MS);

async function logAppointmentWithRetry(sheetArgs) {
    try {
        const logged = await sheets.logAppointment(...sheetArgs);
        if (logged) return true;
    } catch (error) {
        console.error('Google Sheets sync threw:', error.message || error);
    }
    storage.enqueue('appointment_sheet', { args: sheetArgs });
    console.error('Calendar booking succeeded; queued Sheets sync for retry.');
    return false;
}

function sendConfirmationEmailWithRetry(email, details) {
    gmail.sendAppointmentConfirmation(email, details).then(sent => {
        if (!sent) storage.enqueue('appointment_email', { email, details });
    }).catch(err => {
        storage.enqueue('appointment_email', { email, details });
        console.error('Appointment confirmation email queued for retry:', err.message || err);
    });
}

function addLog(source, role, text, sessionId, extra = {}) {
    const log = { source, role, text, sessionId, timestamp: new Date().toISOString(), extra };
    callLogs.unshift(log);
    if (callLogs.length > 100) callLogs.pop();
    storage.addLog(log);
    broadcastDashboardUpdate();
}

// ── Instant synchronous broadcast for dashboard (uses memory cache) ──
function broadcastDashboardUpdate() {
    const data = JSON.stringify({
        appointments: cachedAppointments,
        availableSlots: cachedAvailableSlots,
        logs: callLogs,
        recordings: voiceRecordings,
        whatsappStatus: {
            ready: whatsapp.isReady,
            qr: whatsapp.qrCode
        }
    });
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(data);
        }
    });
}

// ── WebSocket Upgrade Router (Dashboard + Authenticated Manual Live Call Audio Bridge) ──
server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.pathname === '/ws/live-audio') {
        const cookies = parseCookieHeader(req.headers.cookie);
        if (!verifyAdminSession(cookies.admin_token)) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }
        audioWss.handleUpgrade(req, socket, head, (ws) => {
            audioWss.emit('connection', ws, req, parsedUrl);
        });
        return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
    });
});

audioWss.on('connection', (browserWs, _req, parsedUrl) => {
    const callId = parsedUrl.searchParams.get('callId');
    if (!callId) {
        browserWs.close(4000, 'Missing callId');
        return;
    }
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    const wsBase = openlineUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const upstreamUrl = `${wsBase}/v1/calls/${encodeURIComponent(callId)}/media`;

    const upstream = new WebSocket(upstreamUrl, { headers: { 'x-api-key': openlineKey } });
    console.log(`[LiveAudioBridge] Admin manual mic connected to call ${callId}`);

    upstream.on('open', () => {
        if (browserWs.readyState === WebSocket.OPEN) {
            browserWs.send(JSON.stringify({ type: 'bridge_ready', callId }));
        }
    });

    upstream.on('message', (data, isBinary) => {
        if (browserWs.readyState === WebSocket.OPEN) {
            browserWs.send(data, { binary: isBinary });
        }
    });

    upstream.on('close', (code, reason) => {
        if (browserWs.readyState === WebSocket.OPEN) {
            browserWs.send(JSON.stringify({ type: 'stop', callId, reason: String(reason || 'upstream_closed') }));
            browserWs.close(1000, 'upstream_closed');
        }
    });

    upstream.on('error', (err) => {
        console.warn(`[LiveAudioBridge] Upstream error for ${callId}:`, err.message);
        if (browserWs.readyState === WebSocket.OPEN) {
            browserWs.send(JSON.stringify({ type: 'error', message: err.message }));
            browserWs.close(1011, 'upstream_error');
        }
    });

    browserWs.on('message', (data, isBinary) => {
        if (upstream.readyState === WebSocket.OPEN) {
            upstream.send(data, { binary: isBinary });
        }
    });

    browserWs.on('close', () => {
        try { upstream.close(); } catch (_) {}
        console.log(`[LiveAudioBridge] Admin manual mic disconnected from call ${callId}`);
    });
});

wss.on('connection', (ws) => {
    console.log('Dashboard client connected');
    const data = JSON.stringify({
        appointments: cachedAppointments,
        availableSlots: cachedAvailableSlots,
        logs: callLogs,
        recordings: voiceRecordings,
        whatsappStatus: {
            ready: whatsapp.isReady,
            qr: whatsapp.qrCode
        }
    });
    ws.send(data);
    refreshCalendarCache(false);
});

// ── WhatsApp Listeners ──
whatsapp.on('log', (data) => {
    addLog(data.source, data.role, data.text, data.phone);
});
whatsapp.on('qr_received', () => { broadcastDashboardUpdate(); });
whatsapp.on('ready', () => { broadcastDashboardUpdate(); });
whatsapp.on('booking_updated', () => { broadcastDashboardUpdate(); });

// ── REST API: WhatsApp Status ──
app.get('/api/whatsapp-status', (req, res) => {
    res.json({ ready: whatsapp.isReady, qr: whatsapp.qrCode });
});

// ── REST API: Tunnel URL (for Android app cross-network connectivity) ──
app.get('/api/tunnel-url', (req, res) => {
    const tunnelFile = path.join(__dirname, '.tunnel-url');
    try {
        if (fs.existsSync(tunnelFile)) {
            const url = fs.readFileSync(tunnelFile, 'utf8').trim();
            res.json({ url, active: true });
        } else {
            res.json({ url: null, active: false });
        }
    } catch {
        res.json({ url: null, active: false });
    }
});


// ── Browser Call Endpoint ──────────────────────────────────────────────────
app.post('/chat', chatLimiter, async (req, res) => {
    const { sessionId, message, language, phone } = req.body;

    if (!sessionId || !message || !message.trim()) {
        return res.status(400).json({ error: 'sessionId and message are required.' });
    }

    if (phone && phone.trim()) {
        sessionPhones[sessionId] = phone.trim();
    }
    // Auto-capture 10-digit phone number if user typed/spoke it
    const phoneMatch = message.trim().match(/(?:\+?91[\s-]?)?([6-9]\d{9})/);
    if (phoneMatch) {
        sessionPhones[sessionId] = phoneMatch[1];
    }

    const ip = req.ip || req.connection?.remoteAddress || 'Unknown IP';
    const userAgent = req.headers['user-agent'] || 'Unknown Device';

    addLog('Browser', 'user', message.trim(), sessionId, { ip, userAgent });

    try {
        let aiResponse = await ai.processUserInput(sessionId, message.trim(), language, null);

        const bookRegex = /\[BOOK:\s*([^\]]+)\]/i;
        const match = aiResponse.match(bookRegex);
        let booked = false;
        let callInitiated = false;
        let confirmationPhone = null;

        if (match) {
            const [time, patientName, reason, doctorNameRaw, email, tagPhone] = match[1].split('|').map(s => (s || '').trim());
            const doctorName = doctorNameRaw || 'Any';
            const patientPhone = tagPhone || sessionPhones[sessionId] || phone || '';
            confirmationPhone = patientPhone;

            const result = await calendar.bookAppointment(patientName, time, reason, doctorName, email);
            if (result.success) {
                // Log real phone number to Google Sheets column C
                await logAppointmentWithRetry([patientName, patientPhone || 'N/A', time, "Browser Chat", doctorName, reason, email]);
                booked = true;
                refreshCalendarCache(true).then(() => broadcastDashboardUpdate()).catch(() => {});

                if (email && gmail.isValidEmail(email)) {
                    const tokenNumber = gmail.tokenFromEventId(result.eventId);
                    sendConfirmationEmailWithRetry(email, { patientName, time, doctorName, reason, tokenNumber });
                }

                // Trigger physical cellular confirmation call with ElevenLabs natural voice!
                if (patientPhone) {
                    placeConfirmationCall(patientName, patientPhone, doctorName, time, reason)
                        .then(res => {
                            if (res.success) {
                                console.log(`[ConfirmationCall] Call successfully initiated to ${patientPhone}`);
                            }
                        })
                        .catch(err => console.error('[ConfirmationCall] Call error:', err));
                    callInitiated = true;
                }
            }
            aiResponse = aiResponse.replace(bookRegex, '').trim();
        }

        const cancelRegex = /\[CANCEL:\s*(.*?)\]/i;
        const cancelMatch = aiResponse.match(cancelRegex);
        if (cancelMatch) {
            const patientName = cancelMatch[1].trim();
            const cancelResult = await calendar.cancelAppointment(patientName);
            aiResponse = aiResponse.replace(cancelRegex, '').trim();
            if (cancelResult.success) {
                booked = true;
                refreshCalendarCache(true).then(() => broadcastDashboardUpdate()).catch(() => {});
            } else {
                console.error(`Cancel failed for "${patientName}": ${cancelResult.message}`);
                aiResponse += ` (Note: I couldn't find an appointment under that name to cancel — please double check the name or contact the clinic.)`;
            }
        }

        const rescheduleRegex = /\[RESCHEDULE:\s*(.*?)\|(.*?)\|(.*?)\|(.*?)(?:\|(.*?))?\]/i;
        const rescheduleMatch = aiResponse.match(rescheduleRegex);
        if (rescheduleMatch) {
            const oldTime     = rescheduleMatch[1].trim();
            const newTime     = rescheduleMatch[2].trim();
            const patientName = rescheduleMatch[3].trim();
            const reason      = rescheduleMatch[4].trim();
            const doctorName  = rescheduleMatch[5] ? rescheduleMatch[5].trim() : 'Any';
            const result = await calendar.rescheduleAppointment(oldTime, newTime, patientName, reason, doctorName);
            if (result.success) {
                await logAppointmentWithRetry([patientName, sessionPhones[sessionId] || phone || "Browser", newTime, "Browser Chat Reschedule", doctorName, reason]);
                booked = true;
                refreshCalendarCache(true).then(() => broadcastDashboardUpdate()).catch(() => {});
            }
            aiResponse = aiResponse.replace(rescheduleRegex, '').trim();
        }

        const waRegex = /\[SEND_WHATSAPP:\s*([^\]]+)\]/i;
        const waMatch = aiResponse.match(waRegex);
        if (waMatch) {
            const phoneNumber = waMatch[1].trim();
            const messageToSend = `Hello from Compass Health Clinic! Here is the information you requested:\n\n📍 *Location:* 123 Health Ave, Medical District, NY 10001\n🚨 *Emergency Hotline:* 911 or +1-800-MED-HELP\n🕒 *Hours:* Mon-Fri, 9am - 6pm\n\nThank you for choosing Compass!`;
            whatsapp.sendDirectMessage(phoneNumber, messageToSend);
            aiResponse = aiResponse.replace(waRegex, '').trim();
            console.log(`[INFO] Sent WhatsApp clinic details to ${phoneNumber}`);
        }

        const codeRedRegex = /\[CODE_RED:\s*(.*?)\]/i;
        const codeRedMatch = aiResponse.match(codeRedRegex);
        if (codeRedMatch) {
            const reason = codeRedMatch[1].trim();
            aiResponse = aiResponse.replace(codeRedRegex, '').trim();
            addLog('System', 'emergency', `CODE RED INITIATED: ${reason}`, sessionId, { type: 'code_red', reason });
            console.log(`[EMERGENCY] Code Red triggered for reason: ${reason}`);
        }

        addLog('Browser', 'ai', aiResponse, sessionId);
        broadcastDashboardUpdate();
        res.json({ reply: aiResponse, booked, callInitiated, phone: confirmationPhone });

    } catch (err) {
        console.error('Error in /chat:', err);
        res.status(500).json({ error: 'AI processing failed. Please try again.' });
    }
});

// ── Free Neural TTS Endpoint ───────────────────────────────────────────────
app.post('/api/tts', async (req, res) => {
    try {
        const { text, lang } = req.body;
        if (!text) return res.status(400).json({ error: 'Text is required' });

        const voice = lang === 'ta-IN' ? 'ta-IN-PallaviNeural' : 'en-US-JennyNeural';
        const tts = new EdgeTTS({
            voice: voice,
            lang: lang || 'en-US',
            outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
        });

        const tmpFilePath = path.join(os.tmpdir(), `tts-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`);
        
        await tts.ttsPromise(text, tmpFilePath);
        
        const stat = fs.statSync(tmpFilePath);
        res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': stat.size
        });
        
        const readStream = fs.createReadStream(tmpFilePath);
        readStream.pipe(res);
        readStream.on('end', () => {
            fs.unlinkSync(tmpFilePath); // cleanup
        });
    } catch (err) {
        console.error('TTS Error:', err);
        res.status(500).json({ error: 'TTS generation failed' });
    }
});

// ── ElevenLabs Browser TTS Endpoint ────────────────────────────────────────
app.post('/api/tts-elevenlabs', async (req, res) => {
    try {
        const { text, lang } = req.body;
        if (!text) return res.status(400).json({ error: 'Text is required' });

        const apiKey = process.env.ELEVENLABS_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'ElevenLabs API key not configured' });

        const voiceId = process.env.ELEVENLABS_VOICE_ID || 'hpp4J3VqNfWAUOO0d1Us';
        const modelId = lang === 'ta-IN' ? 'eleven_multilingual_v2' : 'eleven_flash_v2_5';

        const elResponse = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
            method: 'POST',
            headers: {
                'xi-api-key': apiKey,
                'Content-Type': 'application/json',
                'Accept': 'audio/mpeg',
            },
            body: JSON.stringify({
                text,
                model_id: modelId,
                voice_settings: {
                    stability: 0.5,
                    similarity_boost: 0.75,
                    style: 0.3,
                }
            })
        });

        if (!elResponse.ok) {
            const errText = await elResponse.text();
            console.error('ElevenLabs browser TTS error:', errText);
            return res.status(502).json({ error: 'ElevenLabs TTS failed' });
        }

        const audioBuffer = Buffer.from(await elResponse.arrayBuffer());
        res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': audioBuffer.length
        });
        res.end(audioBuffer);
    } catch (err) {
        console.error('ElevenLabs TTS Error:', err);
        res.status(500).json({ error: 'ElevenLabs TTS generation failed' });
    }
});

// ── Twilio Call Endpoints ───────────────────────────────────────────────

// Sanitize AI response for phone TTS: strip tags and convert ISO dates to spoken form
function sanitizeForSpeech(text) {
    text = text.replace(/\[TABLE:\s*[^\]]*\]/gi, '');
    text = text.replace(/\[DOCTORS_CHART:\s*[^\]]*\]/gi, '');
    text = text.replace(/\[SEND_WHATSAPP:\s*[^\]]*\]/gi, '');

    text = text.replace(/\b(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(:\d{2})?(\.\d+)?Z?\b/g, (match) => {
        try {
            const d = new Date(match);
            if (isNaN(d.getTime())) return match;
            const now = new Date();
            const today = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
            const target = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
            const todayDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
            const targetDate = new Date(target.getFullYear(), target.getMonth(), target.getDate());
            const dayDiff = Math.round((targetDate - todayDate) / 86400000);
            let dayStr;
            if (dayDiff === 0) dayStr = 'today';
            else if (dayDiff === 1) dayStr = 'tomorrow';
            else if (dayDiff === 2) dayStr = 'day after tomorrow';
            else dayStr = d.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'long', month: 'long', day: 'numeric' });
            const hour = parseInt(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }), 10);
            const timeStr = d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
            let period = '';
            if (hour < 12) period = ' morning';
            else if (hour < 17) period = ' afternoon';
            else period = ' evening';
            return `${dayStr}${period} at ${timeStr}`;
        } catch (e) { return match; }
    });

    // Strip markdown formatting that TTS would read literally
    text = text.replace(/\*\*(.*?)\*\*/g, '$1'); // bold
    text = text.replace(/\*(.*?)\*/g, '$1');     // italic
    text = text.replace(/#{1,6}\s*/g, '');       // headers
    text = text.replace(/[-*]\s+/g, ', ');       // bullet points
    text = text.replace(/\s{2,}/g, ' ').trim();
    return text;
}

// ── ElevenLabs TTS ─────────────────────────────────────────────────────
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || 'hpp4J3VqNfWAUOO0d1Us'; // Bella (Professional, Bright, Warm)

// Serve generated audio files
const TTS_AUDIO_DIR = path.join(os.tmpdir(), 'medguard-tts');
if (!fs.existsSync(TTS_AUDIO_DIR)) fs.mkdirSync(TTS_AUDIO_DIR, { recursive: true });
app.use('/tts-audio', express.static(TTS_AUDIO_DIR));

// Cleanup old TTS files every 5 minutes
setInterval(() => {
    try {
        const files = fs.readdirSync(TTS_AUDIO_DIR);
        const now = Date.now();
        for (const file of files) {
            const filePath = path.join(TTS_AUDIO_DIR, file);
            const stat = fs.statSync(filePath);
            if (now - stat.mtimeMs > 5 * 60 * 1000) fs.unlinkSync(filePath);
        }
    } catch (e) { /* ignore cleanup errors */ }
}, 5 * 60 * 1000);

async function generateElevenLabsAudio(text, language = 'en-US') {
    const voiceId = ELEVENLABS_VOICE_ID;
    // Use multilingual model for Tamil, flash for English (lower latency)
    const modelId = language === 'ta-IN' ? 'eleven_multilingual_v2' : 'eleven_flash_v2_5';

    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
        method: 'POST',
        headers: {
            'xi-api-key': ELEVENLABS_API_KEY,
            'Content-Type': 'application/json',
            'Accept': 'audio/mpeg',
        },
        body: JSON.stringify({
            text,
            model_id: modelId,
            voice_settings: {
                stability: 0.5,
                similarity_boost: 0.75,
                style: 0.3,
            }
        })
    });

    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`ElevenLabs API error (${response.status}): ${errText}`);
    }

    const audioBuffer = Buffer.from(await response.arrayBuffer());
    const filename = `tts-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`;
    const filePath = path.join(TTS_AUDIO_DIR, filename);
    fs.writeFileSync(filePath, audioBuffer);
    return filename;
}

// Helper: build TwiML that either plays ElevenLabs audio or falls back to Polly
async function speakWithTwiml(twiml, text, baseUrl, language = 'en-US') {
    if (ELEVENLABS_API_KEY) {
        try {
            const filename = await generateElevenLabsAudio(text, language);
            const audioUrl = `${baseUrl}/tts-audio/${filename}`;
            twiml.play(audioUrl);
            console.log(`[ElevenLabs] Generated audio: ${filename}`);
            return;
        } catch (err) {
            console.error('[ElevenLabs] TTS failed, falling back to Polly:', err.message);
        }
    }
    // Fallback to Twilio's built-in Polly voice
    twiml.say({ voice: 'Polly.Joanna' }, text);
}

// Get the base URL for this server (ngrok or localhost)
function getBaseUrl(req) {
    const tunnelFile = path.join(__dirname, '.tunnel-url');
    if (fs.existsSync(tunnelFile)) {
        return fs.readFileSync(tunnelFile, 'utf8').trim();
    }
    return process.env.APP_BASE_URL || `${req.protocol}://${req.headers.host}`;
}

// ── OpenLine Gateway Webhook (Real-time Incoming & Outbound Call Recording + Logs) ──
app.post('/api/openline/webhook', (req, res) => {
    const secret = process.env.OPENLINE_WEBHOOK_SECRET || process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    const sig = req.header('x-openline-signature');
    const ts = req.header('x-openline-timestamp');
    if (sig && !verifyOpenlineSignature(req.rawBody || JSON.stringify(req.body || {}), ts, sig, secret)) {
        console.warn('[OpenLine Webhook] Invalid HMAC signature rejected.');
        return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const { event, device, call } = req.body || {};
    if (!event || !call?.id) {
        return res.status(400).json({ error: 'Missing event or call.id' });
    }

    const direction = call.direction === 'incoming' ? 'incoming' : 'outgoing';
    const remoteNumber = call.remoteNumber || 'Unknown';
    const existingRow = storage.getRecordingByCallId(call.id);
    const matchedName = lookupPatientNameByPhone(remoteNumber);
    const patientName = existingRow?.patientName && existingRow.patientName !== 'Incoming Caller'
        ? existingRow.patientName
        : (matchedName || (direction === 'incoming' ? 'Incoming Caller' : 'Outbound Caller'));

    const modelName = device?.name || device?.health?.model || 'SIM Gateway';
    const carrier = device?.health?.carrier ? ` (${device.health.carrier})` : '';
    const deviceLabel = `${modelName}${carrier}`;

    if (event === 'call.new' || event === 'call.ringing' || event === 'call.dialing') {
        const initialStatus = event === 'call.ringing' ? 'Ringing (Auto-Answering...)' : 'Dialing...';
        recordCallAudio(
            call.id,
            patientName,
            remoteNumber,
            'Axis AI Receptionist',
            direction === 'incoming' ? 'Incoming SIM Call' : 'Outbound SIM Call',
            { direction, initialStatus, deviceLabel }
        );
        if (event === 'call.ringing') {
            addLog('OpenLine', 'system', `Incoming SIM call ringing from ${remoteNumber} (${patientName}) on ${deviceLabel}`, call.id);
        }
    } else if (event === 'call.active') {
        recordCallAudio(
            call.id,
            patientName,
            remoteNumber,
            'Axis AI Receptionist',
            direction === 'incoming' ? 'Incoming SIM Call' : 'Outbound SIM Call',
            { direction, initialStatus: 'In Call (Recording...)', deviceLabel }
        );
        addLog('OpenLine', 'system', `SIM call active (${direction}) — ${patientName} (${remoteNumber}) connected to Gemini Live`, call.id);
    } else if (event === 'call.disconnected' || event === 'call.rejected' || event === 'call.failed') {
        const finalStatus = event === 'call.rejected'
            ? 'Rejected'
            : (event === 'call.failed' ? 'Failed' : 'Completed');
        const active = activeRecorders.get(call.id);
        if (active) {
            // Give the media monitor WebSocket a brief grace window to receive its final frames + stop message
            setTimeout(() => active.finish(finalStatus), 650).unref();
        } else if (!existingRow) {
            const recId = 'rec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
            storage.upsertRecording({
                id: recId,
                callId: call.id,
                direction,
                patientName,
                phone: remoteNumber,
                doctorName: 'Axis AI Receptionist',
                time: formatCallTimeIst(new Date()),
                reason: direction === 'incoming' ? 'Incoming SIM Call' : 'Outbound SIM Call',
                provider: `${deviceLabel} · Gemini Live`,
                status: finalStatus === 'Completed' ? 'Missed / No Audio' : finalStatus,
                timestamp: call.createdAt || new Date().toISOString(),
            });
            refreshRecordingsCache();
            broadcastDashboardUpdate();
            setTimeout(() => void fetchAndAttachTranscript(call.id, recId, 1), 1500).unref();
        }
        addLog('OpenLine', 'system', `SIM call ended (${finalStatus}) — ${patientName} (${remoteNumber})`, call.id);
    }

    return res.json({ ok: true, event, callId: call.id });
});

// ── Admin Phone Dialer & Live Call Controls (AI Agent ↔ Manual Mic) ──
app.post('/api/openline/dial', adminAuth, async (req, res) => {
    const { phone, patientName, mode } = req.body || {};
    const rawPhone = String(phone || '').trim();
    const cleaned = rawPhone.replace(/[^\d+*#]/g, '');
    if (!cleaned || cleaned.replace(/\D/g, '').length < 3) {
        return res.status(400).json({ error: 'Enter a valid phone number to dial.' });
    }
    const useManual = mode === 'manual';
    const labelName = String(patientName || '').trim() || rawPhone;
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';

    try {
        const resp = await fetch(`${openlineUrl}/v1/calls`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${openlineKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ to: cleaned, agent: !useManual }),
            signal: AbortSignal.timeout(10000),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
            return res.status(resp.status).json({ error: data.error?.message || data.error || `OpenLine HTTP ${resp.status}` });
        }
        const callId = data.call?.id;
        if (callId) {
            recordCallAudio(
                callId,
                labelName,
                cleaned,
                useManual ? 'Manual Admin Call' : 'Axis AI Receptionist',
                useManual ? 'Manual Mic Dialer Call' : 'AI Dialer Call',
                {
                    direction: 'outgoing',
                    initialStatus: 'Dialing...',
                    provider: useManual ? 'Manual Mic · SIM Gateway' : 'SIM Gateway · Gemini Live',
                }
            );
            addLog('OpenLine', 'system', `Dialed ${labelName} (${cleaned}) in ${useManual ? 'Manual Speak' : 'AI Agent'} mode`, callId);
        }
        return res.json({ success: true, callId, call: data.call, mode: useManual ? 'manual' : 'ai' });
    } catch (e) {
        return res.status(502).json({ error: `OpenLine gateway unreachable: ${e.message}` });
    }
});

app.get('/api/openline/calls/active', adminAuth, async (_req, res) => {
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    try {
        const resp = await fetch(`${openlineUrl}/v1/calls?limit=6`, {
            headers: { Authorization: `Bearer ${openlineKey}` },
            signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) return res.json({ call: null, agent: null });
        const data = await resp.json();
        const liveStates = new Set(['queued', 'dialing', 'ringing', 'active', 'held']);
        const liveCall = (data.calls || []).find(c => liveStates.has(c.state)) || null;
        if (!liveCall) return res.json({ call: null, agent: null });

        let agent = null;
        try {
            const agRes = await fetch(`${openlineUrl}/v1/calls/${encodeURIComponent(liveCall.id)}/agent`, {
                headers: { Authorization: `Bearer ${openlineKey}` },
                signal: AbortSignal.timeout(4000),
            });
            if (agRes.ok) agent = await agRes.json();
        } catch (_) {}
        return res.json({ call: liveCall, agent });
    } catch (e) {
        return res.json({ call: null, agent: null, error: e.message });
    }
});

app.post('/api/openline/calls/:callId/mode', adminAuth, async (req, res) => {
    const callId = req.params.callId;
    const mode = req.body?.mode === 'manual' ? 'manual' : 'ai';
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    try {
        const method = mode === 'manual' ? 'DELETE' : 'POST';
        const resp = await fetch(`${openlineUrl}/v1/calls/${encodeURIComponent(callId)}/agent`, {
            method,
            headers: { Authorization: `Bearer ${openlineKey}` },
            signal: AbortSignal.timeout(6000),
        });
        if (!resp.ok && resp.status !== 204) {
            const data = await resp.json().catch(() => ({}));
            return res.status(resp.status).json({ error: data.error?.message || `OpenLine HTTP ${resp.status}` });
        }
        addLog('Admin', 'system', `Switched live call ${callId} to ${mode === 'manual' ? 'Manual Speak (Mic)' : 'AI Agent (Gemini Live)'}`, callId);
        return res.json({ ok: true, callId, mode });
    } catch (e) {
        return res.status(502).json({ error: `OpenLine error: ${e.message}` });
    }
});

app.post('/api/openline/calls/:callId/:action', adminAuth, async (req, res) => {
    const { callId, action } = req.params;
    const allowed = new Set(['answer', 'hangup', 'hold', 'unhold', 'mute', 'unmute']);
    if (!allowed.has(action)) return res.status(400).json({ error: 'Unsupported call action.' });
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    try {
        const resp = await fetch(`${openlineUrl}/v1/calls/${encodeURIComponent(callId)}/${action}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${openlineKey}` },
            signal: AbortSignal.timeout(6000),
        });
        if (!resp.ok && resp.status !== 202 && resp.status !== 204) {
            const data = await resp.json().catch(() => ({}));
            return res.status(resp.status).json({ error: data.error?.message || `OpenLine HTTP ${resp.status}` });
        }
        return res.json({ ok: true, callId, action });
    } catch (e) {
        return res.status(502).json({ error: `OpenLine error: ${e.message}` });
    }
});

// ── OpenLine AI Voice & Prompt Settings Proxy ─────────────────────────
app.get('/api/openline/agent', adminAuth, async (req, res) => {
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    try {
        const [agentRes, msgRes] = await Promise.all([
            fetch(`${openlineUrl}/v1/agent`, {
                headers: { Authorization: `Bearer ${openlineKey}` },
                signal: AbortSignal.timeout(8000),
            }),
            fetch(`${openlineUrl}/v1/agent/messages?limit=20`, {
                headers: { Authorization: `Bearer ${openlineKey}` },
                signal: AbortSignal.timeout(8000),
            }).catch(() => null),
        ]);
        if (!agentRes.ok) {
            return res.status(agentRes.status).json({ error: `OpenLine returned HTTP ${agentRes.status}` });
        }
        const agentData = await agentRes.json();
        const msgData = msgRes && msgRes.ok ? await msgRes.json().catch(() => ({ messages: [] })) : { messages: [] };
        return res.json({
            configured: Boolean(agentData.configured),
            model: agentData.model || 'gemini-live',
            settings: agentData.settings || {},
            messages: Array.isArray(msgData.messages) ? msgData.messages : [],
        });
    } catch (e) {
        return res.status(502).json({ error: `OpenLine gateway unreachable: ${e.message}` });
    }
});

app.put('/api/openline/agent', adminAuth, async (req, res) => {
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    const body = req.body || {};
    const payload = {};
    if (typeof body.autoAnswer === 'boolean') payload.autoAnswer = body.autoAnswer;
    if (typeof body.ownerName === 'string' && body.ownerName.trim()) payload.ownerName = body.ownerName.trim().slice(0, 120);
    if (typeof body.about === 'string') payload.about = body.about.slice(0, 24000);
    if (typeof body.voice === 'string' && body.voice.trim()) payload.voice = body.voice.trim().slice(0, 40);

    if (Object.keys(payload).length === 0) {
        return res.status(400).json({ error: 'No valid settings provided.' });
    }

    try {
        const resp = await fetch(`${openlineUrl}/v1/agent`, {
            method: 'PUT',
            headers: {
                Authorization: `Bearer ${openlineKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(8000),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
            return res.status(resp.status).json({ error: data.error?.message || data.error || `OpenLine HTTP ${resp.status}` });
        }
        const s = data.settings || payload;
        addLog(
            'Admin',
            'system',
            `Updated AI Receptionist: Auto-Answer ${s.autoAnswer ? 'ON' : 'OFF'}, Voice ${s.voice || 'Aoede'}, Clinic "${s.ownerName || 'Compass'}"`,
            'ai-settings'
        );
        broadcastDashboardUpdate();
        return res.json({ ok: true, settings: s });
    } catch (e) {
        return res.status(502).json({ error: `OpenLine gateway unreachable: ${e.message}` });
    }
});

// ── OpenLine Gateway Status ───────────────────────────────────────────
app.get('/api/openline/status', adminAuth, async (req, res) => {
    const openlineUrl = process.env.OPENLINE_URL || 'http://127.0.0.1:8989';
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    try {
        const resp = await fetch(`${openlineUrl}/v1/devices`, {
            headers: { 'Authorization': `Bearer ${openlineKey}` },
            signal: AbortSignal.timeout(2500)
        });
        if (!resp.ok) return res.status(resp.status).json({ error: 'OpenLine gateway error' });
        const data = await resp.json();
        const activeDevice = (data.devices || []).find(d => d.connected && d.id !== 'mock_phone_test');
        res.json({
            online: Boolean(activeDevice),
            device: activeDevice || null,
            gatewayUrl: openlineUrl
        });
    } catch (e) {
        res.json({
            online: false,
            error: e.message,
            gatewayUrl: openlineUrl
        });
    }
});

app.post('/api/call-patient', adminAuth, async (req, res) => {
    const { patientName, phone } = req.body;
    if (!patientName || !phone) return res.status(400).json({ error: 'Patient name and phone are required.' });

    const cleanDigits = String(phone).replace(/\D/g, '');
    const dialPhone = cleanDigits.length === 10 ? cleanDigits : (cleanDigits.length > 10 ? cleanDigits.slice(-10) : cleanDigits);

    // 1. Try OpenLine Physical SIM Cellular Calling (Nothing Phone 2a Jio 4G SIM)
    const openlineUrl = process.env.OPENLINE_URL || 'http://127.0.0.1:8989';
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';

    try {
        const activeProf = getActiveBusinessProfile();
        const compiled = businessProfile.compileOpenLinePrompt(activeProf);
        await fetch(`${openlineUrl}/v1/agent`, {
            method: 'PUT',
            headers: {
                'Authorization': `Bearer ${openlineKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                ownerName: activeProf.businessName || 'Compass',
                voice: activeProf.voice || 'Aoede',
                about: `${compiled}\n\nOutbound Call Context:\nYou are calling ${patientName} from ${activeProf.businessName}. Greet them warmly by name, listen attentively, and assist with their request.`,
            })
        }).catch(() => {});

        const openlineRes = await fetch(`${openlineUrl}/v1/calls`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${openlineKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ to: dialPhone, agent: true })
        });

        if (openlineRes.ok) {
            const data = await openlineRes.json();
            const callId = data.call?.id;
            if (callId) {
                // Record the conversation for the Admin Portal
                recordCallAudio(callId, patientName, dialPhone, 'Admin Outbound Call', 'Patient Followup & Inquiries', { direction: 'outgoing', initialStatus: 'Dialing...' });
                addLog('OpenLine', 'system', `Initiated live interactive Cellular SIM call to ${patientName} at ${dialPhone}`, callId);
                return res.json({ success: true, callId, provider: 'SIM Gateway · Gemini Live' });
            }
        } else {
            const errText = await openlineRes.text();
            console.error('[OpenLine Outbound Error]:', openlineRes.status, errText);
            return res.status(500).json({ error: `OpenLine Gateway Error: ${errText}` });
        }
    } catch (e) {
        console.warn('OpenLine gateway error:', e.message);
        return res.status(500).json({ error: `OpenLine Gateway unreachable: ${e.message}` });
    }
});

app.post('/api/voice', async (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    const patientName = req.query.patientName || 'there';
    const callSid = req.body.CallSid;
    const baseUrl = getBaseUrl(req);
    
    addLog('Twilio', 'system', `Call connected for ${patientName}`, callSid);
    
    await speakWithTwiml(twiml, `Hey ${patientName}! This is Axis from Compass Clinic. How can I help you today?`, baseUrl);
    twiml.gather({
        input: 'speech',
        action: '/api/voice/process',
        speechTimeout: 'auto',
        language: 'en-US'
    });
    res.type('text/xml');
    res.send(twiml.toString());
});

app.post('/api/voice/process', async (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    const userSpeech = req.body.SpeechResult;
    const callSid = req.body.CallSid;
    const baseUrl = getBaseUrl(req);

    if (!userSpeech) {
        await speakWithTwiml(twiml, "I didn't quite catch that. Could you please repeat?", baseUrl);
        twiml.gather({
            input: 'speech',
            action: '/api/voice/process',
            speechTimeout: 'auto',
            language: 'en-US'
        });
        res.type('text/xml');
        return res.send(twiml.toString());
    }

    addLog('Twilio', 'user', userSpeech, callSid);

    try {
        // Pass channel='phone' so AI uses spoken-friendly language
        let aiResponse = await ai.processUserInput(callSid, userSpeech, 'en-US', null, 'phone');

        // Process MedGuard action tags (side effects only — tags are stripped before speech)
        const bookRegex = /\[BOOK:\s*([^\]]+)\]/i;
        const match = aiResponse.match(bookRegex);
        if (match) {
            const [time, patientName, reason, doctorNameRaw, email] = match[1].split('|').map(s => (s || '').trim());
            const doctorName = doctorNameRaw || 'Any';
            const result = await calendar.bookAppointment(patientName, time, reason, doctorName, email);
            if (result.success) {
                await sheets.logAppointment(patientName, "Phone Call", time, "Twilio Outbound", doctorName, reason, email);
            }
            aiResponse = aiResponse.replace(bookRegex, '').trim();
        }

        const cancelRegex = /\[CANCEL:\s*(.*?)\]/i;
        const cancelMatch = aiResponse.match(cancelRegex);
        if (cancelMatch) {
            const patientName = cancelMatch[1].trim();
            await calendar.cancelAppointment(patientName);
            aiResponse = aiResponse.replace(cancelRegex, '').trim();
        }

        const rescheduleRegex = /\[RESCHEDULE:\s*(.*?)\|(.*?)\|(.*?)\|(.*?)(?:\|(.*?))?\]/i;
        const rescheduleMatch = aiResponse.match(rescheduleRegex);
        if (rescheduleMatch) {
            const oldTime     = rescheduleMatch[1].trim();
            const newTime     = rescheduleMatch[2].trim();
            const patientName = rescheduleMatch[3].trim();
            const reason      = rescheduleMatch[4].trim();
            const doctorName  = rescheduleMatch[5] ? rescheduleMatch[5].trim() : 'Any';
            const result = await calendar.rescheduleAppointment(oldTime, newTime, patientName, reason, doctorName);
            if (result.success) {
                await sheets.logAppointment(patientName, "Phone Call", newTime, "Twilio Reschedule", doctorName, reason);
            }
            aiResponse = aiResponse.replace(rescheduleRegex, '').trim();
        }

        // Sanitize for TTS: convert any remaining ISO dates, strip UI tags
        aiResponse = sanitizeForSpeech(aiResponse);

        addLog('Twilio', 'ai', aiResponse, callSid);
        broadcastDashboardUpdate();

        await speakWithTwiml(twiml, aiResponse, baseUrl);
        twiml.gather({
            input: 'speech',
            action: '/api/voice/process',
            speechTimeout: 'auto',
            language: 'en-US'
        });
    } catch (err) {
        console.error('Error in voice/process:', err);
        await speakWithTwiml(twiml, "I'm sorry, I ran into a small issue. Could you say that again?", baseUrl);
        twiml.gather({
            input: 'speech',
            action: '/api/voice/process',
            speechTimeout: 'auto',
            language: 'en-US'
        });
    }

    res.type('text/xml');
    res.send(twiml.toString());
});

// ── Admin Dashboard Endpoint (Instant Memory-Cached) ─────────────────────────
app.get('/api/appointments', adminAuth, async (req, res) => {
    try {
        const phoneMap = {};
        for (const r of cachedSheetRows) {
            if (r.patient && r.phone && r.phone !== 'N/A' && r.phone !== 'Browser') {
                phoneMap[r.patient.toLowerCase().trim()] = r.phone;
            }
        }

        const sourceAppts = cachedAppointments.length > 0 ? cachedAppointments : await calendar.getAllAppointments();
        const enriched = sourceAppts.map(apt => {
            const cleanName = (apt.patientName || '').toLowerCase().trim();
            const phone = apt.phone || phoneMap[cleanName] || '';
            return { ...apt, phone };
        });

        res.json(enriched);

        // Background non-blocking sync if cache is older than 20 seconds
        if (Date.now() - lastCalendarFetchTime > 20000) {
            refreshCalendarCache(true).then(() => broadcastDashboardUpdate()).catch(() => {});
        }
    } catch (err) {
        console.error('Error fetching appointments:', err);
        res.status(500).json({ error: 'Failed to fetch appointments' });
    }
});

// ── Gemini Live Token Usage Summary (Cloudflare KV persisted + Live OpenLine) ──
function estimateGeminiLiveCostUsd(u) {
    if (!u) return 0;
    const audioIn = Number(u.audioInputTokens || 0);
    const audioOut = Number(u.audioOutputTokens || 0);
    const textIn = Number(u.textInputTokens || 0);
    const textOut = Number(u.textOutputTokens || 0);
    const knownIn = audioIn + textIn;
    const knownOut = audioOut + textOut;
    const prompt = Number(u.promptTokens || 0);
    const resp = Number(u.responseTokens || 0);
    // If modality breakdown is absent, treat input/output conservatively as audio modality
    const effAudioIn = knownIn > 0 ? audioIn : prompt;
    const effTextIn = knownIn > 0 ? textIn : 0;
    const effAudioOut = knownOut > 0 ? audioOut : resp;
    const effTextOut = knownOut > 0 ? textOut : 0;
    // Gemini 2.5 Flash Native Audio reference rates per 1M tokens:
    // Audio in $3.00, Audio out $12.00, Text in $0.50, Text out $2.00
    return (
        (effAudioIn * 3.0) +
        (effAudioOut * 12.0) +
        (effTextIn * 0.5) +
        (effTextOut * 2.0)
    ) / 1_000_000;
}

app.get('/api/gemini-usage', adminAuth, async (_req, res) => {
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';

    // 1. Persisted recordings from SQLite (hydrated from Cloudflare KV)
    const recs = storage.getRecordings(100);
    const byCallId = new Map();
    for (const r of recs) {
        if (r.tokenUsage && r.tokenUsage.totalTokens > 0) {
            const key = r.callId || r.id;
            byCallId.set(key, {
                callId: key,
                recordingId: r.id,
                patientName: r.patientName || 'Caller',
                phone: r.phone || 'Unknown',
                time: r.time || '',
                timestamp: r.timestamp,
                durationSec: r.durationSec || 0,
                ...r.tokenUsage,
                estimatedCostUsd: estimateGeminiLiveCostUsd(r.tokenUsage),
            });
        }
    }

    // 2. Merge live / recent OpenLine usage (captures active calls + any not yet persisted)
    let activeModel = 'gemini-live';
    try {
        const resp = await fetch(`${openlineUrl}/v1/agent/usage?limit=50`, {
            headers: { Authorization: `Bearer ${openlineKey}` },
            signal: AbortSignal.timeout(4000),
        });
        if (resp.ok) {
            const live = await resp.json();
            if (live.model) activeModel = live.model;
            for (const c of live.calls || []) {
                if (!c?.callId || !(c.totalTokens > 0)) continue;
                const existing = byCallId.get(c.callId);
                if (!existing || c.totalTokens > existing.totalTokens) {
                    const rec = storage.getRecordingByCallId(c.callId);
                    byCallId.set(c.callId, {
                        callId: c.callId,
                        recordingId: rec?.id || null,
                        patientName: rec?.patientName || 'Live Call',
                        phone: rec?.phone || 'SIM Call',
                        time: rec?.time || formatCallTimeIst(new Date(c.updatedAt || Date.now())),
                        timestamp: rec?.timestamp || c.updatedAt || new Date().toISOString(),
                        durationSec: rec?.durationSec || 0,
                        ...c,
                        estimatedCostUsd: estimateGeminiLiveCostUsd(c),
                    });
                }
            }
        }
    } catch (_) {}

    const calls = Array.from(byCallId.values()).sort((a, b) =>
        String(b.timestamp || b.updatedAt || '').localeCompare(String(a.timestamp || a.updatedAt || ''))
    );

    const totals = {
        calls: calls.length,
        turns: 0,
        promptTokens: 0,
        responseTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        audioInputTokens: 0,
        audioOutputTokens: 0,
        textInputTokens: 0,
        textOutputTokens: 0,
        estimatedCostUsd: 0,
    };
    for (const c of calls) {
        totals.turns += Number(c.turns || 0);
        totals.promptTokens += Number(c.promptTokens || 0);
        totals.responseTokens += Number(c.responseTokens || 0);
        totals.cachedTokens += Number(c.cachedTokens || 0);
        totals.totalTokens += Number(c.totalTokens || 0);
        totals.audioInputTokens += Number(c.audioInputTokens || 0);
        totals.audioOutputTokens += Number(c.audioOutputTokens || 0);
        totals.textInputTokens += Number(c.textInputTokens || 0);
        totals.textOutputTokens += Number(c.textOutputTokens || 0);
        totals.estimatedCostUsd += Number(c.estimatedCostUsd || 0);
    }

    res.json({
        model: activeModel,
        totals,
        calls,
        aiStudioUrl: 'https://aistudio.google.com/usage',
    });
});

// ── Per-Call & Multi-Interval Call Latency Monitor ────────────────────
const LATENCY_RANGES_MS = {
    '1h': 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
    'all': Infinity,
};

function computeLatencyFromTranscript(transcript) {
    // Fallback derivation for older calls recorded before direct audio-frame latency tracking
    if (!Array.isArray(transcript) || transcript.length < 2) return null;
    const samples = [];
    for (let i = 1; i < transcript.length; i++) {
        const prev = transcript[i - 1];
        const curr = transcript[i];
        const prevIsCaller = (prev?.speaker || prev?.role) === 'caller';
        const currIsAgent = (curr?.speaker || curr?.role) !== 'caller';
        if (prevIsCaller && currIsAgent && prev.at && curr.at) {
            const diff = new Date(curr.at).getTime() - new Date(prev.at).getTime();
            if (diff >= 10 && diff <= 20000) samples.push(diff);
        }
    }
    if (!samples.length) return null;
    const sorted = [...samples].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    return {
        connectLatencyMs: 0,
        firstGreetingMs: 0,
        turnsMeasured: sorted.length,
        avgLatencyMs: Math.round(sum / sorted.length),
        minLatencyMs: sorted[0],
        maxLatencyMs: sorted[sorted.length - 1],
        p95LatencyMs: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
        avgToolLatencyMs: 0,
        samples,
        derived: true,
    };
}

async function computeLatencyReport(rangeInput = '24h') {
    const rangeKey = String(rangeInput || '24h').toLowerCase();
    const windowMs = LATENCY_RANGES_MS[rangeKey] ?? LATENCY_RANGES_MS['24h'];
    const cutoffMs = Number.isFinite(windowMs) ? Date.now() - windowMs : 0;

    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';

    const recs = storage.getRecordings(100);
    const byCallId = new Map();

    for (const r of recs) {
        const lat = r.tokenUsage?.latency || computeLatencyFromTranscript(r.transcript);
        if (!lat || (!lat.turnsMeasured && !lat.firstGreetingMs && !lat.connectLatencyMs)) continue;
        const key = r.callId || r.id;
        byCallId.set(key, {
            callId: key,
            patientName: r.patientName || 'Caller',
            phone: r.phone || 'Unknown',
            time: r.time || '',
            timestamp: r.timestamp || new Date().toISOString(),
            durationSec: r.durationSec || 0,
            ...lat,
        });
    }

    // Merge live OpenLine latency telemetry
    try {
        const resp = await fetch(`${openlineUrl}/v1/agent/usage?limit=50`, {
            headers: { Authorization: `Bearer ${openlineKey}` },
            signal: AbortSignal.timeout(4000),
        });
        if (resp.ok) {
            const live = await resp.json();
            for (const c of live.calls || []) {
                const lat = c?.latency;
                if (!c?.callId || !lat || (!lat.turnsMeasured && !lat.firstGreetingMs && !lat.connectLatencyMs)) continue;
                const existing = byCallId.get(c.callId);
                if (!existing || existing.derived || (lat.turnsMeasured >= (existing.turnsMeasured || 0))) {
                    const rec = storage.getRecordingByCallId(c.callId);
                    byCallId.set(c.callId, {
                        callId: c.callId,
                        patientName: rec?.patientName || 'Live Call',
                        phone: rec?.phone || 'SIM Call',
                        time: rec?.time || formatCallTimeIst(new Date(c.updatedAt || Date.now())),
                        timestamp: rec?.timestamp || c.updatedAt || new Date().toISOString(),
                        durationSec: rec?.durationSec || 0,
                        ...lat,
                    });
                }
            }
        }
    } catch (_) {}

    const allCalls = Array.from(byCallId.values())
        .filter(c => new Date(c.timestamp).getTime() >= cutoffMs)
        .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));

    const allSamples = [];
    let connectSum = 0, connectCount = 0;
    let greetingSum = 0, greetingCount = 0;
    let toolSum = 0, toolCount = 0;

    for (const c of allCalls) {
        if (Array.isArray(c.samples) && c.samples.length) allSamples.push(...c.samples);
        else if (c.avgLatencyMs > 0) allSamples.push(c.avgLatencyMs);
        if (c.connectLatencyMs > 0) { connectSum += c.connectLatencyMs; connectCount++; }
        if (c.firstGreetingMs > 0) { greetingSum += c.firstGreetingMs; greetingCount++; }
        if (c.avgToolLatencyMs > 0) { toolSum += c.avgToolLatencyMs; toolCount++; }
    }

    const sortedAll = [...allSamples].sort((a, b) => a - b);
    const summary = {
        range: rangeKey,
        calls: allCalls.length,
        turnsMeasured: sortedAll.length,
        avgLatencyMs: sortedAll.length ? Math.round(sortedAll.reduce((a, b) => a + b, 0) / sortedAll.length) : 0,
        minLatencyMs: sortedAll.length ? sortedAll[0] : 0,
        maxLatencyMs: sortedAll.length ? sortedAll[sortedAll.length - 1] : 0,
        p95LatencyMs: sortedAll.length ? sortedAll[Math.min(sortedAll.length - 1, Math.floor(sortedAll.length * 0.95))] : 0,
        avgConnectMs: connectCount ? Math.round(connectSum / connectCount) : 0,
        avgGreetingMs: greetingCount ? Math.round(greetingSum / greetingCount) : 0,
        avgToolMs: toolCount ? Math.round(toolSum / toolCount) : 0,
    };

    // Chronological trend points for the interval chart
    const trend = [...allCalls].reverse().slice(-25).map(c => ({
        label: new Date(c.timestamp).toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            ...(rangeKey === '1h' || rangeKey === '6h' || rangeKey === '24h'
                ? { hour: '2-digit', minute: '2-digit', hour12: true }
                : { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }),
        }),
        avgMs: c.avgLatencyMs || 0,
        p95Ms: c.p95LatencyMs || c.avgLatencyMs || 0,
        maxMs: c.maxLatencyMs || c.avgLatencyMs || 0,
        greetingMs: c.firstGreetingMs || 0,
    }));

    return { summary, trend, calls: allCalls };
}

app.get('/api/latency', adminAuth, async (req, res) => {
    const report = await computeLatencyReport(req.query.range || '24h');
    res.json(report);
});

// ═══════════════════════════════════════════════════════════════════════════
// Universal Business Profile Settings & Live OpenLine Sync + MCP Server
// ═══════════════════════════════════════════════════════════════════════════
const MCP_API_KEY = process.env.MCP_API_KEY || process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';

function getActiveBusinessProfile() {
    const saved = storage.getSetting('business_profile');
    if (saved && typeof saved === 'object') {
        return businessProfile.normalizeProfile(saved, businessProfile.DEFAULT_PROFILE);
    }
    return { ...businessProfile.DEFAULT_PROFILE };
}

async function syncProfileToOpenLine(profile) {
    const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
    const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
    const compiledAbout = businessProfile.compileOpenLinePrompt(profile);
    try {
        const resp = await fetch(`${openlineUrl}/v1/agent`, {
            method: 'PUT',
            headers: {
                Authorization: `Bearer ${openlineKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                ownerName: (profile.businessName || profile.brandName || 'Compass').slice(0, 120),
                voice: profile.voice || 'Aoede',
                autoAnswer: Boolean(profile.autoAnswer),
                about: compiledAbout,
            }),
            signal: AbortSignal.timeout(10000),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
            return { ok: false, status: resp.status, error: data.error?.message || data.error || `OpenLine HTTP ${resp.status}` };
        }
        return { ok: true, syncedAt: new Date().toISOString(), settings: data.settings || null };
    } catch (err) {
        return { ok: false, error: err.message || 'OpenLine gateway unreachable' };
    }
}

async function saveAndSyncBusinessProfile(incoming, { replaceAll = false, source = 'Settings' } = {}) {
    const base = replaceAll
        ? {
            ...businessProfile.DEFAULT_PROFILE,
            catalog: [],
            staff: [],
            policiesAndFaqs: [],
            emergencyOrUrgentRule: '',
            customInstructions: '',
        }
        : getActiveBusinessProfile();

    const normalized = businessProfile.normalizeProfile(incoming, base);
    storage.setSetting('business_profile', normalized);
    cloudStorage.saveBusinessProfile(normalized).catch(() => {});
    const openlineSync = await syncProfileToOpenLine(normalized);
    addLog(
        source,
        'system',
        `Updated business profile -> "${normalized.businessName}" (${normalized.businessType}, agent: ${normalized.agentName}, voice: ${normalized.voice})${openlineSync.ok ? ' · synced to OpenLine' : ' · OpenLine sync pending'}`,
        'settings'
    );
    broadcastDashboardUpdate();
    return { profile: normalized, openlineSync };
}

// Public safe subset so web receptionist (/) dynamically reflects the active business
app.get('/api/public/profile', (_req, res) => {
    res.json(businessProfile.getPublicProfileSubset(getActiveBusinessProfile()));
});

// Pure JSON format schema (NO pre-written prompt — external AI fills content in this exact format)
app.get('/api/settings/format', adminAuth, (_req, res) => {
    res.json({
        formatSpec: businessProfile.PROFILE_FORMAT_SPEC,
        validVoices: businessProfile.VALID_VOICES,
    });
});

app.get('/api/settings/profile', adminAuth, (req, res) => {
    const profile = getActiveBusinessProfile();
    const origin = getBaseUrl(req);
    res.json({
        profile,
        formatSpec: businessProfile.PROFILE_FORMAT_SPEC,
        validVoices: businessProfile.VALID_VOICES,
        compiledPrompt: businessProfile.compileOpenLinePrompt(profile),
        mcp: {
            endpoint: `${origin}/mcp`,
            token: MCP_API_KEY,
            toolCount: MCP_TOOLS.length,
            tools: MCP_TOOLS.map(t => ({ name: t.name, description: t.description })),
            resources: MCP_RESOURCES,
        },
    });
});

app.put('/api/settings/profile', adminAuth, async (req, res) => {
    try {
        const body = req.body || {};
        const incoming = body.profile && typeof body.profile === 'object' ? body.profile : body;
        const result = await saveAndSyncBusinessProfile(incoming, {
            replaceAll: Boolean(body.replaceAll),
            source: 'Admin Settings',
        });
        return res.json({
            ok: true,
            profile: result.profile,
            openlineSync: result.openlineSync,
            compiledPrompt: businessProfile.compileOpenLinePrompt(result.profile),
        });
    } catch (err) {
        return res.status(400).json({ error: err.message || 'Invalid profile data.' });
    }
});

app.post('/api/settings/profile/import', adminAuth, async (req, res) => {
    try {
        let parsed;
        if (typeof req.body?.rawText === 'string') {
            parsed = businessProfile.extractJsonFromText(req.body.rawText);
        } else if (req.body?.profile && typeof req.body.profile === 'object') {
            parsed = req.body.profile;
        } else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
            parsed = req.body;
        } else {
            return res.status(400).json({ error: 'Paste valid JSON matching compass_business_profile_v1.' });
        }
        const result = await saveAndSyncBusinessProfile(parsed, {
            replaceAll: req.body?.replaceAll !== false,
            source: 'External AI Import',
        });
        return res.json({
            ok: true,
            profile: result.profile,
            openlineSync: result.openlineSync,
            compiledPrompt: businessProfile.compileOpenLinePrompt(result.profile),
        });
    } catch (err) {
        return res.status(400).json({ error: err.message || 'Failed to parse imported JSON.' });
    }
});

app.post('/api/settings/profile/reset', adminAuth, async (_req, res) => {
    const result = await saveAndSyncBusinessProfile(businessProfile.DEFAULT_PROFILE, {
        replaceAll: true,
        source: 'Admin Settings Reset',
    });
    return res.json({
        ok: true,
        profile: result.profile,
        openlineSync: result.openlineSync,
        compiledPrompt: businessProfile.compileOpenLinePrompt(result.profile),
    });
});

// ── Live Remote MCP Server (Model Context Protocol JSON-RPC 2.0) ───────────
const mcpHandler = createMcpHandler({
    getProfile: () => getActiveBusinessProfile(),
    compilePrompt: (p) => businessProfile.compileOpenLinePrompt(p),
    saveAndSyncProfile: (incoming, opts) => saveAndSyncBusinessProfile(incoming, opts),
    syncProfileToOpenLine: (p) => syncProfileToOpenLine(p),
    getOpenLineStatus: async () => {
        const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
        const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
        try {
            const [devRes, agRes] = await Promise.all([
                fetch(`${openlineUrl}/v1/devices`, { headers: { Authorization: `Bearer ${openlineKey}` }, signal: AbortSignal.timeout(5000) }),
                fetch(`${openlineUrl}/v1/agent`, { headers: { Authorization: `Bearer ${openlineKey}` }, signal: AbortSignal.timeout(5000) }).catch(() => null),
            ]);
            const devData = devRes.ok ? await devRes.json() : { devices: [] };
            const agData = agRes && agRes.ok ? await agRes.json() : null;
            const activeDevice = (devData.devices || []).find(d => d.connected && d.id !== 'mock_phone_test') || null;
            return { online: Boolean(activeDevice), gatewayUrl: openlineUrl, device: activeDevice, agent: agData };
        } catch (err) {
            return { online: false, gatewayUrl: openlineUrl, error: err.message };
        }
    },
    getLatencyReport: (range) => computeLatencyReport(range),
    getRecentCalls: (limit) => storage.getRecordings(limit).map(r => ({
        id: r.id,
        callId: r.callId,
        direction: r.direction,
        caller: r.patientName,
        phone: r.phone,
        time: r.time,
        status: r.status,
        durationSec: r.durationSec,
        transcriptTurns: (r.transcript || []).length,
        transcript: r.transcript || [],
        tokenUsage: r.tokenUsage || null,
    })),
    placeSimCall: async ({ phone, patientName, mode }) => {
        const openlineUrl = (process.env.OPENLINE_URL || 'http://127.0.0.1:8989').replace(/\/+$/, '');
        const openlineKey = process.env.OPENLINE_API_KEY || 'medguard-secret-key-2026';
        const cleanDigits = String(phone || '').replace(/[^\d+]/g, '');
        if (cleanDigits.replace(/\D/g, '').length < 7) return { success: false, error: 'Enter a valid phone number.' };
        try {
            const openlineRes = await fetch(`${openlineUrl}/v1/calls`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${openlineKey}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: cleanDigits, agent: mode !== 'manual' }),
                signal: AbortSignal.timeout(10000),
            });
            const data = await openlineRes.json().catch(() => ({}));
            if (!openlineRes.ok) return { success: false, error: data.error?.message || `OpenLine HTTP ${openlineRes.status}` };
            const callId = data.call?.id;
            if (callId) {
                recordCallAudio(callId, patientName || cleanDigits, cleanDigits, 'MCP Agent Call', 'MCP Outbound Call', {
                    direction: 'outgoing',
                    initialStatus: 'Dialing...',
                });
            }
            return { success: true, callId, call: data.call || null };
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
});

function mcpAuth(req, res, next) {
    // Allow either valid Bearer MCP token OR signed-in Admin Portal cookie
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerKey = String(req.headers['x-api-key'] || '').trim();
    const provided = bearer || headerKey;
    if (provided && provided === MCP_API_KEY) return next();
    if (verifyAdminSession(req.cookies?.admin_token)) return next();
    return res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized. Pass Authorization: Bearer <MCP_API_KEY>.' },
    });
}

app.get('/mcp', mcpAuth, (req, res) => {
    res.json({
        name: mcpHandler.SERVER_INFO.name,
        version: mcpHandler.SERVER_INFO.version,
        protocolVersion: mcpHandler.PROTOCOL_VERSION,
        transport: 'streamable-http',
        endpoint: `${getBaseUrl(req)}/mcp`,
        tools: MCP_TOOLS.map(t => ({ name: t.name, description: t.description })),
        resources: MCP_RESOURCES,
    });
});

app.post('/mcp', mcpAuth, async (req, res) => {
    const body = req.body;
    if (Array.isArray(body)) {
        const responses = [];
        for (const item of body) {
            const out = await mcpHandler.handleRpcMessage(item);
            if (out !== null) responses.push(out);
        }
        if (responses.length === 0) return res.status(204).end();
        return res.json(responses);
    }
    const out = await mcpHandler.handleRpcMessage(body);
    if (out === null) return res.status(204).end();
    return res.json(out);
});

app.delete('/mcp', mcpAuth, (_req, res) => res.status(204).end());

// ── Voice Recordings Endpoints (Real SQLite-backed Audio & Metadata) ───────
app.get('/api/recordings', adminAuth, (req, res) => {
    res.json(refreshRecordingsCache());
});

app.get('/api/recordings/:id/audio', adminAuth, async (req, res) => {
    const id = req.params.id;
    let audioBuf = null;
    const row = storage.getRecordingAudio(id);
    if (row && row.audioBlob && row.audioBlob.length > 44) {
        audioBuf = row.audioBlob;
    } else {
        const safeName = path.basename(id).replace(/[^a-zA-Z0-9._-]/g, '');
        const diskPath = path.join(RECORDINGS_DIR, `${safeName}.wav`);
        if (fs.existsSync(diskPath)) {
            const diskBuf = fs.readFileSync(diskPath);
            if (diskBuf.length > 44) audioBuf = diskBuf;
        }
        if (!audioBuf && cloudStorage.isEnabled()) {
            const cloudBuf = await cloudStorage.downloadRecordingAudio(id);
            if (cloudBuf && cloudBuf.length > 44) {
                audioBuf = cloudBuf;
                const existing = storage.getRecordingById(id);
                if (existing) {
                    storage.saveRecordingAudio(id, cloudBuf, {
                        durationSec: existing.durationSec,
                        status: existing.status,
                    });
                }
                try { fs.writeFileSync(diskPath, cloudBuf); } catch (_) {}
            }
        }
    }

    if (!audioBuf) {
        return res.status(404).json({ error: 'Recording audio not found' });
    }

    const total = audioBuf.length;
    const safeFilename = path.basename(id).replace(/[^a-zA-Z0-9._-]/g, '') + '.wav';
    const disposition = req.query.download === '1' ? `attachment; filename="${safeFilename}"` : `inline; filename="${safeFilename}"`;
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Disposition', disposition);
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const range = req.headers.range;
    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match) return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
            return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', end - start + 1);
        return res.end(audioBuf.subarray(start, end + 1));
    }

    res.setHeader('Content-Length', total);
    return res.end(audioBuf);
});

// ── Inbound / Live Phone Call Action Endpoint ──────────────────────────────
// OpenLine's Gemini phone agent delegates clinic actions here so phone and browser
// appointments share the same calendar, spreadsheet, and email integrations.
app.post('/api/phone-call-action', async (req, res) => {
    const { action, patientName, phone, time, doctorName, reason, email, oldTime } = req.body || {};
    const name = typeof patientName === 'string' ? patientName.trim() : '';
    const callerPhone = typeof phone === 'string' && phone.trim() ? phone.trim() : 'Cellular Call';
    console.log(`[PhoneCallAction] Received action: ${action} for ${name || patientName}`);

    if (!['book', 'cancel', 'reschedule', 'send_location'].includes(action)) {
        return res.status(400).json({ success: false, error: 'Unsupported clinic action.' });
    }

    try {
        if (action === 'send_location') {
            if (!gmail.isValidEmail(email)) {
                return res.status(400).json({ success: false, error: 'A valid email address is required.' });
            }
            const sent = await gmail.sendLocationEmail(email, name || 'there');
            if (sent) {
                addLog('OpenLine', 'system', `Sent clinic location email to ${email}`, callerPhone);
            }
            return res.status(sent ? 200 : 502).json({
                success: sent,
                message: sent ? `Clinic location details emailed to ${email}` : undefined,
                error: sent ? undefined : 'The email could not be sent.',
            });
        }

        if (!name) {
            return res.status(400).json({ success: false, error: 'Patient name is required.' });
        }

        if (action === 'book') {
            const doc = doctorName || 'Dr. K.I. Joseph';
            const result = await calendar.bookAppointment(name, time, reason, doc, email);
            if (!result.success) {
                return res.status(409).json({ ...result, error: result.message });
            }
            const sheetArgs = [name, callerPhone, time, 'OpenLine', doc, reason, email];
            const sheetsOk = await logAppointmentWithRetry(sheetArgs);
            if (email && gmail.isValidEmail(email)) {
                const tokenNumber = gmail.tokenFromEventId(result.eventId);
                sendConfirmationEmailWithRetry(email, { patientName: name, time, doctorName: doc, reason, tokenNumber });
            }
            refreshCalendarCache(true).then(() => broadcastDashboardUpdate()).catch(() => {});
            addLog('OpenLine', 'system', `Booked appointment via cellular call for ${name} with ${doc}`, callerPhone);
            return res.json({
                success: true,
                message: sheetsOk
                    ? `Appointment confirmed with ${doc}`
                    : `Appointment booked with ${doc}. The calendar record is confirmed; the clinic log is syncing.`,
            });
        }

        if (action === 'cancel') {
            const result = await calendar.cancelAppointment(name);
            if (!result.success) {
                return res.status(404).json({ ...result, error: result.message, message: result.message });
            }
            refreshCalendarCache(true).then(() => broadcastDashboardUpdate()).catch(() => {});
            addLog('OpenLine', 'system', `Cancelled appointment via cellular call for ${name}`, callerPhone);
            return res.json({ ...result, message: `Appointment cancelled for ${name}` });
        }

        const result = await calendar.rescheduleAppointment(oldTime, time, name, reason, doctorName);
        if (!result.success) {
            return res.status(409).json({ ...result, error: result.message });
        }
        await logAppointmentWithRetry([name, callerPhone, time, 'OpenLine Reschedule', doctorName || 'Existing Doctor', reason, email]);
        refreshCalendarCache(true).then(() => broadcastDashboardUpdate()).catch(() => {});
        addLog('OpenLine', 'system', `Rescheduled appointment via cellular call for ${name}`, callerPhone);
        return res.json(result);
    } catch (err) {
        console.error('[PhoneCallAction] Error:', err);
        return res.status(500).json({ success: false, error: 'Clinic action failed. Please try again.' });
    }
});

// ════════════════════════════════════════════════
// ── DOCTOR PRESCRIPTION PUBLISH ENDPOINT (ADMIN)
// POST /api/doctor/prescription
// Saves a real prescription written by the doctor
// ════════════════════════════════════════════════
app.post('/api/doctor/prescription', adminAuth, async (req, res) => {
    try {
        const newPrescription = req.body || {};
        if (!newPrescription.patientName || !newPrescription.appointmentDate) {
            return res.status(400).json({ error: 'patientName and appointmentDate are required.' });
        }
        newPrescription.prescribedAt = new Date().toISOString();

        storage.upsertPrescription(newPrescription);

        // Log to dashboard
        addLog('Admin', 'doctor', `Published prescription for ${newPrescription.patientName}`, 'Dashboard', { type: 'prescription_published', patientName: newPrescription.patientName });

        // Optionally email the prescription to the patient
        let emailed = false;
        if (newPrescription.patientEmail && gmail.isValidEmail(newPrescription.patientEmail)) {
            const details = {
                patientName: newPrescription.patientName,
                doctorName: newPrescription.doctorName,
                diagnosis: newPrescription.diagnosis,
                medicines: newPrescription.medicines,
                doctorNotes: newPrescription.doctorNotes,
            };
            emailed = await gmail.sendPrescriptionEmail(newPrescription.patientEmail, details)
                .catch(err => { console.error('Prescription email failed:', err.message || err); return false; });
            if (!emailed) storage.enqueue('prescription_email', { email: newPrescription.patientEmail, details });
        }

        res.json({ success: true, message: 'Prescription saved successfully.', emailed });
    } catch (err) {
        console.error('Error saving prescription:', err);
        res.status(500).json({ error: 'Failed to save prescription.' });
    }
});

// ════════════════════════════════════════════════
// ── PRESCRIPTION RETRIEVAL ENDPOINT (PATIENT)
// GET /api/prescription/:patientName
// Retrieves a real prescription written by the doctor.
// ════════════════════════════════════════════════
app.get('/api/prescription/:patientName', async (req, res) => {
    const rawName = req.params.patientName.trim();

    if (!rawName) {
        return res.status(400).json({ error: 'Patient name is required.' });
    }

    try {
        const patientName = rawName.toLowerCase();
        const match = storage.findPrescription(patientName);

        if (!match) {
            // Patient has an appointment but doctor hasn't written a prescription yet
            return res.status(404).json({
                error: `Your doctor has not published a prescription for "${rawName}" yet. Please check back later or contact the clinic.`
            });
        }

        console.log(`[Prescription] Retrieved real prescription for: ${match.patientName}`);
        res.json(match);

    } catch (err) {
        console.error('Error in /api/prescription:', err);
        res.status(500).json({ error: 'Failed to fetch prescription. Please try again.' });
    }
});

// Retry durable side effects (Sheets/email) after a booking has already succeeded in Calendar.
let retryWorkerRunning = false;
setInterval(async () => {
    if (retryWorkerRunning) return;
    retryWorkerRunning = true;
    try {
        for (const job of storage.pendingJobs(25, { dueOnly: true })) {
            try {
                if (job.type === 'appointment_sheet') {
                    const logged = await sheets.logAppointment(...job.body.args);
                    if (!logged) throw new Error('Google Sheets log failed.');
                } else if (job.type === 'appointment_email') {
                    const sent = await gmail.sendAppointmentConfirmation(job.body.email, job.body.details);
                    if (!sent) throw new Error('Email provider did not accept the message.');
                } else if (job.type === 'prescription_email') {
                    const sent = await gmail.sendPrescriptionEmail(job.body.email, job.body.details);
                    if (!sent) throw new Error('Email provider did not accept the message.');
                } else if (job.type === 'patient_notice') {
                    const sent = await gmail.sendPatientNotice(job.body.email, job.body.details);
                    if (!sent) throw new Error('Email provider did not accept the message.');
                }
                storage.completeJob(job.id);
            } catch (error) {
                storage.failJob(job.id, error.message || error);
            }
        }
    } finally { retryWorkerRunning = false; }
}, 30_000).unref();

app.get('/health', (_req, res) => res.json({
    status: 'ok',
    services: {
        calendar: (fs.existsSync(googleAuth.TOKEN_PATH) || Boolean(process.env.GOOGLE_TOKEN_JSON)) && googleAuth.hasCredentials() ? 'configured' : 'needs_auth',
        gemini: process.env.GEMINI_API_KEY ? 'configured' : 'missing_key',
        email: (fs.existsSync(googleAuth.TOKEN_PATH) || Boolean(process.env.GOOGLE_TOKEN_JSON)) ? 'configured' : 'needs_auth',
        phone: twilioClient ? 'twilio_configured' : 'openline_or_browser',
        cloudStorage: cloudStorage.isEnabled() ? 'cloudflare_kv' : 'local_only',
    },
    at: new Date().toISOString(),
}));

async function hydrateFromCloudStorage() {
    if (!cloudStorage.isEnabled()) return;
    console.log('☁️  Cloudflare KV storage enabled — hydrating recordings & Google token...');
    try {
        const restoredToken = await googleAuth.hydrateTokenFromCloud();
        if (restoredToken) {
            refreshCalendarCache(true).catch(() => {});
        }
    } catch (_) {}
    try {
        const remoteUsers = await cloudStorage.loadAdminUsers();
        for (const u of remoteUsers) {
            if (u?.email) storage.upsertAdminUser(u);
        }
        if (remoteUsers.length > 0) {
            console.log(`☁️  Hydrated ${remoteUsers.length} admin account(s) from Cloudflare KV.`);
        }
    } catch (_) {}
    try {
        const remoteProfile = await cloudStorage.loadBusinessProfile();
        if (remoteProfile && typeof remoteProfile === 'object') {
            const normalized = businessProfile.normalizeProfile(remoteProfile, businessProfile.DEFAULT_PROFILE);
            storage.setSetting('business_profile', normalized);
            console.log(`☁️  Hydrated business profile "${normalized.businessName}" from Cloudflare KV — syncing to OpenLine...`);
            syncProfileToOpenLine(normalized).catch(() => {});
        }
    } catch (_) {}
    try {
        const remoteRecordings = await cloudStorage.listRecordings();
        let hydrated = 0;
        for (const rec of remoteRecordings) {
            if (!rec?.id) continue;
            storage.upsertRecording(rec);
            hydrated++;
        }
        if (hydrated > 0) {
            refreshRecordingsCache();
            broadcastDashboardUpdate();
            console.log(`☁️  Hydrated ${hydrated} call recording(s) from Cloudflare KV.`);
        }
    } catch (err) {
        console.warn('⚠️  Recording hydration failed:', err.message);
    }
}

// ── Start WhatsApp and Server ──────────────────────────────────────────────
whatsapp.start();
cronJobs.startCronJobs(whatsapp);
hydrateFromCloudStorage();

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`AI Receptionist Server running on port ${PORT}`);
    console.log(`  ➜ Local:   http://localhost:${PORT}`);
    const nets = os.networkInterfaces();
    for (const ifaces of Object.values(nets)) {
        for (const info of ifaces || []) {
            if (info.family === 'IPv4' && !info.internal) {
                console.log(`  ➜ Network: http://${info.address}:${PORT}`);
            }
        }
    }
});

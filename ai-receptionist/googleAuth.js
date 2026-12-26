const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const cloudStorage = require('./cloudStorage');

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null;
const TOKEN_PATH = DATA_DIR ? path.join(DATA_DIR, 'token.json') : path.join(__dirname, 'token.json');
const CREDENTIALS_PATH = path.join(__dirname, 'credentials.json');

// Scopes for Calendar, Sheets, and sending email (appointment/prescription notifications).
// Must match auth.js — a token minted with fewer scopes breaks gmail/sheets silently.
const SCOPES = [
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/gmail.send'
];

// Singleton: every module (calendar.js / sheets.js / gmail.js) shares ONE OAuth2
// client instance, so re-authenticating from the admin page can hot-swap the
// credentials on the live server — no restart needed.
let sharedClient = null;

function loadCredentialsJson() {
    if (process.env.GOOGLE_CREDENTIALS_JSON) {
        return JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
    }
    return JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
}

function loadInitialToken() {
    if (fs.existsSync(TOKEN_PATH)) {
        return JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    }
    if (process.env.GOOGLE_TOKEN_JSON) {
        const parsed = JSON.parse(process.env.GOOGLE_TOKEN_JSON);
        if (DATA_DIR) fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(TOKEN_PATH, JSON.stringify(parsed, null, 2));
        return parsed;
    }
    return null;
}

function hasCredentials() {
    return Boolean(process.env.GOOGLE_CREDENTIALS_JSON) || fs.existsSync(CREDENTIALS_PATH);
}

function createFreshOAuthClient() {
    const credentials = loadCredentialsJson();
    const config = credentials.web || credentials.installed;
    if (!config) throw new Error('Invalid Google OAuth credentials JSON');
    const { client_secret, client_id, redirect_uris = [] } = config;
    const redirectUri =
        process.env.GOOGLE_REDIRECT_URI ||
        (process.env.APP_BASE_URL
            ? `${process.env.APP_BASE_URL.replace(/\/+$/, '')}/oauth2callback`
            : redirect_uris[0]);
    return new google.auth.OAuth2(client_id, client_secret, redirectUri);
}

function getAuthClient() {
    if (sharedClient) return sharedClient;
    sharedClient = createFreshOAuthClient();

    try {
        const token = loadInitialToken();
        if (token) {
            sharedClient.setCredentials(token);
        } else {
            console.warn('⚠️  No usable token.json — Google APIs will fail until re-authenticated from the admin page.');
        }
    } catch (err) {
        // Missing/corrupt token is recoverable now (admin page re-auth) — boot anyway.
        console.warn('⚠️  No usable token.json — Google APIs will fail until re-authenticated from the admin page.');
    }
    return sharedClient;
}

// Persist freshly-exchanged tokens locally + in cloud KV and hot-swap onto shared client.
function saveToken(tokens, { skipCloud = false } = {}) {
    if (DATA_DIR) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
    getAuthClient().setCredentials(tokens);
    console.log('✅ Google token saved & hot-reloaded (no restart needed).');
    if (!skipCloud && cloudStorage.isEnabled()) {
        cloudStorage.saveGoogleToken(tokens)
            .then(ok => { if (ok) console.log('☁️  Google token backed up to Cloudflare KV.'); })
            .catch(() => {});
    }
}

async function hydrateTokenFromCloud() {
    if (!cloudStorage.isEnabled()) return false;
    try {
        const tokens = await cloudStorage.loadGoogleToken();
        if (!tokens || (!tokens.refresh_token && !tokens.access_token)) return false;
        saveToken(tokens, { skipCloud: true });
        console.log('☁️  Restored Google OAuth token from Cloudflare KV.');
        return true;
    } catch (err) {
        console.warn('⚠️  Could not hydrate Google token from cloud:', err.message);
        return false;
    }
}

module.exports = { getAuthClient, createFreshOAuthClient, saveToken, hydrateTokenFromCloud, hasCredentials, SCOPES, TOKEN_PATH };

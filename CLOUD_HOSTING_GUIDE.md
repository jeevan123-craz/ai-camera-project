# MedGuard AI + OpenLine — Cloud Hosting Guide (No PC Needed)

Run both **MedGuard AI Receptionist** and **OpenLine Cellular Voice Gateway** 24/7 in the cloud while your **Nothing Phone (3a)** connects standalone over Jio 5G or Wi-Fi (no USB cable, no PC required).

---

## Step 1 — Push Both Repos to GitHub

1. **OpenLine (`jk_autolink`):**
   ```powershell
   cd "E:\Frontend\Portfolio\Portfolio\ai camera project - AgentCall\openline"
   git status
   git add server/Dockerfile server/.dockerignore render.yaml server/src/
   git commit -m "feat: add cloud Docker/Render deployment and automatic no-ADB cloud mode"
   git push
   ```
2. **MedGuard AI Receptionist (`ai-camera-project`):**
   ```powershell
   cd "E:\Frontend\Portfolio\Portfolio\ai camera project"
   git status
   git add ai-receptionist/googleAuth.js ai-receptionist/server.js ai-receptionist/whatsapp.js ai-receptionist/render.yaml ai-receptionist/public/admin.html ai-receptionist/public/admin.css ai-receptionist/public/admin.js CLOUD_HOSTING_GUIDE.md
   git commit -m "feat: cloud-ready OAuth env support, dynamic OpenLine URL, and print report design"
   git push
   ```
> **Never commit** `.env`, `credentials.json`, `token.json`, or `data/` (they are already gitignored).

---

## Step 2 — Deploy Service 1: OpenLine Gateway (Render or Railway)

Create a new **Web Service** from `jeevan123-craz/jk_autolink` using **Docker** (`rootDir: server`, `Dockerfile: server/Dockerfile`), and attach a persistent volume mounted at `/data` (recommended so paired devices & transcripts survive redeploys).

Set these environment variables:

| Variable | Value |
| :--- | :--- |
| `PORT` | `8989` (or let Railway/Render inject it) |
| `HOST` | `0.0.0.0` |
| `CLOUD_MODE` | `true` *(disables PC ADB bridge; phone handles call audio natively)* |
| `DATA_DIR` | `/data` |
| `HTTP_GATEWAY_API_KEY` | Your secret API key (e.g. `medguard-secret-key-2026`) |
| `GEMINI_API_KEY` | Your Google Gemini API key |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` |
| `AGENT_OWNER_NAME` | `MedGuard Health Clinic` |
| `PUBLIC_URL` | `https://<your-openline-service-url>` *(set after first deploy)* |
| `RECEPTIONIST_URL` | `https://<your-medguard-service-url>` *(set after Step 3)* |

Verify: `https://<your-openline-service-url>/health` returns `{"ok":true,"service":"openline-server"}`.

---

## Step 3 — Deploy Service 2: MedGuard AI Receptionist (Render or Railway)

Create a second **Web Service** from `jeevan123-craz/ai-camera-project` using **Docker** (`rootDir: ai-receptionist`), and optionally mount a persistent volume at `/data` (`DATA_DIR=/data`).

Set these environment variables:

| Variable | Value |
| :--- | :--- |
| `PORT` | `3000` |
| `APP_BASE_URL` | `https://<your-medguard-service-url>` |
| `ADMIN_PASSWORD` | Strong admin password |
| `GEMINI_API_KEY` | Your Google Gemini API key |
| `GROQ_API_KEY` | Your Groq fallback key |
| `SPREADSHEET_ID` | Your Google Sheets ID |
| `OPENLINE_URL` | `https://<your-openline-service-url>` |
| `OPENLINE_API_KEY` | Same value as `HTTP_GATEWAY_API_KEY` in Step 2 |
| `GOOGLE_CREDENTIALS_JSON` | Full JSON contents of your `credentials.json` |
| `GOOGLE_TOKEN_JSON` | *(Optional)* Full JSON contents of `token.json` — or re-auth from Admin UI |
| `ELEVENLABS_API_KEY` | Your ElevenLabs key |
| `ELEVENLABS_VOICE_ID` | `hpp4J3VqNfWAUOO0d1Us` |
| `DISABLE_WHATSAPP` | `true` on 512 MB Render Free tier; `false` on a 1–2 GB RAM Railway/VPS |

### Update Google Cloud OAuth Redirect URI
In **Google Cloud Console → APIs & Services → Credentials → your OAuth 2.0 Web Client**, add:
```text
https://<your-medguard-service-url>/oauth2callback
```
Then open `https://<your-medguard-service-url>/admin.html` and click **Re-authenticate** in the Google Services card.

---

## Step 4 — One-Time Standalone Phone Setup (30 Seconds, No PC)

1. Connect your **Nothing Phone (3a)** to **any Wi-Fi** briefly and turn **Settings → Developer options → Wireless debugging → ON**.
2. Open the **OpenLine** app on your phone:
   - Tap **Set up Shell / Call Audio** (clears `pairing_required` → `running`).
   - Open Android's **Pair device with pairing code** and enter the 6-digit code in the **OpenLine notification reply box** (keeps the system dialog open).
   - Once it shows **Ready / Running**, this pairing is **saved permanently** (no 6-digit code needed again, even after reboots — after a reboot, touching any Wi-Fi briefly lets it auto-restart).
3. In the **OpenLine** app, tap **Pair / Connect Server** and scan the QR code from `https://<your-openline-service-url>/`.
4. You can now switch off Wi-Fi and run 24/7 on **Jio 5G** with your PC completely turned off!

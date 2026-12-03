# AI Receptionist

The receptionist provides the clinic website, browser assistant, admin dashboard, Google Calendar,
Sheets and Gmail integrations, and the action API used by OpenLine's live phone agent.

## Run locally

```powershell
npm install
Copy-Item .env.example .env
npm start
```

Use Node.js 22 or newer. Add Google OAuth `credentials.json` and a valid `token.json` to this
directory to enable Calendar, Sheets, and Gmail. Configure optional providers in `.env` as needed.
The service stores prescriptions, activity history, and retryable follow-up jobs in
`data/receptionist.db` (override its parent directory with `DATA_DIR`). Existing `prescriptions.json`
entries are imported into SQLite on startup.

## Connect OpenLine

Run the OpenLine server and this service on the same machine, then use the default
`RECEPTIONIST_URL=http://localhost:3000` in OpenLine. If hosted separately, set that variable to
the receptionist's reachable base URL. The OpenLine Gemini agent delegates bookings, cancellation,
rescheduling, and clinic-location email through `POST /api/phone-call-action`.

Check `/health` for service configuration status. Google Calendar remains the appointment system of
record; its events are checked before booking, while Sheets/email follow-up jobs are retried from the
local SQLite queue if those integrations are temporarily unavailable.

Appointment availability is checked against Google Calendar before booking. Rescheduling creates
the replacement event first and only removes the original after the new event is confirmed.

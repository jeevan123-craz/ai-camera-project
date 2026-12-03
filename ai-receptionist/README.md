# AI Receptionist

The receptionist provides the clinic website, browser assistant, admin dashboard, Google Calendar,
Sheets and Gmail integrations, and the action API used by OpenLine's live phone agent.

## Run locally

```powershell
npm install
Copy-Item .env.example .env
npm start
```

Add Google OAuth `credentials.json` and a valid `token.json` to this directory to enable Calendar,
Sheets, and Gmail. Configure the optional providers in `.env` as needed.

## Connect OpenLine

Run the OpenLine server and this service on the same machine, then use the default
`RECEPTIONIST_URL=http://localhost:3000` in OpenLine. If hosted separately, set that variable to
the receptionist's reachable base URL. The OpenLine Gemini agent delegates bookings, cancellation,
rescheduling, and clinic-location email through `POST /api/phone-call-action`.

Appointment availability is checked against Google Calendar before booking. Rescheduling creates
the replacement event first and only removes the original after the new event is confirmed.

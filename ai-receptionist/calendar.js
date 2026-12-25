const { google } = require('googleapis');
const { getAuthClient } = require('./googleAuth');

const auth = getAuthClient();
const calendar = google.calendar({ version: 'v3', auth });

const CALENDAR_ID = 'primary'; // Use the user's primary calendar

// bookAppointment() writes summaries as "Appointment with <Doctor>: <PatientName>"
// (or "Appointment with Doctor: <PatientName>" when no doctor is given). Extract just the name.
function extractPatientName(summary) {
    if (!summary) return 'Unknown';
    const match = summary.match(/^Appointment(?:\s+with\s+.+?)?:\s*(.+)$/i);
    return match ? match[1].trim() : summary;
}

function extractDoctorName(summary) {
    if (!summary) return null;
    const match = summary.match(/^Appointment\s+with\s+(.+?):/i);
    return match ? match[1].trim() : null;
}

async function getAvailableSlots() {
    // Generate some mock slots for the next 2 days starting from tomorrow at 9 AM, 11 AM, 2 PM, 4 PM
    // In a real production system, you'd query calendar.freebusy to find exact gaps.
    // To keep the demo fast and reliable, we'll return fixed slots and filter out booked ones.
    const slots = [];
    const now = new Date();
    
    for (let i = 1; i <= 2; i++) {
        const d = new Date(now);
        d.setDate(d.getDate() + i);
        
        const hours = [9, 11, 14, 16];
        for (const h of hours) {
            d.setHours(h, 0, 0, 0);
            slots.push(d.toISOString());
        }
    }

    // Get all events in this range to see what's booked
    const timeMin = new Date();
    const timeMax = new Date();
    timeMax.setDate(timeMax.getDate() + 3);

    try {
        const res = await calendar.events.list({
            calendarId: CALENDAR_ID,
            timeMin: timeMin.toISOString(),
            timeMax: timeMax.toISOString(),
            singleEvents: true,
            orderBy: 'startTime',
        });

        const bookedTimes = res.data.items.map(event => {
            if (event.status === 'cancelled' || event.transparency === 'transparent') return null;
            if (event.start?.dateTime) return new Date(event.start.dateTime).getTime();
            return null;
        }).filter(t => t !== null);

        // Filter out slots that are already booked
        return slots.filter(slotStr => {
            const slotTime = new Date(slotStr).getTime();
            // Allow 1 hour gap
            return !bookedTimes.some(b => Math.abs(b - slotTime) < 3600000);
        });
    } catch (err) {
        console.error('Error fetching from Google Calendar:', err);
        return []; // Do not offer times when calendar availability cannot be checked.
    }
}

async function getAllAppointments() {
    try {
        const timeMin = new Date();
        const timeMax = new Date();
        timeMax.setDate(timeMax.getDate() + 7); // Next 7 days

        const res = await calendar.events.list({
            calendarId: CALENDAR_ID,
            timeMin: timeMin.toISOString(),
            timeMax: timeMax.toISOString(),
            singleEvents: true,
            orderBy: 'startTime',
        });

        return res.data.items.map(event => ({
            id: event.id,
            patientName: extractPatientName(event.summary),
            time: event.start.dateTime || event.start.date,
            reason: event.description || 'Consultation',
            email: event.extendedProperties?.private?.patientEmail || null,
        }));
    } catch (err) {
        console.error('Error fetching appointments:', err);
        return [];
    }
}

const IST_OFFSET_MIN = 330; // Asia/Kolkata UTC+05:30

const WEEKDAYS = {
    sunday: 0, sun: 0,
    monday: 1, mon: 1,
    tuesday: 2, tue: 2, tues: 2,
    wednesday: 3, wed: 3,
    thursday: 4, thu: 4, thur: 4, thurs: 4,
    friday: 5, fri: 5,
    saturday: 6, sat: 6,
};

const MONTHS = {
    jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
    apr: 3, april: 3, may: 4, jun: 5, june: 5,
    jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8,
    oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function makeIstDate(year, monthIndex, day, hour = 10, minute = 0) {
    const utcMs = Date.UTC(year, monthIndex, day, hour, minute, 0, 0) - IST_OFFSET_MIN * 60_000;
    return new Date(utcMs);
}

function getIstParts(date) {
    const shifted = new Date(date.getTime() + IST_OFFSET_MIN * 60_000);
    return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth(),
        day: shifted.getUTCDate(),
        weekday: shifted.getUTCDay(),
    };
}

function extractHourMinute(text) {
    // Matches "4:00 p.m.", "4:30 PM", "16:00", "4pm", "9 am"
    const m12 = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/i.exec(text);
    if (m12) {
        let h = parseInt(m12[1], 10);
        const min = m12[2] ? parseInt(m12[2], 10) : 0;
        const isPm = /^p/i.test(m12[3]);
        if (h === 12) h = isPm ? 12 : 0;
        else if (isPm) h += 12;
        if (h >= 0 && h <= 23 && min >= 0 && min <= 59) return { hour: h, minute: min };
    }
    const m24 = /\b([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text);
    if (m24) {
        return { hour: parseInt(m24[1], 10), minute: parseInt(m24[2], 10) };
    }
    if (/\bmorning\b/i.test(text)) return { hour: 10, minute: 0 };
    if (/\bafternoon\b/i.test(text)) return { hour: 15, minute: 0 };
    if (/\bevening\b/i.test(text)) return { hour: 17, minute: 0 };
    return null;
}

/**
 * Parses both strict ISO timestamps and natural spoken appointment strings
 * (e.g. "next Monday 4:00 PM", "tomorrow 10:30 am", "Dec 28 4pm") in IST.
 */
function parseAppointmentTime(input, now = new Date()) {
    if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input;
    const raw = String(input || '').trim();
    if (!raw) return null;

    // 1. ISO 8601 with explicit timezone offset or Z
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
        const d = new Date(raw);
        if (!Number.isNaN(d.getTime())) return d;
    }

    // 2. Local ISO-like date+time without timezone (treat as IST)
    const isoLocal = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?/.exec(raw);
    if (isoLocal) {
        const hm = isoLocal[4] !== undefined
            ? { hour: parseInt(isoLocal[4], 10), minute: parseInt(isoLocal[5], 10) }
            : (extractHourMinute(raw) || { hour: 10, minute: 0 });
        return makeIstDate(parseInt(isoLocal[1], 10), parseInt(isoLocal[2], 10) - 1, parseInt(isoLocal[3], 10), hm.hour, hm.minute);
    }

    const istNow = getIstParts(now);
    const hm = extractHourMinute(raw) || { hour: 10, minute: 0 };
    const lower = raw.toLowerCase();

    // 3. Relative day keywords
    if (/\bday after tomorrow\b/.test(lower)) {
        return makeIstDate(istNow.year, istNow.month, istNow.day + 2, hm.hour, hm.minute);
    }
    if (/\btomorrow\b/.test(lower)) {
        return makeIstDate(istNow.year, istNow.month, istNow.day + 1, hm.hour, hm.minute);
    }
    if (/\btoday\b/.test(lower)) {
        return makeIstDate(istNow.year, istNow.month, istNow.day, hm.hour, hm.minute);
    }

    // 4. Weekday names ("next Monday 4:00 PM", "Monday 4pm", "on Friday at 2:30 p.m.")
    const wdMatch = /\b(next\s+)?(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)\b/i.exec(lower);
    if (wdMatch) {
        const targetWd = WEEKDAYS[wdMatch[2].toLowerCase()];
        let diff = (targetWd - istNow.weekday + 7) % 7;
        if (diff === 0) {
            const sameDay = makeIstDate(istNow.year, istNow.month, istNow.day, hm.hour, hm.minute);
            if (wdMatch[1] || sameDay <= now) diff = 7;
        }
        return makeIstDate(istNow.year, istNow.month, istNow.day + diff, hm.hour, hm.minute);
    }

    // 5. Month + Day ("Dec 28 4pm", "28 December 2026 at 4:00 PM")
    const mdA = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/i.exec(lower);
    const mdB = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s*(\d{4}))?/i.exec(lower);
    if (mdA || mdB) {
        const monthKey = (mdA ? mdA[1] : mdB[2]).toLowerCase();
        const day = parseInt(mdA ? mdA[2] : mdB[1], 10);
        const year = (mdA ? mdA[3] : mdB[3]) ? parseInt(mdA ? mdA[3] : mdB[3], 10) : istNow.year;
        const candidate = makeIstDate(year, MONTHS[monthKey], day, hm.hour, hm.minute);
        if (!(mdA ? mdA[3] : mdB[3]) && candidate <= now) {
            return makeIstDate(year + 1, MONTHS[monthKey], day, hm.hour, hm.minute);
        }
        return candidate;
    }

    // 6. Fallback to JS Date parser
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function bookAppointment(patientName, time, reason, doctorName, email, options = {}) {
    try {
        const startTime = parseAppointmentTime(time);
        if (!patientName || !startTime || Number.isNaN(startTime.getTime()) || startTime <= new Date()) {
            return { success: false, message: 'A patient name and a future appointment time are required.' };
        }
        const endTime = new Date(startTime);
        endTime.setHours(endTime.getHours() + 1); // 1 hour appointment

        const existing = await calendar.events.list({
            calendarId: CALENDAR_ID,
            timeMin: new Date(startTime.getTime() - 60 * 60 * 1000).toISOString(),
            timeMax: endTime.toISOString(),
            singleEvents: true,
            orderBy: 'startTime',
        });
        const conflict = (existing.data.items || []).some(event => {
            if (options.excludeEventId && event.id === options.excludeEventId) return false;
            if (event.status === 'cancelled' || event.transparency === 'transparent') return false;
            // Ignore all-day calendar banners (e.g. holidays / academic day orders) so they don't block 1-hour clinic slots
            if (!event.start?.dateTime) return false;
            const existingStart = new Date(event.start.dateTime).getTime();
            const existingEnd = new Date(event.end?.dateTime || existingStart + 3600000).getTime();
            return Number.isFinite(existingStart) && Number.isFinite(existingEnd)
                && startTime.getTime() < existingEnd && endTime.getTime() > existingStart;
        });
        if (conflict) return { success: false, message: 'That time is no longer available. Please choose another slot.' };

        const event = {
            summary: `Appointment with ${doctorName || 'Doctor'}: ${patientName}`,
            description: reason || 'Consultation',
            start: {
                dateTime: startTime.toISOString(),
                timeZone: 'Asia/Kolkata', // Local timezone
            },
            end: {
                dateTime: endTime.toISOString(),
                timeZone: 'Asia/Kolkata',
            },
            // Stored privately (not shown on the visible invite) so the admin dashboard
            // and prescription-email flow can look it up later via getAllAppointments().
            extendedProperties: email ? { private: { patientEmail: email } } : undefined,
        };

        const res = await calendar.events.insert({
            calendarId: CALENDAR_ID,
            resource: event,
        });

        console.log(`✅ Booked in Google Calendar: ${res.data.htmlLink}`);
        return { success: true, appointment: event, eventId: res.data.id };
    } catch (err) {
        console.error('Error creating calendar event:', err);
        return { success: false, message: 'Google Calendar API error.' };
    }
}

async function cancelAppointment(patientName) {
    try {
        const events = await getAllAppointments();
        const eventToCancel = events.find(e => e.patientName.toLowerCase() === String(patientName || '').toLowerCase());
        if (!eventToCancel) return { success: false, message: 'Appointment not found.' };

        await calendar.events.delete({
            calendarId: CALENDAR_ID,
            eventId: eventToCancel.id,
        });
        console.log(`✅ Cancelled appointment for ${patientName}`);
        return { success: true };
    } catch (err) {
        console.error('Error cancelling appointment:', err);
        return { success: false, message: 'Google Calendar API error.' };
    }
}

async function rescheduleAppointment(oldTime, newTime, patientName, reason, doctorName) {
    try {
        const events = await calendar.events.list({
            calendarId: CALENDAR_ID,
            timeMin: new Date().toISOString(),
            timeMax: new Date(Date.now() + 90 * 86400000).toISOString(),
            singleEvents: true,
            orderBy: 'startTime',
        });
        const patientMatches = (events.data.items || []).filter(event =>
            event.status !== 'cancelled'
            && extractPatientName(event.summary).toLowerCase() === String(patientName || '').trim().toLowerCase()
        );
        const parsedOldTime = oldTime ? new Date(oldTime).getTime() : NaN;
        let old = null;
        if (!oldTime) {
            old = patientMatches[0] || null;
        } else if (!Number.isNaN(parsedOldTime)) {
            old = patientMatches.find(event =>
                new Date(event.start?.dateTime || event.start?.date).getTime() === parsedOldTime
            ) || null;
        } else if (patientMatches.length === 1) {
            old = patientMatches[0];
        }
        if (!old) return { success: false, message: 'The existing appointment could not be found.' };

        const resolvedDoctor = doctorName || extractDoctorName(old.summary) || 'Doctor';
        // Create the replacement first so a calendar failure never deletes the patient's booking.
        const replacement = await bookAppointment(
            patientName,
            newTime,
            reason || old.description,
            resolvedDoctor,
            old.extendedProperties?.private?.patientEmail,
            { excludeEventId: old.id }
        );
        if (!replacement.success) return replacement;
        try {
            await calendar.events.delete({ calendarId: CALENDAR_ID, eventId: old.id });
        } catch (error) {
            await calendar.events.delete({ calendarId: CALENDAR_ID, eventId: replacement.eventId }).catch(() => {});
            throw error;
        }
        return { success: true, message: 'Appointment rescheduled successfully.' };
    } catch (err) {
        console.error('Error rescheduling appointment:', err);
        return { success: false, message: 'Google Calendar API error.' };
    }
}

async function getEventsInWindow(hoursFromNowStart, hoursFromNowEnd) {
    try {
        const timeMin = new Date();
        timeMin.setHours(timeMin.getHours() + hoursFromNowStart);
        const timeMax = new Date();
        timeMax.setHours(timeMax.getHours() + hoursFromNowEnd);

        const res = await calendar.events.list({
            calendarId: CALENDAR_ID,
            timeMin: timeMin.toISOString(),
            timeMax: timeMax.toISOString(),
            singleEvents: true,
            orderBy: 'startTime',
        });
        return res.data.items;
    } catch (err) {
        console.error('Error fetching window events:', err);
        return [];
    }
}

module.exports = {
    parseAppointmentTime,
    getAvailableSlots,
    getAllAppointments,
    bookAppointment,
    cancelAppointment,
    rescheduleAppointment,
    getEventsInWindow
};

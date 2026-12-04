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

async function bookAppointment(patientName, time, reason, doctorName, email, options = {}) {
    try {
        const startTime = new Date(time);
        if (!patientName || Number.isNaN(startTime.getTime()) || startTime <= new Date()) {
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
            const existingStart = new Date(event.start?.dateTime || event.start?.date).getTime();
            const existingEnd = new Date(event.end?.dateTime || event.end?.date).getTime();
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
    getAvailableSlots,
    getAllAppointments,
    bookAppointment,
    cancelAppointment,
    rescheduleAppointment,
    getEventsInWindow
};

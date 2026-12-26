const cron = require('node-cron');
const calendar = require('./calendar');
const gmail = require('./gmail');
const storage = require('./storage');

function startCronJobs(whatsappRef) {
    // Keep optional parameter for callers passing the disabled WhatsApp stub.
    void whatsappRef;
    console.log('🕒 Initializing Background Cron Jobs...');

    // Run every hour to check for 24-hour reminders and 48-hour follow-ups
    cron.schedule('0 * * * *', async () => {
        console.log('🔄 Running hourly cron job for reminders and follow-ups...');

        try {
            // Fetch upcoming events in 24 hours (23 to 25 hour window)
            const upcomingEvents = await calendar.getEventsInWindow(23, 25);
            for (const event of upcomingEvents) {
                const patientName = event.summary ? event.summary.split(': ').pop() : 'Patient';
                const email = event.extendedProperties?.private?.patientEmail;
                if (!gmail.isValidEmail(email) || !event.id || !storage.claimNotification(event.id, 'reminder_24h')) continue;
                const when = event.start?.dateTime || event.start?.date;
                const details = {
                    patientName,
                    title: 'Appointment reminder — Compass Health Clinic',
                    message: `This is a reminder that your appointment is scheduled for ${new Date(when).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}. Please contact the clinic if you need to make a change.`,
                };
                const sent = await gmail.sendPatientNotice(email, details);
                if (!sent) storage.enqueue('patient_notice', { email, details });
            }

            // Fetch past events from 48 hours ago (-49 to -47 hour window)
            const pastEvents = await calendar.getEventsInWindow(-49, -47);
            for (const event of pastEvents) {
                const patientName = event.summary ? event.summary.split(': ').pop() : 'Patient';
                const email = event.extendedProperties?.private?.patientEmail;
                if (!gmail.isValidEmail(email) || !event.id || !storage.claimNotification(event.id, 'follow_up_48h')) continue;
                const details = {
                    patientName,
                    title: 'Follow-up from Compass Health Clinic',
                    message: 'We hope your visit went well. Contact the clinic if you need help arranging a follow-up appointment.',
                };
                const sent = await gmail.sendPatientNotice(email, details);
                if (!sent) storage.enqueue('patient_notice', { email, details });
            }
        } catch (err) {
            console.error('Error running cron job:', err);
        }
    });
}

module.exports = { startCronJobs };

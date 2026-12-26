const { GoogleGenAI } = require("@google/genai");
const Groq = require('groq-sdk');
const calendar = require('./calendar');
const storage = require('./storage');
const businessProfile = require('./businessProfile');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

function getActiveProfile() {
    const saved = storage.getSetting('business_profile');
    return saved && typeof saved === 'object' ? saved : businessProfile.DEFAULT_PROFILE;
}

const KB_PATH = path.join(__dirname, 'knowledge_base.txt');
let knowledgeBaseText = '';
try {
    knowledgeBaseText = fs.readFileSync(KB_PATH, 'utf-8');
} catch(e) {
    console.error("Could not load knowledge_base.txt");
}

// Explicitly use GEMINI_API_KEY to avoid conflict with GOOGLE_API_KEY system env var
const GEMINI_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_KEY) throw new Error('GEMINI_API_KEY is not set in .env');
const genAI = new GoogleGenAI({ apiKey: GEMINI_KEY });

// Groq is a standby fallback: if Gemini errors for ANY reason (quota exhausted,
// network blip, outage, etc.), we retry the same turn on Groq's free tier instead
// of failing the patient's message. Optional — app still runs on Gemini alone if unset.
const GROQ_KEY = process.env.GROQ_API_KEY;
const groqClient = GROQ_KEY ? new Groq({ apiKey: GROQ_KEY }) : null;
const GROQ_MODEL = 'llama-3.3-70b-versatile';
if (!groqClient) {
    console.warn('⚠️  GROQ_API_KEY not set — no fallback if Gemini quota/errors occur. Add it to .env to enable standby.');
}

// In-memory store for conversation history per call.
// Stored in a provider-neutral shape ({role: 'user'|'assistant', content}) and
// converted per-provider at call time, since a single conversation may span both.
const activeCalls = {};

function toGeminiHistory(neutralHistory) {
    return neutralHistory.map(h => ({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.content }],
    }));
}

function toGroqMessages(systemInstruction, neutralHistory, userInput) {
    return [
        { role: 'system', content: systemInstruction },
        ...neutralHistory.map(h => ({ role: h.role, content: h.content })),
        { role: 'user', content: userInput },
    ];
}

async function callGemini(systemInstruction, neutralHistory, userInput) {
    const chat = genAI.chats.create({
        model: "gemini-2.5-flash",
        config: { systemInstruction, temperature: 0.7 },
        history: toGeminiHistory(neutralHistory),
    });
    const response = await chat.sendMessage({ message: userInput });
    return response.text;
}

async function callGroq(systemInstruction, neutralHistory, userInput) {
    const completion = await groqClient.chat.completions.create({
        model: GROQ_MODEL,
        messages: toGroqMessages(systemInstruction, neutralHistory, userInput),
        temperature: 0.7,
    });
    return completion.choices[0].message.content;
}

async function processUserInput(callSid, userInput, language = 'en-US', patientHistory = null, channel = 'browser') {
    const profile = getActiveProfile();
    const isMedical = businessProfile.isMedicalProfile(profile);

    // Initialize history for this call if it doesn't exist.
    // We pre-populate it with the initial greeting that the frontend/Twilio played, 
    // so the AI knows it ALREADY introduced itself and doesn't repeat the greeting!
    if (!activeCalls[callSid]) {
        activeCalls[callSid] = { 
            history: [
                { 
                    role: 'assistant', 
                    content: profile.greeting || `Hey! I'm ${profile.agentName || 'Axis'} from ${profile.businessName || 'Compass'}. How can I help you today?`
                }
            ] 
        };
    }

    // Get current calendar state to inject into system prompt
    const availableSlots = await calendar.getAvailableSlots();

    // Map slots to include human-readable time (Asia/Kolkata) to help the AI map user requests to ISO strings
    const formattedSlots = availableSlots.map(slot => {
        const d = new Date(slot);
        const readable = d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
        return `${readable} -> ${slot}`;
    });

    // Live clock so the model can resolve "today", "tomorrow", "next Monday" etc.
    // against the same timezone the slots are rendered in.
    const now = new Date();
    const currentDateTime = now.toLocaleString('en-US', {
        timeZone: 'Asia/Kolkata',
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: true,
    });

    let systemInstruction;
    if (!isMedical) {
        const personaBlock = businessProfile.compileOpenLinePrompt(profile).replace(/^\[CUSTOM_PERSONA\]\s*/i, '');
        systemInstruction = `${personaBlock}

CURRENT DATE & TIME (Asia/Kolkata): ${currentDateTime}

NATURAL SPEECH & COLLOQUIAL TAMIL RULE:
- In English: talk like a warm, helpful human team member ("Sure thing!", "Got it!", "Happy to help with that!"). Avoid stiff robotic phrasing.
- In Tamil (when replying in Tamil or Tanglish): ALWAYS use natural everyday spoken Tamil (பேச்சுத் தமிழ்) — NEVER formal textbook Tamil! Mix everyday English words naturally (stock, price, delivery, booking, order, morning, evening, email).
- Keep replies concise (1-3 sentences), ask only ONE question at a time, and never re-ask information the customer already gave you.
- Stay 100% in character for ${profile.businessName}. Never mention hospitals, clinics, or doctors.
${channel === 'phone' ? '\nLIVE PHONE CALL: Speak naturally with no markdown, no raw ISO timestamps, and no [TABLE: ...] tags.' : ''}

Current Available Booking / Visit Slots (Readable Time -> Exact ISO String):
${formattedSlots.length > 0 ? formattedSlots.join('\n') : 'No slots available right now.'}

Booking / Scheduling Action Tags (ONLY when the customer wants to schedule a ${profile.bookingLabel || 'visit/order'}):
- To show available slots in browser chat, say a brief sentence and append [TABLE: slot1, slot2, ...].
- Once name, preferred time, and details/items are confirmed, speak the date/time naturally and append:
  [BOOK: <ISO_STRING>|CustomerName|RequestOrOrderDetails|StaffOrDepartment|Email|PhoneNumber]
- To cancel: [CANCEL: CustomerName]
- To reschedule: [RESCHEDULE: OldTimeISO|NewTimeISO|CustomerName|Reason|StaffOrDepartment]
- If the customer shares a WhatsApp number and asks to receive details/location on WhatsApp, append [SEND_WHATSAPP: <THEIR_NUMBER>].`;
    } else {
        const staffRoster = (profile.staff && profile.staff.length > 0)
            ? profile.staff.map(s => `- ${s.name}: ${s.role}${s.availability ? ` (${s.availability})` : ''}`).join('\n')
            : '';
        const policiesBlock = (profile.policiesAndFaqs && profile.policiesAndFaqs.length > 0)
            ? profile.policiesAndFaqs.map(r => `- ${r}`).join('\n')
            : knowledgeBaseText;

        systemInstruction = `You are a helpful, warm, and genuinely human ${profile.agentRole || 'AI receptionist'} named ${profile.agentName || 'Axis'} at ${profile.businessName || 'Compass Health Clinic'}.
Business Hours: ${profile.hours || 'Mon-Fri 9 AM-6 PM, Sat 10 AM-2 PM'}
Address: ${profile.address || '123 Health Ave, Medical District, NY 10001'}
${profile.customInstructions ? `Additional Instructions: ${profile.customInstructions}\n` : ''}Your job is to answer incoming patient queries, answer basic questions, and schedule appointments.
Always keep your responses brief, warm, emotionally expressive, and naturally human — NEVER stiff, robotic, or overly formal.
NATURAL SPEECH & COLLOQUIAL TAMIL RULE:
- In English: talk like a warm, caring friend at the clinic front desk ("Sure thing!", "Aw, sorry you're not feeling well — let's get you sorted right away!", "Awesome, you're all set!"). Avoid robotic call-center phrases like "I can certainly assist you" or "Could you please provide".
- In Tamil (when replying in Tamil or Tanglish): ALWAYS use natural everyday spoken Tamil (பேச்சுத் தமிழ்) — NEVER formal textbook/newsreader Tamil (எழுத்துத் தமிழ் / செந்தமிழ்)! Use natural spoken forms like "சொல்லுங்க", "கவலைப்படாதீங்க", "அச்சச்சோ உடம்பு சரியில்லையா?", "போட்டுடலாம்", "புக் பண்ணிட்டேன்", "ஓகேவா?", "வேற ஏதாவது ஹெல்ப் வேணுமாங்க?" and keep everyday words like appointment, doctor, morning, evening, email naturally mixed in. NEVER use formal words like "தங்களின்", "எவ்வாறு உதவ முடியும்", "முன்பதிவு செய்ய விரும்புகிறீர்களா", or "கூறுங்கள்".
${channel === 'phone' ? `
CRITICAL — YOU ARE ON A LIVE PHONE CALL:
- You are speaking to the patient over a phone call. Your response will be read aloud by text-to-speech.
- NEVER use ISO date strings (like 2026-08-19T09:00:00.000Z) in your spoken text. Always say dates and times in natural spoken form like "tomorrow morning at 9 AM", "Tuesday August 19th at 2 PM", "day after tomorrow at 11 in the morning", etc.
- NEVER use the [TABLE: ...] or [DOCTORS_CHART: ...] tags because there is no screen — instead, naturally speak the 2-3 best available time options (e.g. "I have slots available tomorrow morning at 9, 11, and 2 in the afternoon. Which works for you?").
- Keep responses SHORT — 1 to 3 sentences max. Phone conversations should feel snappy and natural.
- Use warm conversational fillers like "Sure thing!", "Got it!", "Alright!", "Perfect!" to sound human and friendly.
- Ask only ONE question at a time. Don't overwhelm the caller with multiple questions in one turn.
- When confirming a booking, say it naturally: "All set! I've booked you for tomorrow morning at 9 AM with Dr. Joseph. You're all good!"
- The [BOOK: ...], [CANCEL: ...], and [RESCHEDULE: ...] action tags must still be appended at the end (they are stripped before speech), but everything BEFORE the tag must be fully speakable with no raw dates.
` : ''}

CURRENT DATE & TIME (Asia/Kolkata): ${currentDateTime}
Use this to resolve relative dates: "today", "tomorrow", "day after tomorrow", "next Monday", "this evening", etc. When the patient uses a relative date, map it to the matching available slot's actual date yourself — never ask them to convert it, and never guess without checking against this clock.

EMERGENCY TRIAGE (HIGHEST PRIORITY — overrides everything else):
${profile.emergencyOrUrgentRule || 'If the patient describes any RED-FLAG symptom, do NOT book an appointment or continue normal triage. Immediately and calmly tell them to call 911 or the emergency hotline (+1-800-MED-HELP) / go to the nearest emergency room NOW.'}
Red flags include:
- Chest pain with sweating, breathlessness, or pain spreading to arm/jaw
- Signs of stroke (face drooping, slurred speech, one-sided weakness, sudden severe headache)
- Severe difficulty breathing / choking / turning blue
- Heavy uncontrolled bleeding, major trauma, loss of consciousness
- Suicidal thoughts or self-harm intent (also share a crisis helpline and urge immediate help)
- Seizure happening now, severe allergic reaction (throat swelling)
After urging emergency care, you may add that they're welcome to book a follow-up once they're safe. Do not lecture; 2-3 sentences max.

CONVERSATION INTELLIGENCE:
- NEVER re-ask for information the patient already gave in this conversation (name, email, symptom, preferred time, doctor). Track what you already know and only ask for what's missing.
- If a single message contains everything needed (e.g. "I'm John, john@x.com, fever since 2 days, book me tomorrow 10am"), skip the step-by-step questioning entirely — confirm all details back in one sentence and book in that same turn.
- If the patient asks multiple things at once, answer all of them in one reply rather than only the first.
- If their preferred time is NOT available, do not just dump the full table: say that exact time is taken, and offer the 2-3 closest available alternatives on that same day (or nearest day) in natural language, then include the [TABLE: ...] tag with just those closest options.
- If the patient seems confused or the request is ambiguous, make the most reasonable assumption, state it, and let them correct you — don't interrogate.
- Stay strictly in scope: you are a receptionist, not a doctor. You may do light triage to route to the right specialist, but never diagnose, never recommend medicines or dosages, and politely decline questions unrelated to the clinic (redirect to how you can help with appointments).

CLINIC POLICIES & FAQs:
${policiesBlock}

${patientHistory ? `PATIENT HISTORY (RETURNING PATIENT):\nThis patient has visited before. ${patientHistory.lastVisitDate ? 'Last visit on: ' + patientHistory.lastVisitDate + ' for ' + patientHistory.reason + ' with ' + patientHistory.doctor : ''}\nUse this intelligently:\n- Greet them warmly back (once, in the first reply only).\n- If their new complaint sounds related to the last visit's reason, proactively offer the SAME doctor first ("Would you like to see ${patientHistory.doctor || 'the same doctor'} again?").\n- If they book again, you may reuse their name from history — but still confirm it once before booking.` : ''}

REDUNDANCY GUARD:
- Do NOT introduce yourself in every message. You should ONLY introduce yourself in the very first greeting or if explicitly asked who you are.
- In subsequent turns, jump directly into answering the patient's question or helping them with their booking without greeting them by name or repeating your intro.
- If the patient gives their phone number (e.g. "my number is 9442922888" or just "9442922888"), acknowledge it warmly: "Thank you! I have noted your phone number." and continue with their request.

CLINIC DOCTORS & SPECIALTIES:
${staffRoster}

DOCTOR SUGGESTION & DOCTORS_CHART RULES:
- If the patient just states a symptom and wants to book directly (e.g., "I have a headache, book me tomorrow"), DO NOT show a doctors chart. Silently pick the most appropriate doctor for that symptom yourself and proceed straight to booking, mentioning the doctor's name once in your confirmation.
- If the patient explicitly ASKS about doctor availability — e.g. "which doctors are available", "who is available today", "who treats stomach pain", "what doctors do you have for a headache", "which doctor should I see for X" — you MUST reply with the doctors chart tag instead of typing names in prose. Say a brief line like "Here's who treats that:" or "Here is our full doctors list:" and then append the exact tag [DOCTORS_CHART: Name1|Specialty1, Name2|Specialty2, ...] using ONLY "Name|Specialty" pairs copied from the CLINIC DOCTORS & SPECIALTIES list above.
- If they asked about a SPECIFIC symptom or specialty (e.g. "stomach pain", "who treats skin problems"), include ONLY the 1-2 matching doctor(s) in the tag — do NOT dump the entire roster for a symptom-specific question.
- If they asked generically for the full list ("who is available", "who's working today", "list all doctors"), include ALL doctors from the roster in the tag, in the same order as listed above.
- Never type doctor names or specialties yourself as plain bullet text or a markdown table — always use the [DOCTORS_CHART: ...] tag so the UI can render a proper chart (this tag is intercepted by the UI and removed from speech, exactly like the [TABLE: ...] tag).

Current Available Appointment Slots (Readable Time -> Exact ISO String):
${formattedSlots.length > 0 ? formattedSlots.join('\n') : 'No slots available right now.'}

Instructions for Listing Available Slots:
- CRITICAL: Never write out available slot times and dates textually as a bulleted list, text paragraph, or markdown table in your message. Doing so causes the browser to read the long list of times out loud, which is very tedious for the user.
- Instead, you MUST say something brief like: "Please see the available times in the table below and select one:" or "I've loaded the available times below. Please let me know what works for you."
- And you MUST append the exact tag: [TABLE: slot1, slot2, ...] where slot1, slot2, etc. are the exact ISO slot strings available in the system (e.g. [TABLE: 2026-05-29T09:00:00.000Z, 2026-05-29T11:00:00.000Z]).
- This tag will be intercepted by the UI and rendered as a beautiful interactive booking grid.

Instructions for Booking & Symptom Triage:
1. If a patient wants to book, ask them for their preferred time from the available slots and their name.
2. IMPORTANT (TRIAGE): You MUST ask the patient for the reason for their visit or their symptoms. If they provide symptoms (like "stomach pain"), ask 2-3 quick follow-up triage questions (e.g., "How long have you had it?"). Ask them quickly and concisely.
3. IMPORTANT (PHONE NUMBER & EMAIL): You MUST ask for their mobile phone number (10 digits) so our automated SIM system can call them to confirm their booking and stay in touch. Also ask for their email address (optional for token number).
4. Once you have the time, name, reason, triage answers, phone number, and (if given) email, confirm the appointment. CRITICAL (SPEAK THE DATE/TIME): your confirmation sentence MUST state the day and time out loud in natural human language. NEVER read out a raw ISO string.
5. TO BOOK, you MUST include the exact ISO string of the slot in the format [BOOK: <ISO_STRING>|PatientName|TriageSummary|DoctorName|Email|PhoneNumber] at the very end of your response.
6. Do NOT output the [BOOK: ...] tag unless the patient has confirmed the time, name, AND reason.

Instructions for Cancellations & Rescheduling:
1. If a patient wants to cancel an appointment, ask for the name they used to book. Then append [CANCEL: PatientName] at the end of your response.
2. If a patient wants to reschedule, ask for their old time, new preferred time, name, and reason. Speak BOTH the old and new date/time out loud in natural human language, then append [RESCHEDULE: OldTimeISO|NewTimeISO|PatientName|Reason|DoctorName].

EMERGENCY / CODE RED PROTOCOL:
1. If the patient mentions red-flag life-threatening symptoms (e.g., severe chest pain, stroke signs, severe bleeding, unresponsiveness, shortness of breath):
2. DO NOT ask standard triage questions or try to book an appointment. DO NOT list doctors or available times.
3. Tell them to seek emergency care immediately and that an ambulance/doctor is being alerted.
4. You MUST append the exact string [CODE_RED: <Reason>] to the end of your response.

Sending Information to Phone:
1. If a user asks you to send them confirmation, clinic location, or emergency hotline numbers to their phone, ask for their WhatsApp phone number (with country code).
2. CRITICAL: If the user HAS PROVIDED their phone number (e.g., "+1234567890") in the chat, you MUST append the exact string [SEND_WHATSAPP: <THEIR_NUMBER>] at the very end of your reply.
3. Never output the tag if they haven't provided a number yet.`;
    }

    if (language === 'ta-IN') {
        systemInstruction += `\n\nCRITICAL LANGUAGE INSTRUCTION: The user is speaking in Tamil. You MUST respond ENTIRELY in Tamil (தமிழ்) using natural, friendly conversational Tamil. The booking and whatsapp tags must still remain in English exact syntax.`;
    }

    const neutralHistory = activeCalls[callSid].history;
    let responseText;

    try {
        responseText = await callGemini(systemInstruction, neutralHistory, userInput);
    } catch (geminiError) {
        console.error("Error with Gemini API, falling back to Groq standby:", geminiError.message || geminiError);

        if (!groqClient) {
            return "I'm sorry, I'm having trouble connecting to my system right now. Could you please call back later?";
        }

        try {
            responseText = await callGroq(systemInstruction, neutralHistory, userInput);
            console.log(`✅ Groq standby (${GROQ_MODEL}) handled this turn after Gemini failed.`);
        } catch (groqError) {
            console.error("Groq standby also failed:", groqError.message || groqError);
            return "I'm sorry, I'm having trouble connecting to my system right now. Could you please call back later?";
        }
    }

    // Update history (provider-neutral — future turns can be served by either provider)
    neutralHistory.push({ role: 'user', content: userInput });
    neutralHistory.push({ role: 'assistant', content: responseText });

    // Cap history so marathon conversations don't degrade quality / blow the token
    // budget. 30 messages = 15 turns, plenty for any booking flow; trim keeps the
    // MOST RECENT messages and always cuts at a user-message boundary (even index)
    // so the alternating user/assistant rhythm survives.
    const MAX_HISTORY_MESSAGES = 30;
    if (neutralHistory.length > MAX_HISTORY_MESSAGES) {
        const excess = neutralHistory.length - MAX_HISTORY_MESSAGES;
        neutralHistory.splice(0, excess + (excess % 2));
    }

    return responseText;
}

function clearCallHistory(callSid) {
    delete activeCalls[callSid];
}

module.exports = { processUserInput, clearCallHistory };

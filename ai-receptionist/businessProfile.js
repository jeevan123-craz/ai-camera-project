/**
 * Universal Business Profile Schema, Validation, and Prompt Compiler.
 * Lets any external AI agent (via JSON format import or MCP Server) or Admin UI
 * transform Compass + OpenLine into any business (Clinic, Hardware Shop, Salon,
 * Restaurant, Service Center, etc.) and immediately reflect changes on phone & web.
 */

const VALID_VOICES = ['Aoede', 'Kore', 'Leda', 'Zephyr', 'Puck', 'Charon', 'Fenrir', 'Orus'];

/**
 * Pure structural JSON format specification handed to external AI agents
 * (Claude, ChatGPT, Gemini, MCP clients). Contains ONLY schema format & field
 * definitions — no pre-written business prompt content.
 */
const PROFILE_FORMAT_SPEC = {
    schemaVersion: 'compass_business_profile_v1',
    brandName: '<Short brand name shown in header & sidebar, e.g. string>',
    businessName: '<Full business name used by phone & web AI, e.g. string>',
    businessType: '<Industry category, e.g. Hardware Shop | Hospital / Clinic | Restaurant | Salon | Auto Service | Custom>',
    agentName: '<AI assistant name, e.g. string>',
    agentRole: '<Assistant role title, e.g. Store Assistant | Receptionist | Booking Agent>',
    tagline: '<Short subtitle shown on the portal>',
    greeting: '<Exact opening sentence the AI speaks when answering a call or chat>',
    phone: '<Business contact phone number>',
    address: '<Full physical address & landmarks / parking info>',
    hours: '<Operating days and opening/closing hours>',
    languages: '<Spoken languages & style, e.g. English & natural spoken Tamil>',
    voice: '<One of: Aoede | Kore | Leda | Zephyr | Puck | Charon | Fenrir | Orus>',
    autoAnswer: true,
    bookingEnabled: true,
    bookingLabel: '<Label for bookings, e.g. Appointment | Order / Callback | Site Visit | Table Reservation>',
    emergencyOrUrgentRule: '<Optional rule for urgent requests or emergencies; empty string if not applicable>',
    catalog: [
        {
            name: '<Product, service, item, or treatment name>',
            category: '<Category or department>',
            priceOrFee: '<Price, range, or fee, e.g. Rs.450 or $150>',
            details: '<Key specifications, brands, availability, or notes>',
        },
    ],
    staff: [
        {
            name: '<Staff member, counter, technician, or specialist name>',
            role: '<Role or specialty>',
            availability: '<Working schedule or counter info>',
        },
    ],
    policiesAndFaqs: [
        '<Policy, payment method, delivery/warranty rule, or FAQ answer>',
    ],
    customInstructions: '<Any extra behavior rules, tone guidelines, or upsell/quoting rules>',
};

const DEFAULT_PROFILE = {
    schemaVersion: 'compass_business_profile_v1',
    brandName: 'Compass',
    businessName: 'Compass Health Clinic',
    businessType: 'Hospital / Clinic',
    agentName: 'Axis',
    agentRole: 'AI Receptionist',
    tagline: 'Axis AI cellular calling, permanent cloud recordings, and live clinic scheduling.',
    greeting: "Hey! Compass Health Clinic, this is Axis — how can I help you today?",
    phone: '+1-800-MED-HELP',
    address: '123 Health Ave, Medical District, NY 10001 (Free validated parking in garage behind building; on-site pharmacy)',
    hours: 'Mon–Fri 9:00 AM – 6:00 PM, Sat 10:00 AM – 2:00 PM, Closed Sundays',
    languages: 'English & natural colloquial spoken Tamil (பேச்சுத் தமிழ்)',
    voice: 'Aoede',
    autoAnswer: true,
    bookingEnabled: true,
    bookingLabel: 'Appointment',
    emergencyOrUrgentRule: 'For chest pain, stroke signs, breathing trouble, heavy bleeding, or loss of consciousness, do NOT book — urgently advise calling emergency services right away.',
    catalog: [
        { name: 'General Consultation', category: 'Primary Care', priceOrFee: '$150 self-pay', details: 'Walk-ins welcome (1–2 hr wait); appointments recommended.' },
        { name: 'Specialist Consultation', category: 'Specialty', priceOrFee: '$250 self-pay', details: 'Cardiology, Dermatology, Orthopedics, Neurology, ENT, Pediatrics, and more.' },
        { name: 'Accepted Insurance', category: 'Billing', priceOrFee: 'In-network', details: 'BlueCross, Medicare, Aetna, Cigna, UnitedHealthcare (no Medicaid or out-of-state HMOs).' },
    ],
    staff: [
        { name: 'Dr. K.I. Joseph', role: 'General Physician', availability: 'Fever, cold, flu, general checkups, fatigue' },
        { name: 'Dr. Thomas Alexander', role: 'Cardiologist', availability: 'Chest pain, blood pressure, heart palpitations' },
        { name: 'Dr. S. Pavithra', role: 'Dermatologist', availability: 'Skin rashes, acne, hair loss, moles' },
        { name: 'Dr. K. Baskaran', role: 'Orthopedic Surgeon', availability: 'Joint pain, fractures, back pain, sports injuries' },
        { name: 'Dr. D. Ashwath', role: 'Pediatrician', availability: 'Children health, vaccinations, child fevers' },
        { name: 'Dr. S. Aravindh', role: 'Gastroenterologist', availability: 'Stomach pain, acidity, digestive & liver issues' },
        { name: 'Dr. P. Baskar', role: 'Neurologist', availability: 'Headaches, migraines, dizziness, numbness' },
        { name: 'Dr. A.N. Murugan', role: 'ENT Specialist', availability: 'Ear pain, sore throat, sinus, hearing' },
        { name: 'Dr. Jayanthi Veerappan', role: 'Gynecologist', availability: 'Women health, pregnancy care' },
        { name: 'Dr. P.B. Barani Kumar', role: 'Urologist', availability: 'Urinary issues, kidney stones' },
        { name: 'Dr. T.R. Sivagnanam', role: 'Diabetologist', availability: 'Diabetes, thyroid, hormonal care' },
        { name: 'Dr. J. Venugopal', role: 'Pulmonologist', availability: 'Cough, asthma, breathing difficulty' },
    ],
    policiesAndFaqs: [
        'Cancellations under 24 hours incur a $50 fee.',
        'Free validated parking is available in the garage behind the clinic.',
        'On-site pharmacy is open during clinic hours.',
    ],
    customInstructions: 'Match symptoms to the right specialist, ask one easy question at a time, and always ask if they need anything else before ending a call.',
    updatedAt: null,
};

function cleanStr(val, fallback = '', maxLen = 1000) {
    if (typeof val !== 'string') return fallback;
    const trimmed = val.trim();
    return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

function normalizeCatalog(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw.slice(0, 120)) {
        if (typeof item === 'string' && item.trim()) {
            out.push({ name: item.trim().slice(0, 140), category: 'General', priceOrFee: '', details: '' });
            continue;
        }
        if (!item || typeof item !== 'object') continue;
        const name = cleanStr(item.name || item.title || item.item || item.service || '', '', 140);
        if (!name) continue;
        out.push({
            name,
            category: cleanStr(item.category || item.department || item.type || 'General', 'General', 80),
            priceOrFee: cleanStr(String(item.priceOrFee ?? item.price ?? item.fee ?? item.rate ?? ''), '', 80),
            details: cleanStr(item.details || item.description || item.notes || item.stock || '', '', 400),
        });
    }
    return out;
}

function normalizeStaff(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const member of raw.slice(0, 60)) {
        if (typeof member === 'string' && member.trim()) {
            out.push({ name: member.trim().slice(0, 120), role: '', availability: '' });
            continue;
        }
        if (!member || typeof member !== 'object') continue;
        const name = cleanStr(member.name || member.title || '', '', 120);
        if (!name) continue;
        out.push({
            name,
            role: cleanStr(member.role || member.specialty || member.department || '', '', 120),
            availability: cleanStr(member.availability || member.schedule || member.handles || member.notes || '', '', 240),
        });
    }
    return out;
}

function normalizePolicies(raw) {
    if (typeof raw === 'string') {
        return raw.split(/\r?\n/).map(s => s.replace(/^[-*•]\s*/, '').trim()).filter(Boolean).slice(0, 40);
    }
    if (!Array.isArray(raw)) return [];
    return raw
        .map(p => (typeof p === 'string' ? p.trim() : (p && typeof p === 'object' ? `${p.q || p.question || p.title || ''}: ${p.a || p.answer || p.text || ''}`.trim() : '')))
        .filter(Boolean)
        .slice(0, 40)
        .map(s => s.slice(0, 400));
}

function extractJsonFromText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) throw new Error('Empty input. Paste the JSON produced by your AI agent.');
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenceMatch ? fenceMatch[1].trim() : text;
    try {
        return JSON.parse(candidate);
    } catch (_) {
        const firstBrace = candidate.indexOf('{');
        const lastBrace = candidate.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
            return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
        }
        throw new Error('Could not parse valid JSON. Make sure the external AI output follows the JSON format.');
    }
}

function normalizeProfile(input, existing = DEFAULT_PROFILE) {
    const src = (input && typeof input === 'object') ? input : {};
    const base = existing || DEFAULT_PROFILE;

    const rawVoice = cleanStr(src.voice, base.voice || 'Aoede', 40);
    const voice = VALID_VOICES.find(v => v.toLowerCase() === rawVoice.toLowerCase()) || base.voice || 'Aoede';

    const rawCatalog = src.catalog ?? src.services ?? src.products ?? src.items ?? src.servicesOrCatalog;
    const rawStaff = src.staff ?? src.team ?? src.doctors ?? src.departments ?? src.staffOrDepartments;
    const rawPolicies = src.policiesAndFaqs ?? src.policies ?? src.faqs ?? src.rules;

    const businessName = cleanStr(src.businessName, base.businessName, 120);
    const brandName = cleanStr(src.brandName, src.businessName ? businessName.split(/\s+/).slice(0, 2).join(' ') : base.brandName, 60);
    const agentName = cleanStr(src.agentName, base.agentName, 60);

    return {
        schemaVersion: 'compass_business_profile_v1',
        brandName,
        businessName,
        businessType: cleanStr(src.businessType, base.businessType, 80),
        agentName,
        agentRole: cleanStr(src.agentRole, base.agentRole, 80),
        tagline: cleanStr(src.tagline, base.tagline, 200),
        greeting: cleanStr(
            src.greeting,
            src.businessName ? `Hey! ${businessName}, this is ${agentName} — how can I help you today?` : base.greeting,
            300
        ),
        phone: cleanStr(src.phone, base.phone, 60),
        address: cleanStr(src.address, base.address, 400),
        hours: cleanStr(src.hours, base.hours, 260),
        languages: cleanStr(src.languages, base.languages, 200),
        voice,
        autoAnswer: typeof src.autoAnswer === 'boolean' ? src.autoAnswer : Boolean(base.autoAnswer),
        bookingEnabled: typeof src.bookingEnabled === 'boolean' ? src.bookingEnabled : Boolean(base.bookingEnabled),
        bookingLabel: cleanStr(src.bookingLabel, base.bookingLabel, 60),
        emergencyOrUrgentRule: src.emergencyOrUrgentRule !== undefined
            ? cleanStr(src.emergencyOrUrgentRule, '', 600)
            : (base.emergencyOrUrgentRule || ''),
        catalog: rawCatalog !== undefined ? normalizeCatalog(rawCatalog) : (base.catalog || []),
        staff: rawStaff !== undefined ? normalizeStaff(rawStaff) : (base.staff || []),
        policiesAndFaqs: rawPolicies !== undefined ? normalizePolicies(rawPolicies) : (base.policiesAndFaqs || []),
        customInstructions: src.customInstructions !== undefined
            ? cleanStr(src.customInstructions, '', 2500)
            : (base.customInstructions || ''),
        updatedAt: new Date().toISOString(),
    };
}

function isMedicalProfile(profile) {
    const hay = `${profile?.businessType || ''} ${profile?.businessName || ''} ${profile?.agentRole || ''}`.toLowerCase();
    return /clinic|hospital|medical|doctor|dental|health|pharmacy/.test(hay);
}

/**
 * Compiles the structured profile into the `[CUSTOM_PERSONA]` instruction block
 * pushed to OpenLine (`PUT /v1/agent`), replacing any hardcoded clinic persona.
 */
function compileOpenLinePrompt(profile) {
    const p = profile || DEFAULT_PROFILE;
    const lines = [
        '[CUSTOM_PERSONA]',
        `You are ${p.agentName}, the friendly, warm, human ${p.agentRole} for ${p.businessName} (${p.businessType}).`,
        `Opening Greeting: ${p.greeting}`,
        '',
        'Business Profile:',
        `- Business Name: ${p.businessName}`,
        `- Business Type: ${p.businessType}`,
        p.address ? `- Address & Directions: ${p.address}` : null,
        p.hours ? `- Operating Hours: ${p.hours}` : null,
        p.phone ? `- Contact Phone: ${p.phone}` : null,
        p.languages ? `- Languages & Tone: ${p.languages}` : null,
        `- Scheduling / Booking Mode: ${p.bookingEnabled ? `Enabled (${p.bookingLabel})` : 'Take callback messages via take_message'}`,
    ].filter(Boolean);

    if (Array.isArray(p.catalog) && p.catalog.length > 0) {
        lines.push('', 'Products / Services / Catalog:');
        for (const item of p.catalog) {
            const meta = [item.category, item.priceOrFee].filter(Boolean).join(' | ');
            const desc = item.details ? ` — ${item.details}` : '';
            lines.push(`* ${item.name}${meta ? ` (${meta})` : ''}${desc}`);
        }
    }

    if (Array.isArray(p.staff) && p.staff.length > 0) {
        lines.push('', 'Team / Specialists / Counters:');
        for (const s of p.staff) {
            const role = s.role ? ` — ${s.role}` : '';
            const avail = s.availability ? ` (${s.availability})` : '';
            lines.push(`* ${s.name}${role}${avail}`);
        }
    }

    if (Array.isArray(p.policiesAndFaqs) && p.policiesAndFaqs.length > 0) {
        lines.push('', 'Policies & FAQs:');
        for (const rule of p.policiesAndFaqs) {
            lines.push(`* ${rule}`);
        }
    }

    if (p.emergencyOrUrgentRule) {
        lines.push('', `Urgent / Emergency Rule: ${p.emergencyOrUrgentRule}`);
    }

    if (p.customInstructions) {
        lines.push('', `Additional Instructions:\n${p.customInstructions}`);
    }

    return lines.join('\n').slice(0, 22000);
}

function getPublicProfileSubset(profile) {
    const p = profile || DEFAULT_PROFILE;
    return {
        brandName: p.brandName,
        businessName: p.businessName,
        businessType: p.businessType,
        agentName: p.agentName,
        agentRole: p.agentRole,
        tagline: p.tagline,
        greeting: p.greeting,
        hours: p.hours,
        address: p.address,
        phone: p.phone,
        bookingLabel: p.bookingLabel,
        isMedical: isMedicalProfile(p),
        updatedAt: p.updatedAt,
    };
}

module.exports = {
    VALID_VOICES,
    PROFILE_FORMAT_SPEC,
    DEFAULT_PROFILE,
    extractJsonFromText,
    normalizeProfile,
    isMedicalProfile,
    compileOpenLinePrompt,
    getPublicProfileSubset,
};

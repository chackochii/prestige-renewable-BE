// Referral rules with no database, so they can be tested on their own:
//   - the follow-up statuses every referred person carries;
//   - the id one referred person goes by in the list, the status route and
//     the New Lead page ("fb-<job id>-<position>" for someone a client named
//     on the feedback form, "link-<id>" for someone sent in through the link);
//   - the shared referral link's form (/refer), checked like the website
//     enquiry form: strict per-field rules, every problem listed at once,
//     and a honeypot for bots.

export const REFERRAL_STATUSES = ["new", "contacted", "lead", "not_interested"];
export const MAX_LINK_PEOPLE = 3;

const MAX_INT = 2147483647;

/** The id of a person a client named on a job's feedback form. */
export const feedbackRef = (opportunityId, index) => `fb-${opportunityId}-${index}`;
/** The id of a person sent in through the shared link. */
export const linkRef = (id) => `link-${id}`;

/** "fb-12-0" → { kind: "feedback", opportunityId: 12, index: 0 }; "link-5" → { kind: "link", id: 5 }; anything else → null. */
export const parseReferralRef = (ref) => {
    const text = String(ref ?? "").trim();
    let m = /^fb-([1-9]\d{0,9})-(\d{1,2})$/.exec(text);
    if (m && Number(m[1]) <= MAX_INT) return { kind: "feedback", opportunityId: Number(m[1]), index: Number(m[2]) };
    m = /^link-([1-9]\d{0,9})$/.exec(text);
    if (m && Number(m[1]) <= MAX_INT) return { kind: "link", id: Number(m[1]) };
    return null;
};

// ---- The link's form ---------------------------------------------------------

const RULES = {
    referrerName: { max: 100, min: 2 },
    name: { max: 120, min: 2 },
    email: { max: 254 },
    phone: { max: 30, minDigits: 8, maxDigits: 15 },
    note: { max: 300 },
    businessUnit: { max: 10 },
};
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\s'.-]*$/u;
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const PHONE_RE = /^\+?[\d\s().-]+$/;
const UNIT_RE = /^[A-Z0-9]{2,10}$/;
// Control, zero-width and bidi characters, and the BOM: replaced by a space.
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\uFEFF]/g;

/** One line of text: controls out, whitespace collapsed, trimmed (long values are rejected, not cut). */
const clean = (value) => (typeof value === "string" ? value.slice(0, 2000).replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim() : "");
const digits = (value) => (value.match(/\d/g) || []).length;

/** "" when the phone number looks right, else what is wrong. */
const phoneProblem = (phone) => {
    if (phone.length > RULES.phone.max) return "That phone number is too long.";
    if (!PHONE_RE.test(phone)) return "A phone number can only contain digits, spaces and + ( ) - characters.";
    const n = digits(phone);
    if (n < RULES.phone.minDigits || n > RULES.phone.maxDigits) return `Enter a valid phone number (${RULES.phone.minDigits} to ${RULES.phone.maxDigits} digits).`;
    return "";
};
const emailProblem = (email) => (email.length > RULES.email.max || !EMAIL_RE.test(email) ? "Enter a valid email address." : "");
const nameProblem = (name, rule, whose) => {
    if (!name) return `Enter ${whose} name.`;
    if (name.length < rule.min) return `Enter ${whose} full name.`;
    if (name.length > rule.max) return `That name is too long (${rule.max} characters max).`;
    if (!NAME_RE.test(name)) return "A name can only contain letters, spaces, apostrophes and hyphens.";
    return "";
};

/**
 * body: { referrerName, referrerPhone, referrerEmail?, referrerIsCustomer? ("yes" | "no"),
 *         people: [{ name, phone?, email?, note? }] (1 to 3, each with a phone or an email),
 *         consent: true, businessUnit? (the link's ?unit= code), website? (honeypot) }
 * → { errors: [{ field, message }], honeypot, fields: { businessUnit, referrer, people } }.
 * A person's problems are reported on field "people.<position>".
 */
export const validateReferralLink = (body) => {
    const src = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const errors = [];
    const fail = (field, message) => errors.push({ field, message });

    const referrerName = clean(src.referrerName);
    const nameIssue = nameProblem(referrerName, RULES.referrerName, "your");
    if (nameIssue) fail("referrerName", nameIssue);

    const referrerPhone = clean(src.referrerPhone);
    if (!referrerPhone) fail("referrerPhone", "Enter your phone number.");
    else if (phoneProblem(referrerPhone)) fail("referrerPhone", phoneProblem(referrerPhone));

    const referrerEmail = clean(src.referrerEmail).toLowerCase();
    if (referrerEmail && emailProblem(referrerEmail)) fail("referrerEmail", emailProblem(referrerEmail));

    const referrerIsCustomer = src.referrerIsCustomer === "yes" ? true : src.referrerIsCustomer === "no" ? false : null;

    const list = (Array.isArray(src.people) ? src.people : []).filter((p) => p && typeof p === "object" && !Array.isArray(p));
    if (!list.length) fail("people", "Add at least one person you would like to refer.");
    if (list.length > MAX_LINK_PEOPLE) fail("people", `Add at most ${MAX_LINK_PEOPLE} people at a time.`);
    const people = list.slice(0, MAX_LINK_PEOPLE).map((p, i) => {
        const who = `Person ${i + 1}`;
        const name = clean(p.name);
        const phone = clean(p.phone);
        const email = clean(p.email).toLowerCase();
        const note = clean(p.note);
        const problem =
            nameProblem(name, RULES.name, "their") ||
            (!phone && !email ? "Add their phone number or email." : "") ||
            (phone ? phoneProblem(phone) : "") ||
            (email ? emailProblem(email) : "") ||
            (note.length > RULES.note.max ? `The note is too long (${RULES.note.max} characters max).` : "");
        if (problem) fail(`people.${i}`, `${who}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`);
        return { name, phone: phone || null, email: email || null, note: note || null };
    });

    if (src.consent !== true) fail("consent", "Please confirm the people you named are happy for us to contact them.");

    // Comes from the link, not the form: a bad value means a broken link.
    const businessUnit = clean(src.businessUnit).toUpperCase();
    if (businessUnit && (businessUnit.length > RULES.businessUnit.max || !UNIT_RE.test(businessUnit)))
        fail("businessUnit", "This referral link is not valid. Please use the link you were given, or contact us directly.");

    return {
        errors,
        honeypot: typeof src.website === "string" && src.website.trim() !== "",
        fields: { businessUnit, referrer: { name: referrerName, phone: referrerPhone, email: referrerEmail || null, isCustomer: referrerIsCustomer }, people },
    };
};

// The number as WhatsApp wants it: country code first, digits only.
// The business is Australian, so a local number (0412 345 678, or without the 0)
// gets +61. Anything else has to say its own country code; guessing one would
// open a chat with a stranger, or fail as "invalid number".
// prestige-renewable-FE/src/helpers/crewMessage.js follows the same rule.
export const whatsappDigits = (phone) => {
    const text = String(phone ?? "").trim();
    if (!/^\+?[\d\s().-]+$/.test(text)) return "";
    const digits = text.replace(/\D/g, "");
    let full = "";
    if (text.startsWith("+")) full = digits;
    else if (digits.startsWith("00")) full = digits.slice(2);
    else if (digits.startsWith("0")) full = digits.length === 10 ? `61${digits.slice(1)}` : "";
    else if (digits.startsWith("61")) full = digits;
    else if (digits.length === 9 && digits.startsWith("4")) full = `61${digits}`;
    else if (digits.length >= 11) full = digits; // long enough to carry its country code
    return full.length >= 9 && full.length <= 15 ? full : "";
};

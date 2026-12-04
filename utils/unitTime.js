// Calendar dates the server decides on its own — the day a quote is dated, the
// year in a job or purchase-order number, the day a site-visit form was sent,
// the due date a notice quotes — belong to the business unit, in the timezone
// set on it (business_units.timezone), never UTC or the server's own clock.
// At 9 am in Sydney it is still the previous day in UTC, and the server may run
// anywhere.

/** What every unit starts with (the business_units.timezone default). */
export const DEFAULT_TIME_ZONE = "Australia/Sydney";

/** The unit itself (anything with `timezone`) or the zone name. */
const zoneOf = (unitOrZone) => (typeof unitOrZone === "string" ? unitOrZone : unitOrZone?.timezone);

const known = new Map();

/**
 * The unit's zone as a name Intl accepts. The timezone is free text on the
 * settings screen, so one Intl does not know falls back to the default rather
 * than failing the request that needed a date.
 */
export const unitZone = (unitOrZone) => {
    const raw = zoneOf(unitOrZone);
    const wanted = typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_TIME_ZONE;
    if (!known.has(wanted)) {
        let zone = wanted;
        try {
            new Intl.DateTimeFormat("en-CA", { timeZone: wanted });
        } catch {
            zone = DEFAULT_TIME_ZONE;
        }
        known.set(wanted, zone);
    }
    return known.get(wanted);
};

const formatters = new Map();

/** A formatter for the zone: the calendar date, and with `clock` the time of day too. */
const formatterFor = (zone, clock = false) => {
    const key = `${zone}|${clock}`;
    if (!formatters.has(key)) {
        const options = { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone };
        if (clock) Object.assign(options, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
        formatters.set(key, new Intl.DateTimeFormat("en-CA", options));
    }
    return formatters.get(key);
};

const partsOf = (zone, at, clock) => Object.fromEntries(formatterFor(zone, clock).formatToParts(at).map((part) => [part.type, part.value]));

/** "2026-10-05": the calendar date at `at` (now by default) where the unit is. */
export const unitDate = (unitOrZone, at = new Date()) => {
    const parts = partsOf(unitZone(unitOrZone), at, false);
    return `${parts.year}-${parts.month}-${parts.day}`;
};

/** "26": the two-digit year at `at` where the unit is — the year in job and purchase-order numbers. */
export const unitYear2 = (unitOrZone, at = new Date()) => unitDate(unitOrZone, at).slice(2, 4);

/** How far the zone's clocks are ahead of UTC at the instant `ms`, in ms (Sydney in summer: +11 h). */
const offsetAt = (zone, ms) => {
    const p = partsOf(zone, new Date(ms), true);
    const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
    return wall - (ms - (((ms % 1000) + 1000) % 1000));
};

/**
 * The instant the unit's day begins: midnight where the unit is, on the date
 * at `at`, moved on `plusDays` calendar days. "Today" on a dashboard is
 * [unitDayStart(unit), unitDayStart(unit, now, 1)) — the server's own midnight
 * (setHours(0)) is the wrong day for most of the morning in Sydney.
 */
export const unitDayStart = (unitOrZone, at = new Date(), plusDays = 0) => {
    const zone = unitZone(unitOrZone);
    const [year, month, day] = unitDate(zone, at).split("-").map(Number);
    const wall = Date.UTC(year, month - 1, day + plusDays); // that midnight, read as if it were UTC
    // The offset at the guess, then at the answer: right across a daylight-saving change.
    const guess = wall - offsetAt(zone, wall);
    return new Date(wall - offsetAt(zone, guess));
};

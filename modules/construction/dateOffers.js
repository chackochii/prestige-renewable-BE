// The install dates the office offers the customer (Construction → Crew & dates,
// step 2). The customer can only accept the dates or reject them with a reason;
// they cannot pick their own. Each offer is kept on the customer_slots task
// (task.offers, newest last) with its answer, so a rejected date and the reason
// stay on the job when a new one is offered.
//
// Pure functions only (no database), so the rules can be tested on their own.
import { partsOf } from "../crew/availability.js";

export const OFFER_KEEP = 10; // offers kept on the job
export const REASON_MAX = 1000;
export const NAME_MAX = 120;
const OPEN = ["offered", "accepted"]; // an offer that is still standing

/** The newest offer on the customer_slots task, or null when none was ever made. */
export const currentOffer = (task) => {
    const list = Array.isArray(task?.offers) ? task.offers : [];
    return list.length ? list[list.length - 1] : null;
};

/**
 * The days a set of crew bookings covers, one entry per date: [{ date, part }], soonest first.
 * Two crews on one date count once; a morning and an afternoon booking on the same date make a full day.
 */
export const daysOfBookings = (bookings) => {
    const halves = new Map();
    for (const b of bookings) {
        const date = b.date ?? b.day;
        halves.set(date, new Set([...(halves.get(date) ?? []), ...partsOf(b.part)]));
    }
    return [...halves.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, set]) => ({ date, part: set.size === 2 ? "full" : [...set][0] }));
};

/** A new offer. */
export const newOffer = ({ id, days, crews, by, byId, at }) => ({ id, offeredAt: at, offeredBy: by ?? "", offeredById: byId ?? null, days, crews, status: "offered" });

/** The offers with every standing one (waiting or accepted) marked withdrawn: a new offer, or a release, replaces them. */
export const withdrawStanding = (offers, at, why) =>
    (offers ?? []).map((o) => (OPEN.includes(o.status) ? { ...o, status: "withdrawn", withdrawnAt: at, ...(why ? { withdrawnWhy: why } : {}) } : o));

/** The offers after adding one: the oldest drop off once there are more than OFFER_KEEP. */
export const addOffer = (offers, offer, at) => [...withdrawStanding(offers, at, "replaced"), offer].slice(-OFFER_KEEP);

const clean = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * Whether an answer to an offer can be taken: null when it can, otherwise { status, message, field? }.
 * `offerId` is the offer the person was looking at; if it is no longer the newest they must look again.
 */
export const answerProblem = (offer, { offerId, answer, name, reason }) => {
    if (!offer) return { status: 409, message: "There are no dates waiting for an answer. Please call us." };
    if (!["accept", "reject"].includes(answer)) return { status: 400, message: "Accept the dates or reject them" };
    if (!clean(name, NAME_MAX)) return { status: 400, message: "Enter your name", field: "name", fieldMessage: "Enter your name." };
    if (offerId !== undefined && offerId !== null && String(offerId) !== offer.id) return { status: 409, message: "These dates have changed. Please reload the page to see the latest." };
    if (offer.status === "accepted" || offer.status === "rejected") return { status: 409, message: "These dates have already been answered. Please call us if you need to change that." };
    if (offer.status !== "offered") return { status: 409, message: "These dates are not on offer any more. Please call us." };
    if (answer === "reject" && !clean(reason, REASON_MAX)) return { status: 400, message: "Tell us why these dates do not suit you", field: "reason", fieldMessage: "Tell us why these dates do not suit you." };
    return null;
};

/** The offer with the answer on it. `via` is "link" (the customer) or "phone" (the office wrote it down). */
export const withAnswer = (offer, { answer, name, reason, via, recordedBy, at }) => ({
    ...offer,
    status: answer === "accept" ? "accepted" : "rejected",
    answeredAt: at,
    answeredBy: clean(name, NAME_MAX),
    answeredVia: via,
    ...(via === "phone" && recordedBy ? { recordedBy } : {}),
    ...(answer === "reject" ? { reason: clean(reason, REASON_MAX) } : {}),
});

/** Why the crew and dates cannot be locked yet, or "" when they can. */
export const lockProblem = (offer, bookingCount) => {
    if (!offer || offer.status !== "accepted") return "The customer has not accepted the dates yet.";
    if (!bookingCount) return "No crew days are held for this job. Offer the dates again.";
    return "";
};

/**
 * What the customer's page shows: "none" (nothing on offer), "offered" (waiting for their answer),
 * "accepted", "rejected", "booked" (locked in) or "closed" (the job is past construction).
 */
export const pageState = ({ offer, locked, closed }) => {
    if (closed) return "closed";
    if (locked) return "booked";
    if (!offer) return "none";
    return ["offered", "accepted", "rejected"].includes(offer.status) ? offer.status : "none";
};

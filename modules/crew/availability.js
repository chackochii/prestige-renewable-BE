// What a crew's calendar mark means, and how bookings fit into it.
//   full / first / second  the crew is FREE all day / in the morning / in the afternoon
//   leave / unavailable    the crew is away
//   no mark                nothing said: the crew is not offered
// A booking takes "full" (both halves), "first" (morning) or "second" (afternoon) out of that free time.

/** The halves of the day a calendar mark leaves free. */
export const FREE_PARTS = { full: ["first", "second"], first: ["first"], second: ["second"] };

/** The halves a booking part takes. */
export const partsOf = (part) => (part === "full" ? ["first", "second"] : [part]);

/** Whether a calendar mark leaves the whole of a booking part free. */
export const covers = (state, part) => partsOf(part).every((p) => (FREE_PARTS[state] ?? []).includes(p));

/** The time slot a customer picks → the half it needs. */
export const PART_OF_TIME = { morning: "first", afternoon: "second" };

export const STATE_WORDS = { full: "free all day", first: "free in the morning only", second: "free in the afternoon only", leave: "on leave", unavailable: "not available" };

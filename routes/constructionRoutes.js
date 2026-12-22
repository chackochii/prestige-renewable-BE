import { Router } from "express";
import * as construction from "../modules/construction/controller/constructionController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission from "../middleware/requirePermission.js";

const router = Router();

router.use(tokenValidator);

// A job's construction record and its scheduling (crew & dates). Reading is
// construction.read; saving, offering and confirming slots, and locking or
// releasing the crew is construction.update. A job outside the caller's units
// answers 404.
const read = requirePermission("construction.read");
const write = requirePermission("construction.update");

router.get("/jobs/:opportunityId", read, construction.getOne); // → { opportunityId, record (with crew: the booked days), slotCrews: { [slotId]: crews free }, version, updatedAt }
router.patch("/jobs/:opportunityId", write, construction.save); // { set?: { electricalContractor?, civilContractor?, variations? }, tasks?: { [taskKey]: {…} } }
router.put("/jobs/:opportunityId/slots", write, construction.slots); // { add?, remove?: [{ date, time: morning|afternoon }] } - the days the customer can do
router.post("/jobs/:opportunityId/slots/share", write, construction.shareSlots); // { via: email|whatsapp, to } → + linkToken for the customer's date picker
router.post("/jobs/:opportunityId/slots/link", write, construction.slotsLink); // → + linkToken, to copy
router.put("/jobs/:opportunityId/schedule", write, construction.lock); // { installWindowStart, installWindowEnd, electricalContractor?, civilContractor?, bookings: [{ crewId, date, part: full|first|second }] }
router.delete("/jobs/:opportunityId/schedule", write, construction.release);
router.post("/jobs/:opportunityId/prestart/send", write, construction.sendPack); // { crewId?, crewName, phone } - all four parts must be approved → the record + linkToken (WhatsApp)
router.post("/jobs/:opportunityId/prestart/link", write, construction.packLink); // the sent pack's link again → the record + linkToken
router.post("/jobs/:opportunityId/crew-forms/:tab/send", write, construction.sendForm); // { via: whatsapp|email, crewId?, crewName, phone?, email? } → the record + linkToken (tab: onsite | extras | warranty)
router.post("/jobs/:opportunityId/crew-forms/:tab/link", write, construction.formLink); // the sent form's link again → the record + linkToken
router.post("/jobs/:opportunityId/share/ccew/send", write, construction.sendCcew); // { via: email|whatsapp, to } → the record + linkToken (the client's link)
router.post("/jobs/:opportunityId/share/ccew/link", write, construction.ccewShareLink); // the shared CCEW's link again → the record + linkToken

export default router;

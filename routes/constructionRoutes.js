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
router.put("/jobs/:opportunityId/slots", write, construction.slots); // { slots: [{ id?, date, time: morning|afternoon }] } - each needs a crew free
router.post("/jobs/:opportunityId/slots/confirm", write, construction.confirm); // { slotId }
router.put("/jobs/:opportunityId/schedule", write, construction.lock); // { installWindowStart, installWindowEnd, electricalContractor?, civilContractor?, bookings: [{ crewId, date, part: full|first|second }] }
router.delete("/jobs/:opportunityId/schedule", write, construction.release);
router.post("/jobs/:opportunityId/prestart/send", write, construction.sendPack); // { crewId?, crewName, phone } - all four parts must be approved → the record + linkToken (WhatsApp)
router.post("/jobs/:opportunityId/prestart/link", write, construction.packLink); // the sent pack's link again → the record + linkToken
router.post("/jobs/:opportunityId/crew-forms/:tab/send", write, construction.sendForm); // { via: whatsapp|email, crewId?, crewName, phone?, email? } → the record + linkToken (tab: onsite | extras | warranty)
router.post("/jobs/:opportunityId/crew-forms/:tab/link", write, construction.formLink); // the sent form's link again → the record + linkToken

export default router;

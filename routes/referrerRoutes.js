import { Router } from "express";
import { getAll, getClientReferrals } from "../modules/referrer/controller/referrerController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission from "../middleware/requirePermission.js";
import { requireUnitAccess } from "../middleware/requireUnitAccess.js";

const router = Router();

// Light directory read (id, organisation, contact, status) for attribution
// pickers — no payment details. Management routes ship with the referrers page.
router.get("/", tokenValidator, getAll); // ?status=active|inactive|all

// The people clients named on their feedback form, with the client who named
// them: the Referrers page's first card. Names and contact details of third
// parties, so it needs the page's own permission AND leads.read, in the units
// the caller works in.
router.get(
    "/client-referrals",
    tokenValidator,
    requirePermission("page.referrers.view"),
    requirePermission("leads.read"),
    requireUnitAccess((req) => req.query.businessUnitId),
    getClientReferrals,
); // ?businessUnitId= → [{ name, phone, email, note, client: { name, number, … } }]

export default router;

import { Router } from "express";
import { getAll, getClientReferrals, getNetwork } from "../modules/referrer/controller/referrerController.js";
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
// The Referrals page's network card: a page of referrers with what each has brought the unit (accepted values,
// by tier), so the same two permissions as the card below it.
router.get(
    "/network",
    tokenValidator,
    requirePermission("page.referrers.view"),
    requirePermission("leads.read"),
    requireUnitAccess((req) => req.query.businessUnitId),
    getNetwork,
); // ?businessUnitId=&status=&ids=1,2&page=&pageSize= → [{ id, organisation, …, introduced: { leads, byTier } }] + total, page, pageSize

router.get(
    "/client-referrals",
    tokenValidator,
    requirePermission("page.referrers.view"),
    requirePermission("leads.read"),
    requireUnitAccess((req) => req.query.businessUnitId),
    getClientReferrals,
); // ?businessUnitId=&search=&page=&pageSize= → [{ name, phone, email, note, client: { name, number, … } }] + total, clients, page, pageSize

export default router;

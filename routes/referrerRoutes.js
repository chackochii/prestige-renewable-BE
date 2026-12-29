import { Router } from "express";
import { getAll, getClientReferral, getClientReferrals, getNetwork, updateClientReferralStatus } from "../modules/referrer/controller/referrerController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission, { requireAnyPermission } from "../middleware/requirePermission.js";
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
); // ?businessUnitId=&search=&status=&kind=feedback|link&page=&pageSize= → [{ id, kind, name, phone, email, note, client | referrer, status, lead, … }] + total, clients, viaLink, page, pageSize

// One referred person, by id ("fb-<job id>-<position>" or "link-<id>"): the New Lead page fills
// itself in from it. The unit is checked in the service, from the person's own record.
router.get("/client-referrals/:ref", tokenValidator, requirePermission("page.referrers.view"), requirePermission("leads.read"), getClientReferral);
// Follow-up status (new, contacted, lead, not_interested). Working through referrals is
// lead-capture work: anyone who may create leads (Create lead already marks the person) or
// update them may set it. The page's own permission too.
router.patch(
    "/client-referrals/:ref/status",
    tokenValidator,
    requirePermission("page.referrers.view"),
    requireAnyPermission("leads.create", "leads.update"),
    updateClientReferralStatus,
); // { status } → the person

export default router;

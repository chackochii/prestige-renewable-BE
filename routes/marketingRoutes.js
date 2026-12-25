// Marketing: campaign briefs, their approval and performance
// (modules/campaign). Guarded by marketing.*; ADM bypasses in code. The
// approver of a brief is never the person who sent it (campaignService).
// There is no create: campaigns arrive from the Google Ads sync as drafts.
import { Router } from "express";
import {
    approve,
    close,
    getOne,
    list,
    options,
    reject,
    remove,
    reopen,
    submit,
    syncGoogleAds,
    update,
} from "../modules/campaign/controller/campaignController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission, { requireAnyPermission } from "../middleware/requirePermission.js";
import { requireUnitAccess } from "../middleware/requireUnitAccess.js";

const router = Router();

router.use(tokenValidator);

const read = requirePermission("marketing.read");
const write = requirePermission("marketing.update");
const unitInQuery = requireUnitAccess((req) => req.query.businessUnitId);
const unitInBody = requireUnitAccess((req) => req.body?.businessUnitId);

router.get("/campaigns", read, unitInQuery, list); // ?businessUnitId=&status=&platform=&search=&page=&pageSize= → data: [one page of campaigns], total, page, pageSize, counts, unapproved, totals
// The lead form's campaign picker: anyone who captures or edits leads.
router.get("/campaigns/options", requireAnyPermission("marketing.read", "leads.create", "leads.update"), unitInQuery, options); // → [{ id, name, platform, … }]
router.get("/campaigns/:id", read, getOne); // → campaign + daily + leads
router.patch("/campaigns/:id", write, update); // brief fields; what may change depends on the status
router.delete("/campaigns/:id", requirePermission("marketing.delete"), remove); // drafts / rejected with no leads
router.post("/campaigns/:id/submit", write, submit); // draft | rejected → submitted
router.post("/campaigns/:id/approve", requirePermission("marketing.approve"), approve); // submitted → approved
router.post("/campaigns/:id/reject", requirePermission("marketing.approve"), reject); // { reason } submitted → rejected
router.post("/campaigns/:id/close", write, close); // approved → closed
router.post("/campaigns/:id/reopen", write, reopen); // closed → approved
router.post("/google-ads/sync", write, unitInBody, syncGoogleAds); // { businessUnitId, days? } → { connections: [{ campaigns, leads, error }] }

export default router;

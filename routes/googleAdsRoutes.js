// Signing a Google Ads connection in to Google (see
// modules/lead/service/googleAdsAuthService.js for the flow). Open to admins
// (admin.*) and to marketing (marketing.*): the Marketing page connects the
// account its spend is read from.
//
// GOOGLE_REDIRECT_URI must be this router's /callback exactly, and be
// registered on the OAuth client in Google Cloud.
import { Router } from "express";
import { account, accounts, authorize, callback, complete, disconnect, status } from "../modules/lead/controller/googleAdsController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import { requireAnyPermission } from "../middleware/requirePermission.js";
import { requireUnitAccess } from "../middleware/requireUnitAccess.js";
import rateLimit from "../middleware/rateLimit.js";

const router = Router();

// No token: Google redirects the browser here. It stores nothing — it only
// sends the browser back to the frontend, which finishes with POST /complete.
router.get("/callback", rateLimit({ name: "google-ads-callback", windowMs: 15 * 60 * 1000, max: 60 }), callback);

router.use(tokenValidator);

const read = requireAnyPermission("admin.read", "marketing.read");
const manage = requireAnyPermission("admin.update", "marketing.update");

router.get("/status", read, requireUnitAccess((req) => req.query.businessUnitId), status); // ?businessUnitId= → { setup, connections }
router.post("/authorize", manage, requireUnitAccess((req) => req.body?.businessUnitId), authorize); // { businessUnitId, connectionId?, returnPath? } → { url, connectionId }
router.post("/complete", manage, complete); // { code, state } → { connection, accountError }
router.get("/connections/:id/accounts", manage, accounts); // → [{ customerId, name, currencyCode, manager, loginCustomerId, selectable }]
router.put("/connections/:id/account", manage, account); // { customerId, loginCustomerId? } → { connection, accountError }
router.delete("/connections/:id/authorization", manage, disconnect); // → { connection }

export default router;

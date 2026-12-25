import { Router } from "express";
import * as payments from "../modules/finance/controller/customerPaymentController.js";
import * as plans from "../modules/finance/controller/invoicePlanController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission, { requireAnyPermission } from "../middleware/requirePermission.js";
import { requireUnitAccess } from "../middleware/requireUnitAccess.js";

const router = Router();

router.use(tokenValidator);

// Amounts owed by customers, GST included, and the receipts against them.
// Guarded by the invoicing permissions (finance), the same module as billing.
router.get("/", requirePermission("invoicing.read"), requireUnitAccess((req) => req.query.businessUnitId), payments.getAll); // ?businessUnitId=&opportunityId=&opportunityIds=1,2,3&projectId=&status=&outstanding=1&receipts=waiting&search=&sort=due|newest&page=&pageSize= → one page + totals over every match
// The stat cards: the figures over every invoice of the unit, whatever page is open. Before "/:id" so it is not read as an id.
router.get("/summary", requirePermission("invoicing.read"), requireUnitAccess((req) => req.query.businessUnitId), payments.summary); // ?businessUnitId= → { totals, invoices, receiptsWaiting }
router.post("/", requirePermission("invoicing.create"), payments.create); // { opportunityId, description, amountEx | amountInc, gstRatePct?, milestone?, dueAt?, invoiceNumber?, projectId?, notes? }
// A job's invoice plan: the stages its accepted value is billed in and each one's share. The stages still to be
// invoiced are balanced to 100% whenever an invoice is raised, changed or cancelled (invoicePlanService).
router.get("/plan/:opportunityId", requirePermission("invoicing.read"), plans.getPlan); // → { opportunityId, contract, saved, stages: [{ key, label, percent }], raisedPercent, remainingPercent }
router.put("/plan/:opportunityId", requireAnyPermission("invoicing.create", "invoicing.update"), plans.savePlan); // { stages: [{ key, label, percent }], changedKey? } → the same, balanced and saved
router.get("/:id", requirePermission("invoicing.read"), payments.getOne);
router.patch("/:id", requirePermission("invoicing.update"), payments.update); // any create field; status: cancelled | unpaid
router.post("/:id/receipts", requirePermission("invoicing.update"), payments.addReceipt); // { amount, receivedAt?, method?, reference?, note? }
router.post("/:id/link", requirePermission("invoicing.update"), payments.createLink); // { paymentDetails? } → { token, url } for the customer's invoice form
router.post("/:id/submission", requirePermission("invoicing.update"), payments.reviewReceipt); // { decision: approve | reject, amount, receivedAt?, method?, reference?, reason? }
router.delete("/:id/receipts/:receiptId", requirePermission("invoicing.update"), payments.removeReceipt);
router.delete("/:id", requirePermission("invoicing.delete"), payments.remove); // only when nothing has been received

export default router;

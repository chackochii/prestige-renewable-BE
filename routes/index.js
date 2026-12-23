import { Router } from "express";
import activityRoutes from "./activityRoutes.js";
import aiSkillRoutes from "./aiSkillRoutes.js";
import businessUnitRoutes from "./businessUnitRoutes.js";
import customerPaymentRoutes from "./customerPaymentRoutes.js";
import dashboardRoutes from "./dashboardRoutes.js";
import equipmentCategoryRoutes from "./equipmentCategoryRoutes.js";
import equipmentRoutes from "./equipmentRoutes.js";
import googleAdsRoutes from "./googleAdsRoutes.js";
import installationRoutes from "./installationRoutes.js";
import jobScheduleRoutes from "./jobScheduleRoutes.js";
import loanRequestRoutes from "./loanRequestRoutes.js";
import projectRoutes from "./projectRoutes.js";
import quoteApprovalRoutes from "./quoteApprovalRoutes.js";
import supplierRoutes from "./supplierRoutes.js";
import collaborationRoutes from "./collaborationRoutes.js";
import dnspNetworkRoutes from "./dnspNetworkRoutes.js";
import crewRoutes from "./crewRoutes.js";
import constructionRoutes from "./constructionRoutes.js";
import inboundLeadRoutes from "./inboundLeadRoutes.js";
import integrationRoutes from "./integrationRoutes.js";
import inventoryRoutes from "./inventoryRoutes.js";
import labourRoutes from "./labourRoutes.js";
import marketingRoutes from "./marketingRoutes.js";
import notificationRoutes from "./notificationRoutes.js";
import opportunityRoutes from "./opportunityRoutes.js";
import pageRoutes from "./pageRoutes.js";
import publicRoutes from "./publicRoutes.js";
import referrerRoutes from "./referrerRoutes.js";
import roleRoutes from "./roleRoutes.js";
import userRoutes from "./userRoutes.js";
import webhookRoutes from "./webhookRoutes.js";

const router = Router();

router.get("/", (req, res) => {
    res.json({ message: "API Working" });
});

router.use("/activity", activityRoutes); // the activity log
router.use("/ai-skills", aiSkillRoutes); // Admin → AI skills: the proposal skill, its files and calculator settings
router.use("/business-units", businessUnitRoutes);
router.use("/customer-payments", customerPaymentRoutes); // what customers owe, GST included
router.use("/dashboard", dashboardRoutes); // the central dashboard and the team view previews
router.use("/equipment", equipmentRoutes); // equipment, supplier prices, margins, the sales price list
router.use("/equipment-categories", equipmentCategoryRoutes);
router.use("/google-ads", googleAdsRoutes); // signing a Google Ads connection in to Google; /callback takes no token
router.use("/installations", installationRoutes); // completed installations
router.use("/jobs", jobScheduleRoutes); // job scheduling by team
router.use("/loan-requests", loanRequestRoutes); // finance applications
router.use("/projects", projectRoutes); // project status
router.use("/quote-approvals", quoteApprovalRoutes); // the Senior Sales approval queue
router.use("/suppliers", supplierRoutes); // suppliers and supplier credit
router.use("/collaboration", collaborationRoutes);
router.use("/dnsp-networks", dnspNetworkRoutes);
router.use("/crews", crewRoutes);
router.use("/construction", constructionRoutes); // a job's construction record, customer slots and crew & dates
router.use("/inbound-leads", inboundLeadRoutes); // the lead inbox (ad-platform leads awaiting review)
router.use("/integrations", integrationRoutes); // lead connections (admin)
router.use("/inventory", inventoryRoutes); // products, stock, warehouses, job reservations, purchase orders, the quote price list
router.use("/labour", labourRoutes); // the priced labour and service list the quote offers
router.use("/marketing", marketingRoutes); // campaign briefs, approval, performance, Google Ads sync
router.use("/notifications", notificationRoutes);
router.use("/opportunities", opportunityRoutes);
router.use("/pages", pageRoutes);
router.use("/public", publicRoutes); // no token: website enquiry form
router.use("/referrers", referrerRoutes);
router.use("/roles", roleRoutes);
router.use("/users", userRoutes);
router.use("/webhooks", webhookRoutes); // no token: Meta / Google Ads deliveries, verified by signature / key

export default router;

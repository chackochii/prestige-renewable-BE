// Central model registry — imports every module's model and wires associations.
import { DataTypes } from "sequelize";
import { sequelize } from "../config/db.js";
import { installAuthCacheHooks } from "../utils/authCache.js";

import defineBusinessUnit from "../modules/businessUnit/model/businessUnit.js";
import defineRole from "../modules/role/model/role.js";
import definePermission from "../modules/role/model/permission.js";
import defineRolePermission from "../modules/role/model/rolePermission.js";
import defineUser from "../modules/user/model/user.js";
import defineUserBusinessUnit from "../modules/user/model/userBusinessUnit.js";
import defineAppPage from "../modules/page/model/appPage.js";
import defineBusinessUnitPage from "../modules/page/model/businessUnitPage.js";
import defineIntegrationConnection from "../modules/lead/model/integrationConnection.js";
import defineInboundLead from "../modules/lead/model/inboundLead.js";
import defineReferrer from "../modules/referrer/model/referrer.js";
import defineLinkReferral from "../modules/referrer/model/linkReferral.js";
import defineOpportunity from "../modules/opportunity/model/opportunity.js";
import defineOpportunityHistory from "../modules/opportunity/model/opportunityHistory.js";
import defineQuote from "../modules/opportunity/model/quote.js";
import defineQuoteItem from "../modules/opportunity/model/quoteItem.js";
import defineQuoteCost from "../modules/opportunity/model/quoteCost.js";
import defineQuoteVersion from "../modules/opportunity/model/quoteVersion.js";
import defineDnspNetwork from "../modules/dnsp/model/dnspNetwork.js";
import defineCrew from "../modules/crew/model/crew.js";
import defineCrewDay from "../modules/crew/model/crewDay.js";
import defineCrewBooking from "../modules/crew/model/crewBooking.js";
import defineConstructionJob from "../modules/construction/model/constructionJob.js";
import defineEstimate from "../modules/opportunity/model/estimate.js";
import defineEstimateOption from "../modules/opportunity/model/estimateOption.js";
import defineProposal from "../modules/opportunity/model/proposal.js";
import defineRequoteRequest from "../modules/opportunity/model/requoteRequest.js";
import defineVariation from "../modules/opportunity/model/variation.js";
import defineApproval from "../modules/opportunity/model/approval.js";
import definePurchaseOrder from "../modules/opportunity/model/purchaseOrder.js";
import defineProcurementJob from "../modules/opportunity/model/procurementJob.js";
import defineSiteWorkSubstage from "../modules/opportunity/model/siteWorkSubstage.js";
import defineRebate from "../modules/opportunity/model/rebate.js";
import defineBillingRequest from "../modules/billing/model/billingRequest.js";
import defineDocument from "../modules/document/model/document.js";
import defineAuditLog from "../modules/audit/model/auditLog.js";
import defineNotification from "../modules/notification/model/notification.js";
import defineDataExport from "../modules/export/model/dataExport.js";
import defineCampaign from "../modules/campaign/model/campaign.js";
import defineCampaignDailyMetric from "../modules/campaign/model/campaignDailyMetric.js";
import defineCollaborationRequest from "../modules/collaboration/model/collaborationRequest.js";
import defineCollaborationProgress from "../modules/collaboration/model/collaborationProgress.js";
import defineCollaborationAttachment from "../modules/collaboration/model/collaborationAttachment.js";
import defineCollaborationEvent from "../modules/collaboration/model/collaborationEvent.js";
import defineCollaborationSiteVisit from "../modules/collaboration/model/collaborationSiteVisit.js";
import defineActivityLog from "../modules/activity/model/activityLog.js";
import defineEquipmentCategory from "../modules/equipment/model/equipmentCategory.js";
import defineSupplier from "../modules/equipment/model/supplier.js";
import defineEquipment from "../modules/equipment/model/equipment.js";
import defineEquipmentSupplierPrice from "../modules/equipment/model/equipmentSupplierPrice.js";
import defineSupplierTransaction from "../modules/equipment/model/supplierTransaction.js";
import defineLeadAssignment from "../modules/opportunity/model/leadAssignment.js";
import defineQuoteApproval from "../modules/opportunity/model/quoteApproval.js";
import defineLoanRequest from "../modules/finance/model/loanRequest.js";
import defineLoanRequestMessage from "../modules/finance/model/loanRequestMessage.js";
import defineCustomerPayment from "../modules/finance/model/customerPayment.js";
import defineInvoicePlan from "../modules/finance/model/invoicePlan.js";
import defineProject from "../modules/delivery/model/project.js";
import defineJobSchedule from "../modules/delivery/model/jobSchedule.js";
import defineInstallation from "../modules/delivery/model/installation.js";
import defineAiSkill from "../modules/aiSkill/model/aiSkill.js";
import defineAiSkillVersion from "../modules/aiSkill/model/aiSkillVersion.js";
import defineEnergyProposal from "../modules/energyProposal/model/energyProposal.js";
import defineWarehouse from "../modules/inventory/model/warehouse.js";
import defineStockLevel from "../modules/inventory/model/stockLevel.js";
import defineStockMovement from "../modules/inventory/model/stockMovement.js";
import defineStockReservation from "../modules/inventory/model/stockReservation.js";
import defineSerialNumber from "../modules/inventory/model/serialNumber.js";
import definePurchaseOrderJob from "../modules/inventory/model/purchaseOrderJob.js";
import defineStockRequest from "../modules/inventory/model/stockRequest.js";

const db = { sequelize };

// Core entities
db.BusinessUnit = defineBusinessUnit(sequelize, DataTypes);
db.Role = defineRole(sequelize, DataTypes);
db.Permission = definePermission(sequelize, DataTypes);
db.RolePermission = defineRolePermission(sequelize, DataTypes);
db.User = defineUser(sequelize, DataTypes);
db.UserBusinessUnit = defineUserBusinessUnit(sequelize, DataTypes);
db.AppPage = defineAppPage(sequelize, DataTypes);
db.BusinessUnitPage = defineBusinessUnitPage(sequelize, DataTypes);
db.Referrer = defineReferrer(sequelize, DataTypes);
db.LinkReferral = defineLinkReferral(sequelize, DataTypes);
db.Campaign = defineCampaign(sequelize, DataTypes);
db.CampaignDailyMetric = defineCampaignDailyMetric(sequelize, DataTypes);
db.Opportunity = defineOpportunity(sequelize, DataTypes);
db.OpportunityHistory = defineOpportunityHistory(sequelize, DataTypes);
db.Quote = defineQuote(sequelize, DataTypes);
db.QuoteItem = defineQuoteItem(sequelize, DataTypes);
db.QuoteCost = defineQuoteCost(sequelize, DataTypes);
db.QuoteVersion = defineQuoteVersion(sequelize, DataTypes);
db.DnspNetwork = defineDnspNetwork(sequelize, DataTypes);
db.Crew = defineCrew(sequelize, DataTypes);
db.CrewDay = defineCrewDay(sequelize, DataTypes);
db.CrewBooking = defineCrewBooking(sequelize, DataTypes);
db.ConstructionJob = defineConstructionJob(sequelize, DataTypes);

// Lead ingestion (ad platforms & ServiceM8)
db.IntegrationConnection = defineIntegrationConnection(sequelize, DataTypes);
db.InboundLead = defineInboundLead(sequelize, DataTypes);

// Quoting
db.Estimate = defineEstimate(sequelize, DataTypes);
db.EstimateOption = defineEstimateOption(sequelize, DataTypes);
db.Proposal = defineProposal(sequelize, DataTypes);
db.RequoteRequest = defineRequoteRequest(sequelize, DataTypes);
db.Variation = defineVariation(sequelize, DataTypes);

// Delivery
db.Approval = defineApproval(sequelize, DataTypes);
db.PurchaseOrder = definePurchaseOrder(sequelize, DataTypes);
db.ProcurementJob = defineProcurementJob(sequelize, DataTypes);
db.SiteWorkSubstage = defineSiteWorkSubstage(sequelize, DataTypes);
db.Rebate = defineRebate(sequelize, DataTypes);

// Billing & system
db.BillingRequest = defineBillingRequest(sequelize, DataTypes);
db.Document = defineDocument(sequelize, DataTypes);
db.AuditLog = defineAuditLog(sequelize, DataTypes);
db.Notification = defineNotification(sequelize, DataTypes);
db.DataExport = defineDataExport(sequelize, DataTypes);

// Cross-department requests and assignments
db.CollaborationRequest = defineCollaborationRequest(sequelize, DataTypes);
db.CollaborationProgress = defineCollaborationProgress(sequelize, DataTypes);
db.CollaborationAttachment = defineCollaborationAttachment(sequelize, DataTypes);
db.CollaborationEvent = defineCollaborationEvent(sequelize, DataTypes);
db.CollaborationSiteVisit = defineCollaborationSiteVisit(sequelize, DataTypes);

// Activity log — who changed what, when, from where (modules/activity)
db.ActivityLog = defineActivityLog(sequelize, DataTypes);

// Equipment, suppliers, prices and supplier credit (modules/equipment)
db.EquipmentCategory = defineEquipmentCategory(sequelize, DataTypes);
db.Supplier = defineSupplier(sequelize, DataTypes);
db.Equipment = defineEquipment(sequelize, DataTypes);
db.EquipmentSupplierPrice = defineEquipmentSupplierPrice(sequelize, DataTypes);
db.SupplierTransaction = defineSupplierTransaction(sequelize, DataTypes);

// Lead assignment trail and quote approval (modules/opportunity)
db.LeadAssignment = defineLeadAssignment(sequelize, DataTypes);
db.QuoteApproval = defineQuoteApproval(sequelize, DataTypes);

// Finance: loan requests and customer payments (modules/finance)
db.LoanRequest = defineLoanRequest(sequelize, DataTypes);
db.LoanRequestMessage = defineLoanRequestMessage(sequelize, DataTypes);
db.CustomerPayment = defineCustomerPayment(sequelize, DataTypes);
db.InvoicePlan = defineInvoicePlan(sequelize, DataTypes);

// Delivery: projects, job scheduling, installations (modules/delivery)
db.Project = defineProject(sequelize, DataTypes);
db.JobSchedule = defineJobSchedule(sequelize, DataTypes);
db.Installation = defineInstallation(sequelize, DataTypes);

// AI skills (Admin → AI skills) and the energy proposals made with them
db.AiSkill = defineAiSkill(sequelize, DataTypes);
db.AiSkillVersion = defineAiSkillVersion(sequelize, DataTypes);
db.EnergyProposal = defineEnergyProposal(sequelize, DataTypes);

// Inventory: warehouses, stock, reservations for jobs, serial numbers, and the
// jobs an Inventory purchase order covers (modules/inventory)
db.Warehouse = defineWarehouse(sequelize, DataTypes);
db.StockLevel = defineStockLevel(sequelize, DataTypes);
db.StockMovement = defineStockMovement(sequelize, DataTypes);
db.StockReservation = defineStockReservation(sequelize, DataTypes);
db.SerialNumber = defineSerialNumber(sequelize, DataTypes);
db.PurchaseOrderJob = definePurchaseOrderJob(sequelize, DataTypes);
db.StockRequest = defineStockRequest(sequelize, DataTypes);

Object.values(db)
    .filter((model) => typeof model?.associate === "function")
    .forEach((model) => model.associate(db));

// Signed-in users are cached briefly (middleware/tokenValidator); saving the
// data behind a cached user clears it.
installAuthCacheHooks(db);

export const {
    BusinessUnit,
    Role,
    Permission,
    RolePermission,
    User,
    UserBusinessUnit,
    AppPage,
    BusinessUnitPage,
    Referrer,
    LinkReferral,
    Campaign,
    CampaignDailyMetric,
    Opportunity,
    OpportunityHistory,
    Quote,
    QuoteItem,
    QuoteCost,
    QuoteVersion,
    DnspNetwork,
    Crew,
    CrewDay,
    CrewBooking,
    ConstructionJob,
    IntegrationConnection,
    InboundLead,
    Estimate,
    EstimateOption,
    Proposal,
    RequoteRequest,
    Variation,
    Approval,
    PurchaseOrder,
    ProcurementJob,
    SiteWorkSubstage,
    Rebate,
    BillingRequest,
    Document,
    AuditLog,
    Notification,
    DataExport,
    CollaborationRequest,
    CollaborationProgress,
    CollaborationAttachment,
    CollaborationEvent,
    CollaborationSiteVisit,
    ActivityLog,
    EquipmentCategory,
    Supplier,
    Equipment,
    EquipmentSupplierPrice,
    SupplierTransaction,
    LeadAssignment,
    QuoteApproval,
    LoanRequest,
    LoanRequestMessage,
    CustomerPayment,
    InvoicePlan,
    Project,
    JobSchedule,
    Installation,
    AiSkill,
    AiSkillVersion,
    EnergyProposal,
    Warehouse,
    StockLevel,
    StockMovement,
    StockReservation,
    SerialNumber,
    PurchaseOrderJob,
    StockRequest,
} = db;

export { sequelize };
export default db;

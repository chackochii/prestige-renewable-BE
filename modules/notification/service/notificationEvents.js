// Every notification the app can raise, in one place: the event key, how it
// reads on screen and the priority it gets unless the business unit says
// otherwise (business_units.notification_priorities — edited on Admin → Unit
// settings). Adding an event here is all a new notification needs; the
// frontend reads the same list from GET /notifications/events.

export const PRIORITIES = ["high", "medium", "low"];
export const DEFAULT_PRIORITY = "medium";

export const NOTIFICATION_EVENTS = {
    "assignment.salesperson": { label: "Salesperson assigned", priority: "high" },
    "assignment.estimator": { label: "Estimator assigned", priority: "high" },
    "assignment.coordinator": { label: "Operations coordinator assigned", priority: "high" },
    "stage.advanced": { label: "Record moved to the next stage", priority: "medium" },
    "lifecycle.changed": { label: "Record marked won, lost or closed", priority: "medium" },
    "feedback.received": { label: "A client sent their feedback", priority: "medium" },
    "sla.overdue": { label: "SLA overdue", priority: "high" },
    "lead.captured": { label: "New lead captured", priority: "medium" },
    // An ad-platform lead landed in the inbox (modules/lead/service/inboundLeadService).
    "lead.inbound": { label: "New ad lead waiting in the inbox", priority: "medium" },
    // Marketing campaign briefs (modules/campaign): sent for approval, and the decision back to the owner.
    "marketing.campaign.submitted": { label: "Campaign brief waiting for approval", priority: "medium" },
    "marketing.campaign.decided": { label: "Campaign brief approved or rejected", priority: "medium" },
    // Inventory (modules/inventory): low stock, write-offs, purchase orders raised from the jobs' needs.
    "inventory.low_stock": { label: "Stock fell to its reorder level", priority: "medium" },
    "inventory.write_off.requested": { label: "Stock write-off waiting for approval", priority: "high" },
    "inventory.write_off.decided": { label: "Stock write-off approved or rejected", priority: "medium" },
    "inventory.po.approval_needed": { label: "Purchase order waiting for approval", priority: "high" },
    "construction.prestart.crew_approved": { label: "The crew approved part of the pre-start pack", priority: "medium" },
    "construction.crewform.submitted": { label: "The crew submitted their install form", priority: "medium" },
    "construction.dates.picked": { label: "The customer chose their available dates", priority: "medium" },
    "construction.dates.accepted": { label: "The customer accepted the install dates", priority: "medium" },
    "construction.dates.rejected": { label: "The customer rejected the install dates", priority: "high" },
    "inventory.purchase_order.responded": { label: "Supplier accepted or rejected a purchase order", priority: "high" },
    "inventory.purchase_order.received": { label: "Materials arrived for a job", priority: "medium" },
    "inventory.stock_request": { label: "Product Allocation asked Inventory for stock", priority: "medium" },
    "estimation.on_hold": { label: "Estimation sent back to sales", priority: "high" },
    "estimation.site_visit": { label: "Pre-site inspection needed", priority: "medium" },
    "lead.changed": { label: "Lead details changed after handover", priority: "high" },
    "estimation.inputs.accepted": { label: "Estimation accepted the lead inputs", priority: "medium" },
    "estimation.handover": { label: "Quote ready — send the proposal", priority: "high" },
    // The customer asked for changes: sales sends the job back for a re-quote
    // and estimation returns the revised quote (modules/opportunity/service/requoteService).
    "estimation.requote.requested": { label: "Re-quote requested — customer wants changes", priority: "high" },
    "estimation.requote.completed": { label: "Revised quote ready — send the new proposal", priority: "high" },

    // Cross-department requests and assignments (modules/collaboration).
    "request.created": { label: "Request or assignment for you", priority: "high" },
    "request.response.submitted": { label: "Response to your request", priority: "high" },
    "request.clarification.requested": { label: "Clarification needed on your response", priority: "high" },
    "request.response.accepted": { label: "Your response was accepted", priority: "low" },
    "request.cancelled": { label: "Request cancelled", priority: "low" },
    "request.overdue": { label: "Request past its due date", priority: "high" },
    "assignment.schedule.changed": { label: "Assignment scheduled or moved", priority: "medium" },
    "assignment.progressed": { label: "Assignment progressed", priority: "low" },
    "assignment.completed": { label: "Assignment completed", priority: "medium" },
    "assignment.report.submitted": { label: "Assignment report submitted", priority: "high" },
    // The requester reading what a site visit brought back: approved, and the
    // job can be priced; or sent back, and operations goes again.
    "assignment.findings.approved": { label: "Site-visit findings approved", priority: "low" },
    "assignment.findings.returned": { label: "Site-visit findings sent back", priority: "high" },
    "site_visit.assigned": { label: "Site visit handed to you", priority: "high" },
    "site_visit.submitted": { label: "Site-visit form submitted", priority: "high" },

    // Approvals, stage 5 (modules/opportunity/service/approvalsService).
    "approvals.started": { label: "Job entered approvals — approvals to lodge", priority: "high" },
    "approvals.finance_required": { label: "Finance application to initiate", priority: "high" },
    "approvals.rejected": { label: "An approval was not given — back with sales", priority: "high" },
    // Raised twice on the way out: every approval complete (the coordinator and
    // owners: ready to send), then Send to Procurement (procurement: start).
    "approvals.complete": { label: "All approvals complete — send to / start product allocation", priority: "high" },
    "approvals.returned": { label: "Job sent back from approvals to estimation or sales", priority: "high" },
    "approvals.reopened": { label: "Approvals reopened — purchase orders to review", priority: "high" },
    "approvals.review_needed": { label: "Approval revoked or expired after the job moved on", priority: "high" },

    // Procurement & delivery, stage 6 (modules/opportunity/service/procurementService).
    "procurement.started": { label: "Job entered product allocation — BOQ to verify", priority: "high" },
    // The quotes are in and the variation needs approving: the coordinator
    // sends each approver a request (collaboration, kind "approval")...
    "procurement.variation.approvals_needed": { label: "Price variation — approvals to request", priority: "high" },
    // ...and the person asked hears about it, then daily until they answer.
    "procurement.variation.approval_requested": { label: "Price variation approval request for you", priority: "high" },
    "procurement.variation.reminder": { label: "Price variation approval still outstanding", priority: "high" },
    "procurement.variation.decided": { label: "Price variation approved or declined", priority: "medium" },
    "procurement.approvals.complete": { label: "Variation approved — release the purchase orders", priority: "high" },
    "procurement.delivery.discrepancy": { label: "Delivery arrived missing, incorrect or damaged", priority: "high" },
    "procurement.green_deal.created": { label: "Green Deal job created — ready for construction", priority: "high" },

    // The customer and their proposal link (modules/opportunity/service/proposalService).
    "proposal.viewed": { label: "Customer opened their proposal", priority: "low" },
    "proposal.accepted": { label: "Customer accepted the proposal", priority: "high" },
    "proposal.renegotiate": { label: "Customer asked to renegotiate", priority: "high" },
    "proposal.rejected": { label: "Customer declined the proposal", priority: "high" },

    // Nobody has downloaded a full Excel backup of a business unit for
    // BACKUP_REMINDER_DAYS (modules/export/service/backupReminder).
    "backup.overdue": { label: "Excel backup overdue — download one", priority: "high" },

    // Lead assignment (modules/opportunity/service/leadAssignmentService).
    "assignment.salesperson.reassigned": { label: "A lead was reassigned away from you", priority: "high" },
    "assignment.estimator.reassigned": { label: "A job was moved to another estimator", priority: "high" },
    "assignment.coordinator.reassigned": { label: "A job was moved to another operations coordinator", priority: "high" },

    // Quote approval by a Senior Sales Representative (quoteApprovalService).
    "quote_approval.requested": { label: "Quote waiting for your approval", priority: "high" },
    "quote_approval.resubmitted": { label: "Quote resubmitted for your approval", priority: "high" },
    "quote_approval.approved": { label: "Your quote was approved — send it", priority: "high" },
    "quote_approval.rejected": { label: "Your quote was rejected — changes needed", priority: "high" },

    // Finance applications (modules/finance/service/loanRequestService).
    "loan.submitted": { label: "New finance application to review", priority: "high" },
    "loan.decided": { label: "Finance application status changed", priority: "high" },
    "loan.reply": { label: "Reply on a finance application", priority: "medium" },

    // Customer payments (modules/finance/service/customerPaymentService).
    "customer_payment.accepted": { label: "Customer accepted an invoice", priority: "low" },
    "customer_payment.receipt_submitted": { label: "Customer sent a payment receipt to check", priority: "high" },
    "customer_payment.received": { label: "Customer payment received", priority: "low" },
    "customer_payment.overdue": { label: "Customer payment overdue", priority: "high" },

    // Supplier credit (modules/equipment/service/supplierCreditService).
    "supplier.credit.limit": { label: "Supplier over its credit limit", priority: "high" },
    "supplier.credit.overdue": { label: "Supplier payment overdue", priority: "high" },
    "supplier.reminder": { label: "Supplier account reminder", priority: "medium" },

    // Projects, job scheduling and installations (modules/delivery).
    "job.scheduled": { label: "Job scheduled for your team", priority: "high" },
    "job.updated": { label: "Scheduled job moved, reassigned or progressed", priority: "medium" },
    "project.updated": { label: "Project status changed", priority: "medium" },
    "installation.completed": { label: "Installation completed — ready to invoice", priority: "medium" },
};

export const EVENT_KEYS = Object.keys(NOTIFICATION_EVENTS);

export const isEventKey = (value) => Object.hasOwn(NOTIFICATION_EVENTS, String(value));

export const isPriority = (value) => PRIORITIES.includes(String(value));

/** The event catalogue as the settings screen and the inbox filter need it. */
export const eventCatalogue = () =>
    EVENT_KEYS.map((key) => ({ key, label: NOTIFICATION_EVENTS[key].label, defaultPriority: NOTIFICATION_EVENTS[key].priority }));

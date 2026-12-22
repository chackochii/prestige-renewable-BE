// Which marketing campaign a lead belongs to. Kept apart from campaignService
// so the lead module can ask without pulling the marketing screens in.
//
// An ad-platform lead carries the platform's campaign id (inbound_leads.
// campaign_id); the brief linked to that platform campaign in the same unit is
// its campaign — whatever the brief's approval state: a lead from an ad that
// runs without approval is still that ad's lead, and the Marketing page says
// so rather than hiding it.
import { Op } from "sequelize";
import db from "../../../models/index.js";

const { Campaign, Opportunity, sequelize } = db;

/** Ad platforms whose leads name their campaign. */
export const AD_PLATFORMS = ["google_ads", "meta_ads"];

/** An inbound lead (unit, source, campaignId) → the id of the brief linked to its platform campaign, or null. */
export const campaignIdForInboundLead = async (lead) => {
    if (!lead?.campaignId || !AD_PLATFORMS.includes(lead.source)) return null;
    const campaign = await Campaign.findOne({
        where: { businessUnitId: lead.businessUnitId, platform: lead.source, externalCampaignId: String(lead.campaignId) },
        attributes: ["id"],
    });
    return campaign?.id ?? null;
};

/**
 * Leads converted from this platform campaign's ads before the brief was
 * linked to it (or before the brief existed) → attributed to it now.
 * A lead already attributed elsewhere is left alone. Returns how many moved.
 */
export const attributeConvertedLeads = async (campaign) => {
    if (!campaign?.externalCampaignId || !AD_PLATFORMS.includes(campaign.platform)) return 0;
    const [count] = await Opportunity.update(
        { campaignId: campaign.id },
        {
            where: {
                businessUnitId: campaign.businessUnitId,
                campaignId: null,
                inboundLeadId: {
                    [Op.in]: sequelize.literal(
                        `(SELECT id FROM inbound_leads WHERE business_unit_id = ${Number(campaign.businessUnitId)} ` +
                            `AND source = ${sequelize.escape(campaign.platform)} AND campaign_id = ${sequelize.escape(String(campaign.externalCampaignId))})`
                    ),
                },
            },
        }
    );
    return count;
};

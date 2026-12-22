// Polls the connected platforms on a timer, like the SLA watcher:
//
//  - Meta, every LEAD_SYNC_INTERVAL_MINUTES (default 60): a safety net for
//    leads the webhook missed (the server was down, a delivery failed its
//    retries), and the import of leads that arrived before the connection
//    was set up.
//  - ServiceM8, every SERVICEM8_SYNC_INTERVAL_MINUTES (default 5): the way
//    online bookings arrive — the callback ServiceM8 makes only starts the
//    same poll early.
//
//  - Google Ads, every GOOGLE_ADS_SYNC_INTERVAL_MINUTES (default 30), the
//    connections signed in to Google only: lead form submissions into the
//    inbox (the webhook still pushes alongside), then the campaigns' spend for
//    the marketing module (campaignSyncService).
//
// 0 turns a platform's poll off.
import logger from "../../../utils/logger.js";
import { pollableConnections, syncConnection } from "./integrationConnectionService.js";
import { syncGoogleAdsCampaigns } from "../../campaign/service/campaignSyncService.js";

const POLLS = [
    { platform: "meta_ads", label: "Meta", env: "LEAD_SYNC_INTERVAL_MINUTES", defaultMinutes: 60 },
    { platform: "servicem8", label: "ServiceM8", env: "SERVICEM8_SYNC_INTERVAL_MINUTES", defaultMinutes: 5 },
    { platform: "google_ads", label: "Google Ads", env: "GOOGLE_ADS_SYNC_INTERVAL_MINUTES", defaultMinutes: 30 },
];

/** One pass over a platform's pollable connections. Returns how many new leads were filed. */
export const runLeadSync = async (platform = "meta_ads") => {
    const connections = await pollableConnections(platform);
    let created = 0;
    for (const connection of connections) {
        try {
            const summary = await syncConnection(connection);
            created += summary.created;
        } catch (err) {
            // Recorded on the connection (lastError) for the screen; one line here.
            logger.warn(`Lead sync: connection ${connection.id} (${connection.name}) failed — ${err.message}`);
        }
        if (platform !== "google_ads") continue;
        try {
            await syncGoogleAdsCampaigns(connection);
        } catch (err) {
            logger.warn(`Google Ads campaign sync: connection ${connection.id} (${connection.name}) failed — ${err.message}`);
        }
    }
    return created;
};

const startPoll = ({ platform, label, env, defaultMinutes }) => {
    const minutes = Number(process.env[env] ?? defaultMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
        logger.info(`${label} lead sync disabled (${env}=0)`);
        return () => {};
    }
    let running = false;
    const pass = async () => {
        if (running) return;
        running = true;
        try {
            const created = await runLeadSync(platform);
            if (created) logger.info(`${label} lead sync: ${created} new lead(s) filed`);
        } catch (err) {
            logger.error(`${label} lead sync failed: ${err.name}: ${err.message}`);
        } finally {
            running = false;
        }
    };
    const timer = setInterval(pass, minutes * 60000);
    timer.unref();
    logger.info(`${label} lead sync running every ${minutes} minute(s); first pass in ${minutes} minute(s)`);
    return () => clearInterval(timer);
};

export const startLeadSyncWatcher = () => {
    const stops = POLLS.map(startPoll);
    return () => stops.forEach((stop) => stop());
};

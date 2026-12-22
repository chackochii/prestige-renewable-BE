"use strict";

// The marketing module (Dec 2026).
//
//  - campaigns: the brief gains its approval workflow (draft → submitted →
//    approved | rejected; approved → closed) and the ad platform campaign it
//    runs as (platform + external_campaign_id, through a lead connection), so
//    ad-platform leads attribute themselves and Google Ads spend lands on it.
//  - campaign_daily_metrics: Google Ads cost, impressions, clicks and
//    conversions per campaign per day, written by the Google Ads sync.
//  - marketing.* permissions (read/update/delete/approve — there is no
//    "create": campaigns arrive from the Google Ads sync, not by hand).
//    Default grants: SMM all four, BO read + approve, ADM all (ADM bypasses
//    checks; the rows are there so the roles screen shows them ticked).
//
// The permissions are also in seeders/roles-permissions.cjs, so a database
// built from scratch has them; this migration adds them — with the default
// grants, which are new codes and so cannot clobber runtime edits — to
// databases that already exist.

const ACTIONS = [
    ["read", "View"],
    ["update", "Update"],
    ["delete", "Delete"],
    ["approve", "Approve"],
];
const GRANTS = {
    ADM: ["read", "update", "delete", "approve"],
    SMM: ["read", "update", "delete", "approve"],
    BO: ["read", "approve"],
};

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        const userFk = {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: "users", key: "id" },
            onUpdate: "CASCADE",
            onDelete: "SET NULL",
        };

        await queryInterface.addColumn("campaigns", "platform", { type: Sequelize.STRING(20), allowNull: false, defaultValue: "manual" });
        await queryInterface.addColumn("campaigns", "connection_id", {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: "integration_connections", key: "id" },
            onUpdate: "CASCADE",
            onDelete: "SET NULL",
        });
        await queryInterface.addColumn("campaigns", "external_campaign_id", { type: Sequelize.STRING(40), allowNull: true });
        await queryInterface.addColumn("campaigns", "external_status", { type: Sequelize.STRING(30), allowNull: true });
        await queryInterface.addColumn("campaigns", "brief", { type: Sequelize.TEXT, allowNull: true });
        await queryInterface.addColumn("campaigns", "submitted_at", { type: Sequelize.DATE, allowNull: true });
        await queryInterface.addColumn("campaigns", "submitted_by_id", { ...userFk });
        await queryInterface.addColumn("campaigns", "rejected_at", { type: Sequelize.DATE, allowNull: true });
        await queryInterface.addColumn("campaigns", "rejection_reason", { type: Sequelize.TEXT, allowNull: true });
        await queryInterface.addColumn("campaigns", "closed_at", { type: Sequelize.DATE, allowNull: true });
        await queryInterface.addColumn("campaigns", "impressions", { type: Sequelize.BIGINT, allowNull: false, defaultValue: 0 });
        await queryInterface.addColumn("campaigns", "clicks", { type: Sequelize.BIGINT, allowNull: false, defaultValue: 0 });
        await queryInterface.addColumn("campaigns", "conversions", { type: Sequelize.DECIMAL(14, 2), allowNull: false, defaultValue: 0 });
        await queryInterface.addColumn("campaigns", "metrics_synced_at", { type: Sequelize.DATE, allowNull: true });
        // One brief per platform campaign in a unit.
        await queryInterface.addIndex("campaigns", ["business_unit_id", "platform", "external_campaign_id"], {
            name: "campaigns_platform_campaign_uq",
            unique: true,
            where: { external_campaign_id: { [Sequelize.Op.ne]: null } },
        });

        await queryInterface.createTable("campaign_daily_metrics", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            campaign_id: {
                type: Sequelize.INTEGER,
                allowNull: false,
                references: { model: "campaigns", key: "id" },
                onUpdate: "CASCADE",
                onDelete: "CASCADE",
            },
            date: { type: Sequelize.DATEONLY, allowNull: false },
            impressions: { type: Sequelize.BIGINT, allowNull: false, defaultValue: 0 },
            clicks: { type: Sequelize.BIGINT, allowNull: false, defaultValue: 0 },
            cost: { type: Sequelize.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
            conversions: { type: Sequelize.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await queryInterface.addIndex("campaign_daily_metrics", ["campaign_id", "date"], { name: "campaign_daily_metrics_day_uq", unique: true });

        for (const [action, verb] of ACTIONS) {
            await sequelize.query(
                `INSERT INTO permissions (code, name, category, is_system, created_at, updated_at)
                 VALUES (:code, :name, 'Marketing', true, NOW(), NOW())
                 ON CONFLICT (code) DO UPDATE
                 SET name = EXCLUDED.name, category = EXCLUDED.category, is_system = true, updated_at = NOW()`,
                { replacements: { code: `marketing.${action}`, name: `${verb} Marketing` } }
            );
        }
        // On a brand-new database the roles do not exist yet; the seeder grants them then.
        for (const [role, actions] of Object.entries(GRANTS)) {
            await sequelize.query(
                `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
                 SELECT r.id, p.id, NOW(), NOW()
                 FROM roles r, permissions p
                 WHERE r.code = :role AND p.code IN (:codes)
                 ON CONFLICT (role_id, permission_id) DO NOTHING`,
                { replacements: { role, codes: actions.map((action) => `marketing.${action}`) } }
            );
        }
    },

    async down(queryInterface) {
        // Grants cascade with the permission rows.
        await queryInterface.bulkDelete("permissions", { code: ACTIONS.map(([action]) => `marketing.${action}`) });
        await queryInterface.dropTable("campaign_daily_metrics");
        await queryInterface.removeIndex("campaigns", "campaigns_platform_campaign_uq");
        for (const column of [
            "metrics_synced_at", "conversions", "clicks", "impressions", "closed_at", "rejection_reason", "rejected_at",
            "submitted_by_id", "submitted_at", "brief", "external_status", "external_campaign_id", "connection_id", "platform",
        ])
            await queryInterface.removeColumn("campaigns", column);
    },
};

"use strict";

// The login PIN is gone (Dec 2026): everyone signs in with email and password.
//
// up:   drops the four PIN columns from users and makes the password required
//       again (it was only optional so a person could have a PIN and no
//       password). It refuses to run while any user has no password, because
//       that person could not sign in at all afterwards: give them a password
//       first (Admin -> Users).
// down: puts the columns back, empty. A PIN cannot be restored from nothing,
//       so nobody has one again until it is issued.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const [rows] = await queryInterface.sequelize.query("SELECT count(*)::int AS n FROM users WHERE password IS NULL");
        if (rows[0].n > 0) {
            throw new Error(`${rows[0].n} user(s) have no password and could not sign in once the PIN is removed. Give each a password first (Admin -> Users), then run this again.`);
        }
        await queryInterface.removeColumn("users", "pin_issued_by_id");
        await queryInterface.removeColumn("users", "pin_set_at");
        await queryInterface.removeColumn("users", "pin_is_temporary");
        await queryInterface.removeColumn("users", "pin_hash");
        await queryInterface.changeColumn("users", "password", { type: Sequelize.STRING, allowNull: false });
    },

    async down(queryInterface, Sequelize) {
        await queryInterface.changeColumn("users", "password", { type: Sequelize.STRING, allowNull: true });
        await queryInterface.addColumn("users", "pin_hash", { type: Sequelize.STRING(60), allowNull: true });
        await queryInterface.addColumn("users", "pin_is_temporary", { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false });
        await queryInterface.addColumn("users", "pin_set_at", { type: Sequelize.DATE, allowNull: true });
        await queryInterface.addColumn("users", "pin_issued_by_id", {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: "users", key: "id" },
            onDelete: "SET NULL",
        });
    },
};

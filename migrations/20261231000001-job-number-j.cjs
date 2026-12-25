"use strict";

// The job number's tag: SYD-PRJ-26-0030 becomes SYD-J-26-0030.
//
// A signed job's number (projects.code) is <unit code>-J-<2-digit year>-<4-digit counter>.
// Jobs opened before this carry <unit code>-PRJ-<year>-<counter>; they are renamed here, the
// year and counter untouched, so old and new jobs share one numbering and the next job takes
// the next counter (SYD-J-26-0041 after SYD-J-26-0040). Nothing else stores the code: the
// customer-facing screens read it from this column.
//
// up:   <code>-PRJ-<yy>-<n>  ->  <code>-J-<yy>-<n>
// down: <code>-J-<yy>-<n>    ->  <code>-PRJ-<yy>-<n>

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(`
            UPDATE projects
               SET code = regexp_replace(code, '^([A-Za-z0-9]+)-PRJ-([0-9]{2})-([0-9]+)$', '\\1-J-\\2-\\3')
             WHERE code ~ '^[A-Za-z0-9]+-PRJ-[0-9]{2}-[0-9]+$'`);
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query(`
            UPDATE projects
               SET code = regexp_replace(code, '^([A-Za-z0-9]+)-J-([0-9]{2})-([0-9]+)$', '\\1-PRJ-\\2-\\3')
             WHERE code ~ '^[A-Za-z0-9]+-J-[0-9]{2}-[0-9]+$'`);
    },
};

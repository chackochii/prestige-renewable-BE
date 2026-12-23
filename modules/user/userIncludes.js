import db from "../../models/index.js";

// What a user comes with when they are shown or signed in: the units they
// belong to (id, code, name) and the referrer record, when they are one.
// Shared by userService and the sign-in check (middleware/tokenValidator) so
// /users/me can be answered from the user the sign-in check already loaded.
export const USER_INCLUDES = [
    {
        model: db.BusinessUnit,
        as: "businessUnits",
        attributes: ["id", "code", "name"],
        through: { attributes: [] },
    },
    { model: db.Referrer, as: "referrer", attributes: ["id", "organisation", "status"] },
];

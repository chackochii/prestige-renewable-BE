import db from "../models/index.js";
import { verifyToken } from "../utils/jwt.js";
import { errorResponse } from "../utils/apiResponse.js";
import { userCache } from "../utils/authCache.js";
import { USER_INCLUDES } from "../modules/user/userIncludes.js";

// Token middleware. Verifies the "Authorization: Bearer <jwt>" header, loads
// the user and sets req.user for the downstream guards (roleValidator /
// requirePermission). Disabled or deleted users are cut off at once, not when
// their token expires: saving a user clears the cached copy (see loadUser).
// The user plus the units they belong to (and the referrer record, if any —
// the same shape GET /users/me returns), for the downstream guards. Served
// from a short in-memory cache (utils/authCache — cleared whenever the user,
// their unit links or a unit is saved); otherwise one query.
//
// Default scope excludes the password hash; paranoid excludes soft-deleted.
// The unit assignments come back in the same query rather than a second one:
// this runs on every authenticated request, so a round trip saved here is a
// round trip saved everywhere — and against a remote database that is the
// difference between one latency hop per request and two.
const loadUser = async (id) => {
    const cached = userCache.get(id);
    if (cached) {
        const user = db.User.build(cached.row, { isNewRecord: false, raw: true, include: USER_INCLUDES });
        user.businessUnitIds = cached.businessUnitIds;
        return user;
    }

    const user = await db.User.findByPk(id, { include: USER_INCLUDES });
    if (!user) return null;

    // The units this user is assigned to, for deny-by-default unit scoping
    // (see middleware/requireUnitAccess), so guards and services can check
    // membership without another query. ADM is unrestricted regardless of
    // this list — see utils/unitScope.
    user.businessUnitIds = (user.businessUnits ?? []).map((u) => u.id);

    // Only active users are kept: a disabled account is re-read, and refused, every time.
    if (user.status === "active") {
        userCache.set(id, { row: user.get({ plain: true }), businessUnitIds: user.businessUnitIds });
    }
    return user;
};

export const tokenValidator = async (req, res, next) => {
    try {
        const [scheme, token] = (req.headers.authorization ?? "").split(" ");
        if (scheme !== "Bearer" || !token)
            return errorResponse(res, "Missing bearer token", 401);

        let payload;
        try {
            payload = verifyToken(token);
        } catch {
            return errorResponse(res, "Invalid or expired token", 401);
        }

        // Scoped tokens (e.g. document download links, the set-up tokens) only
        // work on a route that declared the matching scope — see tokenFromQuery
        // and allowTokenScope.
        if (payload.scope && !(req.tokenScopes ?? [req.tokenScope]).includes(payload.scope))
            return errorResponse(res, "This token cannot be used for this request", 401);
        req.tokenPayload = payload;

        const user = await loadUser(payload.sub);
        if (!user) return errorResponse(res, "User no longer exists", 401);
        if (user.status !== "active")
            return errorResponse(res, "Account is disabled", 401);

        req.user = user;
        return next();
    } catch (err) {
        return next(err);
    }
};

export default tokenValidator;

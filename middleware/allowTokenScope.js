// Lets a route accept scoped tokens as well as a full session token. The
// token itself still goes through tokenValidator; this only declares which
// scopes the route is for (see utils/jwt.js — the password set-up
// tokens).
//
//   router.post("/me/password", allowTokenScope(PASSWORD_SETUP_SCOPE), tokenValidator, setMyPassword)
//   router.get("/me", allowTokenScope(PASSWORD_SETUP_SCOPE), tokenValidator, me)
export const allowTokenScope = (...scopes) => (req, res, next) => {
    req.tokenScope = scopes[0];
    req.tokenScopes = scopes;
    return next();
};

export default allowTokenScope;
